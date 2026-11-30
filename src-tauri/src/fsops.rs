//! Filesystem commands for the explorer, the viewer, attachments and the Claude Code integration.
//!
//! Unlike the template's `files.rs`, these take paths from the UI: Brisa is a developer terminal
//! whose explorer and viewer browse any project (see docs/decisions.md). The guard rails are here:
//! recursive deletes never reach the home folder or a drive root, and opening a file with its
//! program is limited to types that do not execute anything.
//! All work runs on the blocking pool, never on the async runtime.

use crate::error::{AppError, Result};
use crate::paths::expand;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Serialize;
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

/// Runs blocking work (disk, processes) off the async runtime.
pub async fn bg<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| AppError::Failed(e.to_string()))?
}

#[tauri::command]
pub async fn fs_read(path: String, encoding: Option<String>) -> Result<String> {
    bg(move || {
        let bytes = fs::read(expand(&path)).map_err(|e| AppError::fs(e, &path))?;
        Ok(match encoding.as_deref() {
            Some("base64") => B64.encode(bytes),
            _ => String::from_utf8_lossy(&bytes).into_owned(),
        })
    })
    .await
}

#[tauri::command]
pub async fn fs_write(path: String, text: Option<String>, b64: Option<String>) -> Result<()> {
    bg(move || {
        let data = match (text, b64) {
            (Some(t), _) => t.into_bytes(),
            (None, Some(b)) => B64.decode(b).map_err(|e| AppError::Failed(e.to_string()))?,
            (None, None) => Vec::new(),
        };
        write_atomic(&expand(&path), &data).map_err(|e| AppError::fs(e, &path))
    })
    .await
}

/// Writes a temporary file next to the target and renames it over: a concurrent reader (Claude
/// Code reading ~/.claude/settings.json) sees the old or the new file, never a half-written one.
/// A symlink keeps pointing where it did (the file it points to is replaced). If the rename fails
/// (on Windows, a file another program holds open), it falls back to a plain write.
fn write_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let Some(name) = target.file_name() else {
        return fs::write(path, data);
    };
    let tmp = target.with_file_name(format!(
        ".{}.brisa-tmp-{}",
        name.to_string_lossy(),
        std::process::id()
    ));
    if fs::write(&tmp, data).is_err() {
        let _ = fs::remove_file(&tmp);
        return fs::write(&target, data);
    }
    // Keep the permissions of the file being replaced (an executable script, say).
    if let Ok(m) = fs::metadata(&target) {
        let _ = fs::set_permissions(&tmp, m.permissions());
    }
    match fs::rename(&tmp, &target) {
        Ok(()) => Ok(()),
        Err(_) => {
            let _ = fs::remove_file(&tmp);
            fs::write(&target, data)
        }
    }
}

