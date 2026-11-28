//! Terminals (portable-pty: ConPTY on Windows, pty on macOS and Linux).
//! Each terminal has a reader thread and a batching thread that groups output into ~4 ms chunks
//! before sending raw bytes through a Channel: with how much Claude Code redraws, that means far
//! fewer messages to the webview. Input goes through its own thread, so it never blocks the UI
//! and arrives in order.

use crate::error::{AppError, Result};
use crate::{paths, proc};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::PathBuf,
    sync::{
        atomic::{AtomicU32, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    State,
};

const BATCH_WINDOW: Duration = Duration::from_millis(4);
const BATCH_MAX: usize = 64 * 1024;

/// Closing a terminal:
/// - Windows: the shell is killed and the ConPTY closed (by dropping `master`). The system then
///   ends every console process attached to it (claude, node…), but not windowed programs you
///   launched from it (`code .`, `start …`, the file explorer), which stay open. That is why
///   there is no Job Object here. If Brisa dies abruptly, the system closes the ConPTY anyway.
/// - Unix: SIGHUP and then SIGKILL to the shell's whole session (see proc::Tree).
struct Pty {
    input: mpsc::Sender<Vec<u8>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    #[cfg(unix)]
    tree: Option<proc::Tree>,
}

type Map = Arc<Mutex<HashMap<u32, Arc<Pty>>>>;

#[derive(Default)]
pub struct Ptys {
    map: Map,
    next: AtomicU32,
}

impl Ptys {
    fn get(&self, id: u32) -> Result<Arc<Pty>> {
        self.map
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| AppError::Failed("the terminal no longer exists".into()))
    }

    /// Does not block: takes them all out of the map (releasing the lock) and closes them on
    /// another thread.
    pub fn kill_all(&self) {
        let all: Vec<_> = self.map.lock().unwrap().drain().map(|(_, p)| p).collect();
        if !all.is_empty() {
            thread::spawn(move || all.into_iter().for_each(kill));
        }
    }

    /// On exit the process ends right after, so this does wait (at most `max`) for the signals
    /// to be sent; otherwise the threads would die before doing anything.
    pub fn kill_all_now(&self, max: Duration) {
        let all: Vec<_> = self.map.lock().unwrap().drain().map(|(_, p)| p).collect();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let n = all.len();
        for p in all {
            let done = done_tx.clone();
            thread::spawn(move || {
                #[cfg(unix)]
                if let Some(t) = &p.tree {
                    t.kill_now();
                }
                let _ = p.killer.lock().unwrap().kill();
                drop(p);
                let _ = done.send(());
            });
        }
        let deadline = Instant::now() + max;
        for _ in 0..n {
            if done_rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .is_err()
            {
                break;
            }
        }
    }
}

/// Kills the shell (and on Unix its session) and releases the terminal. Closing a ConPTY can be
/// slow on Windows 10: always call off the UI thread and without holding the map lock.
fn kill(p: Arc<Pty>) {
    #[cfg(unix)]
    if let Some(t) = &p.tree {
        t.kill();
    }
    let _ = p.killer.lock().unwrap().kill();
    drop(p);
}

#[derive(Deserialize)]
pub struct SpawnOpts {
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    shell: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
}

#[derive(Serialize)]
pub struct Spawned {
    id: u32,
    pid: u32,
    /// How to type commands into it: "pwsh", "cmd" or "posix".
    kind: &'static str,
}

#[tauri::command]
pub async fn pty_spawn(
    state: State<'_, Ptys>,
    opts: SpawnOpts,
    on_data: Channel<InvokeResponseBody>,
    on_exit: Channel<i32>,
) -> Result<Spawned> {
    let map = state.map.clone();
    let id = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    tauri::async_runtime::spawn_blocking(move || spawn(map, id, opts, on_data, on_exit))
        .await
        .map_err(|e| AppError::Failed(e.to_string()))?
}

