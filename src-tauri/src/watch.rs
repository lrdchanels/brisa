//! File watching (notify):
//! - ~/.brisa/events.tsv (hook events) → `brisa://hook` with the new lines
//! - ~/.brisa/status/<tab>.json (statusLine) → `brisa://status`
//! - the file open in the viewer → `brisa://viewer`; the project folder → `brisa://project`

use crate::error::{AppError, Result};
use crate::{fsops::bg, paths};
use notify::{recommended_watcher, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, State};

/// Folders that change a lot without changing what git shows: dependencies, builds, caches.
/// (If one were tracked, its changes still show up with the UI's fallback poll every minute.)
const SKIP: &[&str] = &[
    "node_modules",
    "target",
    "vendor",
    ".next",
    ".nuxt",
    ".svelte-kit",
    "__pycache__",
    ".venv",
    ".gradle",
    ".idea",
    ".turbo",
    ".cache",
    "dist",
    "build",
    "out",
    "obj",
    "coverage",
    ".pytest_cache",
    ".mypy_cache",
    ".parcel-cache",
    ".angular",
    ".dart_tool",
];

#[derive(Default)]
struct Targets {
    /// Normalised form (paths::norm) of the viewer file and of the root, with a trailing "/".
    viewer_n: Option<String>,
    project_n: Option<String>,
    /// What is watched right now, to unwatch it on change.
    watched: Vec<PathBuf>,
}

struct Inner {
    offset: Arc<Mutex<u64>>,
    targets: Arc<Mutex<Targets>>,
    dynamic: Mutex<Option<RecommendedWatcher>>,
    _brisa: Mutex<Option<RecommendedWatcher>>,
}

pub struct Watch(Arc<Inner>);

#[derive(Clone, Copy)]
enum Src {
    Brisa,
    Dynamic,
}

impl Watch {
    pub fn start(app: AppHandle) -> Watch {
        let _ = fs::create_dir_all(paths::status_dir());
        // Events and statuses from before Brisa opened are stale: tabs that no longer exist.
        // events.tsv is only emptied here (nobody is reading it), so no event is ever lost.
        let _ = File::create(paths::events_file());
        for e in fs::read_dir(paths::status_dir()).into_iter().flatten().flatten() {
            let _ = fs::remove_file(e.path());
        }
        let offset = Arc::new(Mutex::new(0u64));
        let targets = Arc::new(Mutex::new(Targets::default()));
        let (tx, rx) = mpsc::channel::<(Src, Event)>();

        let t1 = tx.clone();
        let brisa = recommended_watcher(move |r: notify::Result<Event>| {
            if let Ok(e) = r {
                if !matches!(e.kind, EventKind::Access(_)) {
                    let _ = t1.send((Src::Brisa, e));
                }
            }
        })
        .ok()
        .and_then(|mut w| {
            w.watch(&paths::brisa_dir(), RecursiveMode::Recursive)
                .ok()
                .map(|_| w)
        });

        // Noise (node_modules, builds…) is dropped right here: a build does not send thousands
        // of events down the channel.
        let (t2, tg) = (tx, targets.clone());
        let dynamic = recommended_watcher(move |r: notify::Result<Event>| {
            let Ok(e) = r else { return };
            if matches!(e.kind, EventKind::Access(_)) {
                return;
            }
            let keep = {
                let t = tg.lock().unwrap();
                e.paths.iter().any(|p| {
                    let n = paths::norm(p);
                    match t.project_n.as_deref().and_then(|root| n.strip_prefix(root)) {
                        Some(rel) => interesting(rel),
                        None => true,
                    }
                })
            };
            if keep {
                let _ = t2.send((Src::Dynamic, e));
            }
        })
        .ok();

        let (off, tg) = (offset.clone(), targets.clone());
        thread::spawn(move || process(app, rx, off, tg));
        Watch(Arc::new(Inner {
            offset,
            targets,
            dynamic: Mutex::new(dynamic),
            _brisa: Mutex::new(brisa),
        }))
    }
}