/// Byte-for-byte copy (binary files or other encodings would break as text). Creates the
/// destination folder if needed.
#[tauri::command]
pub async fn fs_copy(from: String, to: String) -> Result<()> {
    bg(move || {
        let dest = expand(&to);
        if let Some(dir) = dest.parent() {
            let _ = fs::create_dir_all(dir);
        }
        fs::copy(expand(&from), dest)
            .map(|_| ())
            .map_err(|e| AppError::fs(e, &from))
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    name: String,
    is_file: bool,
    is_directory: bool,
    is_symbolic_link: bool,
}

#[tauri::command]
pub async fn fs_readdir(path: String) -> Result<Vec<Entry>> {
    bg(move || {
        let mut out = Vec::new();
        for e in fs::read_dir(expand(&path)).map_err(|e| AppError::fs(e, &path))? {
            let Ok(e) = e else { continue };
            let Ok(ft) = e.file_type() else { continue };
            let link = ft.is_symlink();
            // A link counts as whatever is on the other side (folder or file).
            let (is_file, is_directory) = if link {
                fs::metadata(e.path())
                    .map(|m| (m.is_file(), m.is_dir()))
                    .unwrap_or((false, false))
            } else {
                (ft.is_file(), ft.is_dir())
            };
            out.push(Entry {
                name: e.file_name().to_string_lossy().into_owned(),
                is_file,
                is_directory,
                is_symbolic_link: link,
            });
        }
        Ok(out)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stat {
    size: u64,
    mtime_ms: f64,
    is_file: bool,
    is_directory: bool,
}

#[tauri::command]
pub async fn fs_stat(path: String) -> Result<Stat> {
    bg(move || {
        let m = fs::metadata(expand(&path)).map_err(|e| AppError::fs(e, &path))?;
        let mtime_ms = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        Ok(Stat {
            size: m.len(),
            mtime_ms,
            is_file: m.is_file(),
            is_directory: m.is_dir(),
        })
    })
    .await
}

/// Which of these paths are files? One call per terminal line (clickable paths).
#[tauri::command]
pub async fn fs_stat_many(paths: Vec<String>) -> Result<Vec<bool>> {
    bg(move || Ok(paths.iter().map(|p| expand(p).is_file()).collect())).await
}

#[tauri::command]
pub async fn fs_exists(path: String) -> Result<bool> {
    bg(move || Ok(expand(&path).exists())).await
}

#[tauri::command]
pub async fn fs_mkdir(path: String, recursive: bool) -> Result<()> {
    bg(move || {
        let p = expand(&path);
        (if recursive {
            fs::create_dir_all(p)
        } else {
            fs::create_dir(p)
        })
        .map_err(|e| AppError::fs(e, &path))
    })
    .await
}

#[tauri::command]
pub async fn fs_rm(path: String) -> Result<()> {
    bg(move || {
        let p = expand(&path);
        if protected(&p) {
            return Err(AppError::NotAllowed(path));
        }
        (if p.is_dir() {
            fs::remove_dir_all(p)
        } else {
            fs::remove_file(p)
        })
        .map_err(|e| AppError::fs(e, &path))
    })
    .await
}

#[tauri::command]
pub async fn fs_trash(path: String) -> Result<()> {
    bg(move || {
        let p = expand(&path);
        if protected(&p) {
            return Err(AppError::NotAllowed(path));
        }
        trash::delete(p).map_err(|e| AppError::Failed(format!("{e}: {path}")))
    })
    .await
}

/// Neither the home folder nor a drive root (nor anything above home): a recursive delete there
/// would be catastrophic, whatever the path's origin.
fn protected(p: &Path) -> bool {
    let canon = |p: &Path| -> PathBuf { fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()) };
    let p = canon(p);
    p.parent().is_none() || canon(&crate::paths::home()).starts_with(&p)
}

/// Only types that do not execute anything (documents, images, data…) open with their program.
/// Everything else (executables, scripts, shortcuts, files without an extension, which macOS may
/// open in Terminal…) is revealed in its folder: a click on a path from a foreign repository must
/// never launch anything. An allow list, because there are too many ways to execute.
fn safe_to_open(p: &Path) -> bool {
    const EXT: &[&str] = &[
        // images
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "tif", "tiff", "avif", "heic",
        // documents (not the macro-enabled Office variants)
        "pdf", "txt", "md", "markdown", "rst", "csv", "tsv", "log", "rtf", "odt", "ods", "odp", "doc", "docx",
        "xls", "xlsx", "ppt", "pptx", "epub", // web and data
        "html", "htm", "json", "xml", "yaml", "yml", "toml", // audio and video
        "mp3", "wav", "ogg", "flac", "m4a", "aac", "mp4", "m4v", "mov", "mkv", "webm", "avi",
        // fonts and archives
        "ttf", "otf", "woff", "woff2", "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz",
    ];
    // A folder opens (except macOS bundles, which are programs).
    if p.is_dir() {
        return p.extension().is_none_or(|e| !e.eq_ignore_ascii_case("app"));
    }
    p.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .is_some_and(|e| EXT.contains(&e.as_str()))
}

#[tauri::command]
pub async fn open_path(path: String) -> Result<()> {
    bg(move || {
        let p = expand(&path);
        let r = if safe_to_open(&p) {
            tauri_plugin_opener::open_path(p, None::<&str>)
        } else {
            tauri_plugin_opener::reveal_item_in_dir(&p)
        };
        r.map_err(|e| AppError::Failed(e.to_string()))
    })
    .await
}

/// Links clicked in a terminal: any http(s) URL, nothing else.
#[tauri::command]
pub async fn open_url(url: String) -> Result<()> {
    if !is_web_url(&url) {
        return Err(AppError::NotAllowed(url));
    }
    bg(move || tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| AppError::Failed(e.to_string())))
        .await
}

fn is_web_url(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_only_safe_files() {
        for bad in [
            "C:/x/setup.EXE",
            "/x/run.sh",
            "/x/tool.py",
            "/x/README",
            "/x/setup.exe.",
            "/x/a.hta",
            "/x/a.command",
            "/x/a.docm",
        ] {
            assert!(!safe_to_open(Path::new(bad)), "{bad}");
        }
        for ok in ["/x/foto.PNG", "/x/doc.pdf", "/x/notas.md", "/x/datos.json"] {
            assert!(safe_to_open(Path::new(ok)), "{ok}");
        }
    }

    #[test]
    fn never_removes_home_or_root() {
        let home = crate::paths::home();
        assert!(protected(&home));
        assert!(protected(home.ancestors().last().unwrap()));
        assert!(!protected(&home.join("no-existe-brisa").join("x")));
    }

    #[test]
    fn writes_atomically_and_replaces() {
        let dir = std::env::temp_dir().join(format!("brisa-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("settings.json");
        write_atomic(&f, b"uno").unwrap();
        write_atomic(&f, b"dos").unwrap();
        assert_eq!(fs::read_to_string(&f).unwrap(), "dos");
        // No temporary files left behind.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn opens_only_web_urls() {
        assert!(is_web_url("https://example.com"));
        assert!(is_web_url("http://localhost:3000"));
        assert!(!is_web_url("file:///etc/passwd"));
        assert!(!is_web_url("javascript:alert(1)"));
    }
}