/// Rows and columns are never below 2: a 0×0 pty breaks some shells.
fn size(rows: u16, cols: u16) -> PtySize {
    PtySize {
        rows: rows.max(2),
        cols: cols.max(2),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn spawn(
    map: Map,
    id: u32,
    opts: SpawnOpts,
    on_data: Channel<InvokeResponseBody>,
    on_exit: Channel<i32>,
) -> Result<Spawned> {
    let (mut cmd, kind) = shell_command(opts.shell.as_deref().unwrap_or(""));
    let cwd = opts
        .cwd
        .as_deref()
        .map(paths::expand)
        .filter(|p| p.is_dir())
        .unwrap_or_else(paths::home);
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Brisa");
    cmd.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    // macOS apps get no LANG: without it zsh shows accents as <0303>.
    if cfg!(unix) && std::env::var_os("LANG").is_none() && !opts.env.contains_key("LANG") {
        cmd.env("LANG", "en_US.UTF-8");
    }
    for (k, v) in &opts.env {
        cmd.env(k, v);
    }

    let pair = native_pty_system()
        .openpty(size(opts.rows, opts.cols))
        .map_err(|e| AppError::Failed(e.to_string()))?;
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| AppError::Failed(format!("Could not open the shell: {e}")))?;
    drop(pair.slave);
    // Without a pid (should not happen) there is no tree: only `killer` can end it.
    #[cfg_attr(not(unix), allow(unused_variables))]
    let pid = child.process_id().unwrap_or(0);
    // If it cannot be read or written, the shell already launched must not stay alive, orphaned.
    let io = pair
        .master
        .try_clone_reader()
        .and_then(|r| pair.master.take_writer().map(|w| (r, w)));
    let (reader, writer) = match io {
        Ok(rw) => rw,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::Failed(e.to_string()));
        }
    };
    let (input, input_rx) = mpsc::channel::<Vec<u8>>();
    thread::spawn(move || write_loop(writer, input_rx));
    let pty = Arc::new(Pty {
        input,
        master: Mutex::new(pair.master),
        killer: Mutex::new(child.clone_killer()),
        #[cfg(unix)]
        tree: proc::Tree::session(pid),
    });
    map.lock().unwrap().insert(id, pty);

    // reader → batcher → Channel; the batcher reports when it has sent the last chunk.
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    let (drained_tx, drained_rx) = mpsc::channel::<()>();
    thread::spawn(move || read_loop(reader, tx));
    thread::spawn(move || {
        batch_loop(rx, |chunk| on_data.send(InvokeResponseBody::Raw(chunk)).is_ok());
        let _ = drained_tx.send(());
    });
    // The process ends (`exit`, or killed): release the terminal, wait for the last output and
    // report its code. Without this, on Windows the ConPTY and its threads would stay alive.
    thread::spawn(move || {
        let code = child.wait().map(|s| s.exit_code() as i32).unwrap_or(-1);
        // Take it out of the map and drop it afterwards: closing a ConPTY with the map locked
        // would stall the other terminals.
        let p = map.lock().unwrap().remove(&id);
        drop(p);
        let _ = drained_rx.recv_timeout(Duration::from_secs(2));
        let _ = on_exit.send(code);
    });
    Ok(Spawned { id, pid, kind })
}

fn read_loop(mut reader: Box<dyn Read + Send>, tx: mpsc::Sender<Vec<u8>>) {
    let mut buf = vec![0u8; 32 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        }
    }
}

/// After a quiet spell (a key echo, say) output goes out at once; during a burst it is gathered
/// for 4 ms or up to 64 KB. `send` returns false when the receiver is gone.
fn batch_loop(rx: mpsc::Receiver<Vec<u8>>, mut send: impl FnMut(Vec<u8>) -> bool) {
    let mut last = Instant::now()
        .checked_sub(BATCH_WINDOW * 2)
        .unwrap_or_else(Instant::now);
    while let Ok(mut acc) = rx.recv() {
        if last.elapsed() < BATCH_WINDOW {
            let deadline = Instant::now() + BATCH_WINDOW;
            while acc.len() < BATCH_MAX {
                match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(more) => acc.extend_from_slice(&more),
                    Err(_) => break,
                }
            }
        } else {
            // Whatever is already queued goes in the same message, without waiting.
            while acc.len() < BATCH_MAX {
                match rx.try_recv() {
                    Ok(more) => acc.extend_from_slice(&more),
                    Err(_) => break,
                }
            }
        }
        if !send(acc) {
            break;
        }
        last = Instant::now();
    }
}

fn write_loop(mut writer: Box<dyn Write + Send>, rx: mpsc::Receiver<Vec<u8>>) {
    while let Ok(data) = rx.recv() {
        if writer.write_all(&data).and_then(|_| writer.flush()).is_err() {
            break;
        }
    }
}

// Writing and resizing are instant: synchronous, so they run in the order they arrive, which
// matters for keystrokes.
#[tauri::command]
pub fn pty_write(state: State<'_, Ptys>, id: u32, data: String) -> Result<()> {
    state
        .get(id)?
        .input
        .send(data.into_bytes())
        .map_err(|_| AppError::Failed("the terminal has closed".into()))
}