/// Gathers events that arrive together (one save makes several) and reports each thing once.
fn process(
    app: AppHandle,
    rx: mpsc::Receiver<(Src, Event)>,
    offset: Arc<Mutex<u64>>,
    targets: Arc<Mutex<Targets>>,
) {
    let events_n = paths::norm(&paths::events_file());
    let status_n = paths::norm(&paths::status_dir()) + "/";
    while let Ok(first) = rx.recv() {
        let mut batch = vec![first];
        let deadline = Instant::now() + Duration::from_millis(400);
        while let Ok(e) =
            rx.recv_timeout(Duration::from_millis(60).min(deadline.saturating_duration_since(Instant::now())))
        {
            batch.push(e);
            if Instant::now() >= deadline {
                break;
            }
        }
        let (mut hook, mut viewer, mut project) = (false, false, false);
        let mut status: Vec<PathBuf> = Vec::new();
        let (viewer_n, project_n) = {
            let t = targets.lock().unwrap();
            (t.viewer_n.clone(), t.project_n.clone())
        };
        for (src, ev) in batch {
            for p in ev.paths {
                let n = paths::norm(&p);
                match src {
                    Src::Brisa => {
                        if n == events_n {
                            hook = true;
                        } else if n.starts_with(&status_n) && n.ends_with(".json") && !status.contains(&p) {
                            status.push(p);
                        }
                    }
                    Src::Dynamic => {
                        if viewer_n.as_deref() == Some(n.as_str()) {
                            viewer = true;
                        }
                        if let Some(rel) = project_n.as_deref().and_then(|root| n.strip_prefix(root)) {
                            project |= interesting(rel);
                        }
                    }
                }
            }
        }
        if hook {
            let lines = read_events(&offset);
            if !lines.is_empty() {
                let _ = app.emit("brisa://hook", lines);
            }
        }
        for p in status {
            if let Some(s) = read_status(&p) {
                let _ = app.emit("brisa://status", s);
            }
        }
        if viewer {
            let _ = app.emit("brisa://viewer", ());
        }
        if project {
            let _ = app.emit("brisa://project", ());
        }
    }
}

/// Project changes that may change what git shows (path relative to the root, with "/").
/// Inside .git only HEAD, refs and index count (branch switch, commit, fetch, `git add` from a
/// terminal): Brisa's refresh uses GIT_OPTIONAL_LOCKS=0, so it never touches the index and never
/// feeds back into itself.
fn interesting(rel: &str) -> bool {
    let mut parts = rel.split('/');
    while let Some(c) = parts.next() {
        if SKIP.contains(&c) {
            return false;
        }
        if c == ".git" {
            return matches!(parts.next(), None | Some("HEAD") | Some("refs") | Some("index"));
        }
    }
    true
}

/// Complete lines of `buf` as (tab, JSON), and how many bytes they took (up to the last newline:
/// a line still being written is read with the next event).
fn split_events(buf: &[u8]) -> (Vec<(String, String)>, usize) {
    let Some(end) = buf.iter().rposition(|&b| b == b'\n') else {
        return (vec![], 0);
    };
    let lines = String::from_utf8_lossy(&buf[..end])
        .lines()
        .filter_map(|l| l.split_once('\t').map(|(t, j)| (t.to_string(), j.to_string())))
        .collect();
    (lines, end + 1)
}

