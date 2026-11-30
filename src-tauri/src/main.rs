// No console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cli;
mod error;
mod files;
mod fsops;
mod paths;
mod proc;
mod pty;
mod storage;
mod tray;
mod watch;

use error::Result;
use serde::Serialize;
use std::{path::Path, sync::Mutex};
use tauri::{Emitter, Manager, RunEvent};
use tauri_plugin_log::{Target, TargetKind};

#[derive(Serialize)]
struct OsInfo {
    platform: &'static str,
    home: String,
    tmp: String,
    exe: String,
    version: String,
}

/// The platform with Node's names (win32, darwin, linux), which is what the UI expects.
fn node_platform(os: &'static str) -> &'static str {
    match os {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

#[tauri::command]
fn os_info(app: tauri::AppHandle) -> Result<OsInfo> {
    let tmp = std::env::temp_dir()
        .to_string_lossy()
        .trim_end_matches(['\\', '/'])
        .to_string();
    Ok(OsInfo {
        platform: node_platform(std::env::consts::OS),
        home: paths::home().to_string_lossy().into_owned(),
        tmp,
        exe: exe_path(),
        version: app.package_info().version.to_string(),
    })
}

/// The executable's stable path, the one written into Claude Code's hooks. In a Linux AppImage,
/// current_exe() is in a temporary mount (/tmp/.mount_…) that vanishes on exit: use $APPIMAGE.
fn exe_path() -> String {
    #[cfg(target_os = "linux")]
    if let Some(p) = std::env::var_os("APPIMAGE").filter(|p| Path::new(p).is_file()) {
        return p.to_string_lossy().into_owned();
    }
    std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The folder passed when opening Brisa (`brisa <folder>`), relative to `cwd`; only if it exists.
fn dir_arg(args: impl IntoIterator<Item = String>, cwd: &Path) -> Option<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| cwd.join(paths::expand(&a)))
        .find(|p| p.is_dir())
        .map(|p| p.to_string_lossy().into_owned())
}

/// The folder Brisa started with; the UI asks for it once on start. Until then (`taken` = false)
/// whatever arrives through "Open with" on macOS is kept here, because the UI is not listening yet.
#[derive(Default)]
struct StartupDir {
    dir: Option<String>,
    taken: bool,
}

#[tauri::command]
fn startup_dir(state: tauri::State<'_, Mutex<StartupDir>>) -> Result<Option<String>> {
    let mut s = state.lock().unwrap();
    s.taken = true;
    Ok(s.dir.take())
}

/// Opens a folder in a tab: by event if the UI has started, otherwise on start.
#[cfg(target_os = "macos")]
fn open_dir(app: &tauri::AppHandle, dir: String) {
    let state = app.state::<Mutex<StartupDir>>();
    let mut s = state.lock().unwrap();
    if s.taken {
        drop(s);
        let _ = app.emit("brisa://open", dir);
    } else {
        s.dir = Some(dir);
    }
}

/// Variables Claude Code sets on what it launches. If Brisa is opened from a Claude session (or
/// from a Brisa tab) it would inherit them and every tab's Claude would think it is a sub-session:
/// it would not save the conversation and would fill the statusLine row with a notice. They are
/// session markers, not your configuration: removed on start.
const INHERITED_SESSION_VARS: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_PID",
    "CLAUDE_EFFORT",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_EXECPATH",
    "CLAUDE_CODE_SSE_PORT",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_ATTENDED",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_CHILD_NOTES_DIR",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
    "BRISA_TAB",
];

fn main() {
    // `brisa hook` / `brisa status`: called by Claude Code; they exit at once, without the app.
    // args_os: an argument that is not UTF-8 (possible on Linux) must not crash the start.
    match std::env::args_os().nth(1).as_ref().and_then(|a| a.to_str()) {
        Some("hook") => std::process::exit(cli::hook()),
        Some("status") => std::process::exit(cli::status()),
        _ => {}
    }
    // Before any thread exists: whatever Brisa launches (tabs, git, claude -p) starts clean.
    for var in INHERITED_SESSION_VARS {
        std::env::remove_var(var);
    }
    #[cfg(unix)]
    proc::fix_path_env();
    let cwd = std::env::current_dir().unwrap_or_else(|_| paths::home());
    let startup = dir_arg(
        std::env::args_os()
            .skip(1)
            .map(|a| a.to_string_lossy().into_owned()),
        &cwd,
    );

    let log = tauri_plugin_log::Builder::new()
        .level(log::LevelFilter::Info)
        .targets([
            Target::new(TargetKind::Stdout),
            Target::new(TargetKind::LogDir { file_name: None }),
            Target::new(TargetKind::Webview),
        ])
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
        .build();

    let app = tauri::Builder::default()
        // Must be the first plugin: one Brisa only. Opening it again brings the running one to
        // the front and, given a folder (`brisa <folder>`, "Open with"), opens a tab there.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if let Some(dir) = dir_arg(args.into_iter().skip(1), Path::new(&cwd)) {
                let _ = app.emit("brisa://open", dir);
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(log)
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(storage::WriteLock::default())
        .manage(pty::Ptys::default())
        .manage(proc::Samples::default())
        .manage(Mutex::new(StartupDir {
            dir: startup,
            taken: false,
        }))
        .setup(|app| {
            log::info!(
                "{} {} started",
                app.package_info().name,
                app.package_info().version
            );
            app.manage(watch::Watch::start(app.handle().clone()));
            Ok(())
        })
        // Every command the frontend can call. Add yours here and expose it in src/platform/.
        .invoke_handler(tauri::generate_handler![
            storage::storage_read,
            storage::storage_write,
            storage::storage_clear,
            storage::storage_dir,
            storage::log_dir,
            files::pick_files,
            files::pick_paths,
            files::open_text,
            files::save_as,
            os_info,
            startup_dir,
            fsops::fs_read,
            fsops::fs_write,
            fsops::fs_readdir,
            fsops::fs_stat,
            fsops::fs_stat_many,
            fsops::fs_exists,
            fsops::fs_mkdir,
            fsops::fs_rm,
            fsops::fs_copy,
            fsops::fs_trash,
            fsops::open_path,
            fsops::open_url,
            proc::run,
            proc::sample_new,
            proc::sample_start,
            proc::sample_cancel,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_kill_all,
            pty::pty_shells,
            watch::watch_set,
            watch::hooks_reset,
            tray::tray_set,
            tray::tray_remove,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app");

    app.run(|app, event| match event {
        // No shells or Claudes left behind on exit. This waits (briefly): the process ends right
        // after, and threads left running would die before sending their signals.
        RunEvent::Exit => {
            app.state::<proc::Samples>().kill_all_now();
            app.state::<pty::Ptys>()
                .kill_all_now(std::time::Duration::from_millis(1500));
        }
        // macOS: "Open with" and dropping a folder on the Dock icon do not arrive as arguments.
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            for dir in urls
                .iter()
                .filter_map(|u| u.to_file_path().ok())
                .filter(|p| p.is_dir())
            {
                open_dir(app, dir.to_string_lossy().into_owned());
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_node_platform_names() {
        assert_eq!(node_platform("windows"), "win32");
        assert_eq!(node_platform("macos"), "darwin");
        assert_eq!(node_platform("linux"), "linux");
    }

    #[test]
    fn takes_the_first_existing_folder_argument() {
        let tmp = std::env::temp_dir();
        let args = ["--flag".to_string(), "no-such-dir-brisa".into(), ".".into()];
        let got = dir_arg(args, &tmp).unwrap();
        assert!(Path::new(&got).is_dir());
        assert_eq!(dir_arg(["--x".to_string()], &tmp), None);
    }

    #[test]
    fn strips_claude_session_markers() {
        assert!(INHERITED_SESSION_VARS.contains(&"CLAUDECODE"));
        assert!(INHERITED_SESSION_VARS.contains(&"BRISA_TAB"));
    }
}