#[tauri::command]
pub fn pty_resize(state: State<'_, Ptys>, id: u32, cols: u16, rows: u16) -> Result<()> {
    let p = state.get(id)?;
    let m = p.master.lock().unwrap();
    m.resize(size(rows, cols))
        .map_err(|e| AppError::Failed(e.to_string()))
}

// Closing can be slow (ConPTY on Windows 10): off the UI thread, on another thread.
#[tauri::command]
pub async fn pty_kill(state: State<'_, Ptys>, id: u32) -> Result<()> {
    let p = state.map.lock().unwrap().remove(&id);
    if let Some(p) = p {
        thread::spawn(move || kill(p));
    }
    Ok(())
}

#[tauri::command]
pub async fn pty_kill_all(state: State<'_, Ptys>) -> Result<()> {
    state.kill_all();
    Ok(())
}

/* ---------- shells ---------- */

#[derive(Serialize, Clone)]
pub struct ShellInfo {
    id: &'static str,
    label: &'static str,
}

/// The shells that could exist on this OS, with their labels.
fn candidate_shells() -> &'static [(&'static str, &'static str)] {
    if cfg!(windows) {
        &[
            ("pwsh", "PowerShell 7"),
            ("powershell", "Windows PowerShell"),
            ("gitbash", "Git Bash"),
            ("cmd", "cmd"),
        ]
    } else {
        &[("zsh", "zsh"), ("bash", "bash"), ("fish", "fish")]
    }
}

/// The shells installed on this machine, for the settings.
#[tauri::command]
pub async fn pty_shells() -> Result<Vec<ShellInfo>> {
    tauri::async_runtime::spawn_blocking(|| {
        candidate_shells()
            .iter()
            .filter(|(id, _)| shell_path(id).is_some())
            .map(|&(id, label)| ShellInfo { id, label })
            .collect()
    })
    .await
    .map_err(|e| AppError::Failed(e.to_string()))
}

fn shell_path(id: &str) -> Option<PathBuf> {
    match id {
        "gitbash" => git_bash(),
        other => proc::resolve(other),
    }
}

/// Git for Windows' bash (not WSL's, which lives in System32).
pub fn git_bash() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("CLAUDE_CODE_GIT_BASH_PATH") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let bases = [
        std::env::var("ProgramFiles").ok(),
        std::env::var("ProgramW6432").ok(),
        std::env::var("LOCALAPPDATA")
            .ok()
            .map(|l| format!("{l}\\Programs")),
    ];
    for base in bases.into_iter().flatten() {
        let p = PathBuf::from(base).join("Git").join("bin").join("bash.exe");
        if p.is_file() {
            return Some(p);
        }
    }
    proc::resolve("bash").filter(|p| !p.to_string_lossy().to_lowercase().contains("system32"))
}

fn default_shell() -> String {
    if cfg!(windows) {
        if proc::resolve("pwsh").is_some() {
            "pwsh"
        } else {
            "powershell"
        }
        .into()
    } else {
        std::env::var("SHELL")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "/bin/zsh"
                } else {
                    "/bin/bash"
                }
                .into()
            })
    }
}

/// Which start-up flavour a shell needs, from the chosen id and the program's file stem.
#[derive(Debug, PartialEq)]
enum Flavor {
    PowerShell,
    Cmd,
    Bash,
    Zsh,
    Other,
}

fn flavor(choice: &str, stem: &str) -> Flavor {
    match (choice, stem) {
        (_, "pwsh") | (_, "powershell") => Flavor::PowerShell,
        (_, "cmd") => Flavor::Cmd,
        ("gitbash", _) | (_, "bash") => Flavor::Bash,
        (_, "zsh") => Flavor::Zsh,
        _ => Flavor::Other,
    }
}