/// Reads the new complete lines of events.tsv. It is never emptied while Brisa is open (a hook
/// could be writing right then); each run starts with it empty.
fn read_events(offset: &Mutex<u64>) -> Vec<(String, String)> {
    let mut off = offset.lock().unwrap();
    let Ok(mut f) = File::open(paths::events_file()) else {
        return vec![];
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len < *off {
        *off = 0;
    }
    if len == *off || f.seek(SeekFrom::Start(*off)).is_err() {
        return vec![];
    }
    let mut buf = Vec::new();
    if f.read_to_end(&mut buf).is_err() {
        return vec![];
    }
    let (lines, used) = split_events(&buf);
    *off += used as u64;
    lines
}

#[derive(Serialize, Clone)]
struct StatusMsg {
    tag: String,
    json: String,
    mtime: f64,
}

fn read_status(p: &Path) -> Option<StatusMsg> {
    let tag = p.file_stem()?.to_string_lossy().into_owned();
    let json = fs::read_to_string(p).ok()?;
    let mtime = fs::metadata(p)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_secs_f64()
        * 1000.0;
    Some(StatusMsg { tag, json, mtime })
}

#[tauri::command]
pub async fn hooks_reset(state: State<'_, Watch>) -> Result<()> {
    let inner = state.0.clone();
    bg(move || {
        let mut off = inner.offset.lock().unwrap();
        let _ = fs::create_dir_all(paths::brisa_dir());
        let file = paths::events_file();
        File::create(&file).map_err(|e| AppError::io("Cannot create", &file, e))?;
        *off = 0;
        Ok(())
    })
    .await
}

/// On macOS events carry the real path (/private/var/…): compare with the same form.
fn canonical(p: PathBuf) -> PathBuf {
    if cfg!(target_os = "macos") {
        fs::canonicalize(&p).unwrap_or(p)
    } else {
        p
    }
}

/// What to watch besides ~/.brisa: the viewer's file (its folder, because editors often replace
/// the whole file on save) and the active project's folder.
#[tauri::command]
pub async fn watch_set(
    state: State<'_, Watch>,
    viewer: Option<String>,
    project: Option<String>,
) -> Result<()> {
    let inner = state.0.clone();
    bg(move || {
        let viewer = viewer
            .filter(|s| !s.is_empty())
            .map(|s| canonical(paths::expand(&s)));
        let project = project
            .filter(|s| !s.is_empty())
            .map(|s| canonical(paths::expand(&s)))
            .filter(|p| p.is_dir());
        let mut guard = inner.dynamic.lock().unwrap();
        let Some(w) = guard.as_mut() else { return Ok(()) };
        // `targets` is only locked for an instant: notify's callback uses it too and
        // watch()/unwatch() may wait for its thread, so they are never called holding the lock.
        let old = std::mem::take(&mut inner.targets.lock().unwrap().watched);
        for p in old {
            let _ = w.unwatch(&p);
        }
        let project_n = project.as_deref().map(|p| paths::norm(p) + "/");
        let mut watched = Vec::new();
        let mut error = None;
        // The project: on Windows and macOS recursive (one handle). On Linux inotify needs one watch
        // per folder (node_modules included): only the root and git's files; the UI polls the rest.
        let mut want: Vec<(PathBuf, RecursiveMode)> = Vec::new();
        if let Some(root) = &project {
            if cfg!(target_os = "linux") {
                want.push((root.clone(), RecursiveMode::NonRecursive));
                let git = root.join(".git");
                if git.is_dir() {
                    want.push((git.clone(), RecursiveMode::NonRecursive));
                    want.push((git.join("refs"), RecursiveMode::Recursive));
                }
            } else {
                want.push((root.clone(), RecursiveMode::Recursive));
            }
        }
        for (p, mode) in want {
            match w.watch(&p, mode) {
                Ok(()) => watched.push(p),
                Err(e) => error = error.or(Some(e.to_string())),
            }
        }
        let project_ok = project.is_some() && error.is_none();
        // The viewer: its folder, unless the project's recursive watch already covers it.
        let covered = |dir: &Path| {
            project_ok
                && !cfg!(target_os = "linux")
                && project_n
                    .as_deref()
                    .is_some_and(|root| (paths::norm(dir) + "/").starts_with(root))
        };
        if let Some(dir) = viewer.as_ref().and_then(|v| v.parent()).filter(|d| !covered(d)) {
            if w.watch(dir, RecursiveMode::NonRecursive).is_ok() {
                watched.push(dir.to_path_buf());
            }
        }
        // The targets always reflect what is really watched.
        *inner.targets.lock().unwrap() = Targets {
            viewer_n: viewer.as_deref().map(paths::norm),
            project_n: if project_ok { project_n } else { None },
            watched,
        };
        error.map_or(Ok(()), |e| Err(AppError::Failed(e)))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_project_noise() {
        assert!(interesting("src/main.rs"));
        assert!(interesting(".git/HEAD"));
        assert!(interesting(".git/refs/heads/main"));
        assert!(interesting(".git/index"));
        assert!(!interesting(".git/objects/ab/cdef"));
        assert!(!interesting(".git/index.lock"));
        assert!(!interesting("node_modules/x/index.js"));
        assert!(!interesting("web/node_modules/x.js"));
        assert!(!interesting("target/debug/brisa"));
        assert!(!interesting("dist/assets/app.js"));
        assert!(!interesting("packages/web/build/index.html"));
    }

    #[test]
    fn splits_only_complete_event_lines() {
        let (lines, used) = split_events(b"t1\t{\"a\":1}\nt2\t{\"b\":2}\nt3\t{\"c\"");
        assert_eq!(
            lines,
            vec![
                ("t1".to_string(), "{\"a\":1}".to_string()),
                ("t2".to_string(), "{\"b\":2}".to_string())
            ]
        );
        assert_eq!(used, 22);
        assert_eq!(split_events(b"partial"), (vec![], 0));
        // A line without a tab is skipped, but still consumed.
        assert_eq!(split_events(b"junk\n"), (vec![], 5));
    }
}