/// The command that opens the chosen shell, set up to report its folder through OSC 7.
fn shell_command(choice: &str) -> (CommandBuilder, &'static str) {
    // The shell is looked up once: the chosen one if it exists, else the default.
    let found = Some(choice)
        .filter(|c| !c.is_empty())
        .and_then(|c| shell_path(c).map(|p| (c.to_string(), p)));
    let (choice, program) = found.unwrap_or_else(|| {
        let d = default_shell();
        let p = shell_path(&d).unwrap_or_else(|| PathBuf::from(&d));
        (d, p)
    });
    let stem = PathBuf::from(&choice)
        .file_stem()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut c = CommandBuilder::new(&program);
    let kind = match flavor(&choice, &stem) {
        Flavor::PowerShell => {
            // -EncodedCommand: independent of the execution policy and of quoting; the user's
            // profile loads first.
            c.args([
                "-NoLogo",
                "-NoExit",
                "-EncodedCommand",
                encode_ps(PS_INIT).as_str(),
            ]);
            "pwsh"
        }
        Flavor::Cmd => {
            c.args(["/K", "prompt $E]7;file://localhost/$P$E\\$P$G"]);
            "cmd"
        }
        Flavor::Bash => {
            let rc = init_file("brisa.bash", BASH_INIT);
            c.arg("--rcfile");
            c.arg(rc.to_string_lossy().replace('\\', "/"));
            c.arg("-i");
            "posix"
        }
        Flavor::Zsh => {
            // Our own ZDOTDIR that loads your zsh files and adds the folder report (as VS Code does).
            let dir = zsh_dir();
            if let Ok(user) = std::env::var("ZDOTDIR") {
                c.env("BRISA_USER_ZDOTDIR", user);
            }
            c.env("ZDOTDIR", dir.to_string_lossy().to_string());
            c.arg("-l");
            "posix"
        }
        Flavor::Other => {
            c.arg("-l");
            "posix"
        }
    };
    (c, kind)
}

fn encode_ps(script: &str) -> String {
    let bytes: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    B64.encode(bytes)
}

fn init_file(name: &str, content: &str) -> PathBuf {
    let p = paths::brisa_dir().join("shell").join(name);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::read_to_string(&p).ok().as_deref() != Some(content) {
        let _ = std::fs::write(&p, content);
    }
    p
}

fn zsh_dir() -> PathBuf {
    for (name, content) in [
        (".zshenv", ZSH_ENV),
        (".zprofile", ZSH_PROFILE),
        (".zshrc", ZSH_RC),
    ] {
        init_file(&format!("zsh/{name}"), content);
    }
    paths::brisa_dir().join("shell").join("zsh")
}

const PS_INIT: &str = include_str!("../shell/brisa.ps1");
const BASH_INIT: &str = include_str!("../shell/brisa.bash");
const ZSH_ENV: &str = include_str!("../shell/zsh/.zshenv");
const ZSH_PROFILE: &str = include_str!("../shell/zsh/.zprofile");
const ZSH_RC: &str = include_str!("../shell/zsh/.zshrc");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_powershell_utf16le() {
        // "a" in UTF-16LE is 61 00 → "YQA=".
        assert_eq!(encode_ps("a"), "YQA=");
    }

    #[test]
    fn picks_the_start_up_flavor() {
        assert_eq!(flavor("pwsh", "pwsh"), Flavor::PowerShell);
        assert_eq!(flavor("/usr/bin/x", "powershell"), Flavor::PowerShell);
        assert_eq!(flavor("cmd", "cmd"), Flavor::Cmd);
        assert_eq!(flavor("gitbash", "bash"), Flavor::Bash);
        assert_eq!(flavor("/bin/bash", "bash"), Flavor::Bash);
        assert_eq!(flavor("/bin/zsh", "zsh"), Flavor::Zsh);
        assert_eq!(flavor("fish", "fish"), Flavor::Other);
    }

    #[test]
    fn never_opens_a_zero_sized_pty() {
        let s = size(0, 1);
        assert_eq!((s.rows, s.cols), (2, 2));
        let s = size(40, 120);
        assert_eq!((s.rows, s.cols), (40, 120));
    }

    #[test]
    fn batches_queued_output_and_stops_when_closed() {
        let (tx, rx) = mpsc::channel();
        tx.send(b"ab".to_vec()).unwrap();
        tx.send(b"cd".to_vec()).unwrap();
        drop(tx);
        let mut sent = Vec::new();
        batch_loop(rx, |c| {
            sent.push(c);
            true
        });
        assert_eq!(sent, vec![b"abcd".to_vec()]);
    }

    #[test]
    fn lists_shells_for_this_os() {
        let ids: Vec<_> = candidate_shells().iter().map(|(id, _)| *id).collect();
        if cfg!(windows) {
            assert!(ids.contains(&"pwsh") && ids.contains(&"gitbash"));
        } else {
            assert!(ids.contains(&"zsh") && ids.contains(&"bash"));
        }
    }
}
