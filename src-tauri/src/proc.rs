//! Processes: `run` (git, lsof…), `claude -p` for the texts Claude writes for the app (commit
//! messages, branch names, reviews), killing process trees and fixing PATH on macOS and Linux.

use crate::error::{AppError, Result};
use crate::paths::{brisa_dir, expand};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader, Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicU32, Ordering},
        mpsc, Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::io::AsyncReadExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A command without a console window (Windows) and in its own process group (Unix), so the
/// whole tree can be killed.
pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    c
}

/* ---------- programs: PATH lookup with a cache ---------- */

fn programs() -> &'static Mutex<HashMap<String, PathBuf>> {
    static P: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

/// Finds a program in PATH (on Windows also .exe/.cmd/.bat). Remembered: git runs often and on
/// Windows every lookup is hundreds of checks (PATH × PATHEXT).
pub fn resolve(cmd: &str) -> Option<PathBuf> {
    if let Some(p) = programs().lock().unwrap().get(cmd) {
        return Some(p.clone());
    }
    let mut found = which::which(cmd).ok();
    // npm leaves an extension-less script next to claude.cmd that Windows cannot run.
    if cfg!(windows) && found.as_ref().is_some_and(|p| p.extension().is_none()) {
        found = ["exe", "cmd", "bat"]
            .iter()
            .find_map(|ext| which::which(format!("{cmd}.{ext}")).ok())
            .or(found);
    }
    if let Some(p) = &found {
        programs().lock().unwrap().insert(cmd.to_string(), p.clone());
    }
    found
}

/// When launching fails (uninstalled or moved), look it up again next time.
pub fn forget(cmd: &str) {
    programs().lock().unwrap().remove(cmd);
}

/* ---------- process trees ---------- */

/// A process and everything it launches. Never built with pid 0: on Unix, killpg(0) / kill(0)
/// would signal Brisa's own group.
/// - `group` (claude -p): on Windows a Job Object that kills everything when closed (also if
///   Brisa dies abruptly); on Unix its process group.
/// - `session` (terminal shells, Unix only): the shell leads its session and puts each job
///   (claude, node…) in its own group, so the whole session is signalled. Windows terminals do
///   not use Tree: see pty.rs.
pub struct Tree {
    pid: u32,
    #[cfg(unix)]
    session: bool,
    #[cfg(windows)]
    job: Option<job::Job>,
}

impl Tree {
    pub fn group(pid: u32) -> Option<Tree> {
        if pid == 0 {
            return None;
        }
        Some(Tree {
            pid,
            #[cfg(unix)]
            session: false,
            #[cfg(windows)]
            job: job::Job::for_pid(pid),
        })
    }

    #[cfg(unix)]
    pub fn session(pid: u32) -> Option<Tree> {
        (pid != 0).then_some(Tree { pid, session: true })
    }

    /// Kills now, blocking (on exit the work cannot go to another thread: it would die with the
    /// app). On Unix the shell gets 300 ms after SIGHUP to save its history.
    pub fn kill_now(&self) {
        #[cfg(windows)]
        match &self.job {
            Some(j) => j.terminate(),
            None => kill_tree(self.pid),
        }
        #[cfg(unix)]
        {
            let (pid, session) = (self.pid as libc::pid_t, self.session);
            signal(pid, session, libc::SIGHUP);
            thread::sleep(Duration::from_millis(300));
            signal(pid, session, libc::SIGKILL);
        }
    }

    /// Does not block: the work (signals, pkill, taskkill) happens on another thread.
    pub fn kill(&self) {
        #[cfg(windows)]
        {
            match &self.job {
                Some(j) => j.terminate(),
                None => {
                    let pid = self.pid;
                    thread::spawn(move || kill_tree(pid));
                }
            }
        }
        #[cfg(unix)]
        {
            // SIGHUP first (the shell passes it to its jobs and saves history); SIGKILL 800 ms later.
            let (pid, session) = (self.pid as libc::pid_t, self.session);
            thread::spawn(move || {
                signal(pid, session, libc::SIGHUP);
                thread::sleep(Duration::from_millis(800));
                signal(pid, session, libc::SIGKILL);
            });
        }
    }
}

#[cfg(unix)]
fn signal(pid: libc::pid_t, session: bool, sig: libc::c_int) {
    if pid <= 0 {
        return;
    }
    // Only to the group: the pid leads its group (process_group(0) or the pty's setsid). A direct
    // kill(pid) could hit another process if the shell exited and the pid was reused.
    // SAFETY: only sends a signal to a specific group (> 0); touches no memory.
    unsafe {
        libc::killpg(pid, sig);
    }
    // Jobs the shell put in other groups are still in its session (session id = shell pid).
    if session {
        let name = if sig == libc::SIGKILL { "-KILL" } else { "-HUP" };
        let _ = Command::new("pkill")
            .args([name, "-s", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Kills a tree without a Job Object now (Windows: taskkill /T; Unix: SIGKILL to the group).
/// Blocks: call it from a thread or task that is not the UI's.
pub fn kill_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        let _ = command("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        // SAFETY: only sends a signal to a pid/group (> 0); touches no memory.
        unsafe {
            libc::killpg(pid as libc::pid_t, libc::SIGKILL);
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
    }
}

#[cfg(windows)]
mod job {
    use std::{ffi::c_void, mem, ptr};
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
        },
    };

    /// A Job Object handle with KILL_ON_JOB_CLOSE (stored as isize so it is Send + Sync).
    /// Only for `claude -p`: it launches no windowed programs, so everything can die together.
    pub struct Job(isize);

    impl Job {
        pub fn for_pid(pid: u32) -> Option<Job> {
            // SAFETY: Win32 calls with valid pointers; every handle is closed if something fails.
            unsafe {
                let job = CreateJobObjectW(ptr::null(), ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let set = SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const c_void,
                    mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                let ok = set != 0 && !process.is_null() && AssignProcessToJobObject(job, process) != 0;
                if !process.is_null() {
                    CloseHandle(process);
                }
                if !ok {
                    CloseHandle(job);
                    return None;
                }
                Some(Job(job as isize))
            }
        }

        pub fn terminate(&self) {
            // SAFETY: the handle is ours and stays open until Drop.
            unsafe {
                TerminateJobObject(self.0 as *mut c_void, 1);
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // Closing the last handle makes KILL_ON_JOB_CLOSE end whatever is left inside.
            // SAFETY: closed exactly once.
            unsafe {
                CloseHandle(self.0 as *mut c_void);
            }
        }
    }
}

/* ---------- run ---------- */

#[derive(Serialize, Debug)]
pub struct RunOut {
    code: i32,
    out: String,
    err: String,
}

impl RunOut {
    fn failed(err: String) -> RunOut {
        RunOut {
            code: -1,
            out: String::new(),
            err,
        }
    }
}

/// Short processes (git…): async with tokio, no thread per call, never blocking the runtime.
/// A failure to launch is a result with code -1, like a command that failed: the UI shows `err`.
#[tauri::command]
pub async fn run(
    cmd: String,
    args: Vec<String>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<RunOut> {
    let Some(program) = resolve(&cmd) else {
        return Ok(RunOut::failed(format!("{cmd}: not found in PATH")));
    };
    let mut std_cmd = command(&program);
    // GIT_OPTIONAL_LOCKS=0: the panel's refresh takes no index.lock and never clashes with the
    // user's own git commands in a terminal.
    std_cmd
        .args(&args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd.filter(|d| !d.is_empty()) {
        std_cmd.current_dir(expand(&dir));
    }
    let mut c = tokio::process::Command::from(std_cmd);
    c.kill_on_drop(true);
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => {
            forget(&cmd);
            return Ok(RunOut::failed(e.to_string()));
        }
    };
    let pid = child.id();
    // Read the outputs while waiting, so a full pipe never blocks the process.
    let (mut so, mut se) = (child.stdout.take(), child.stderr.take());
    let mut out = tokio::spawn(async move {
        let mut b = Vec::new();
        if let Some(s) = so.as_mut() {
            let _ = s.read_to_end(&mut b).await;
        }
        b
    });
    let mut err = tokio::spawn(async move {
        let mut b = Vec::new();
        if let Some(s) = se.as_mut() {
            let _ = s.read_to_end(&mut b).await;
        }
        b
    });
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(30_000));
    let (code, timed_out) = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(status) => (status.ok().and_then(|s| s.code()).unwrap_or(-1), false),
        Err(_) => {
            if let Some(pid) = pid {
                let _ = tauri::async_runtime::spawn_blocking(move || kill_tree(pid)).await;
            }
            let _ = child.kill().await;
            (-1, true)
        }
    };
    // A grandchild holding the pipe open (a credential helper, say) does not extend the wait; if
    // draining times out the read is abandoned, so the task never hangs forever.
    let drain = Duration::from_secs(2);
    let out = match tokio::time::timeout(drain, &mut out).await {
        Ok(r) => r.unwrap_or_default(),
        Err(_) => {
            out.abort();
            Vec::new()
        }
    };
    let err = match tokio::time::timeout(drain, &mut err).await {
        Ok(r) => r.unwrap_or_default(),
        Err(_) => {
            err.abort();
            Vec::new()
        }
    };
    let mut err = String::from_utf8_lossy(&err).into_owned();
    if timed_out {
        err.push_str("timed out");
    }
    Ok(RunOut {
        code,
        out: String::from_utf8_lossy(&out).into_owned(),
        err,
    })
}

/* ---------- claude -p ---------- */

/// Running `claude -p` jobs. Ids come from Rust (`sample_new`) so they never repeat after a page
/// reload. A cancel that arrives before the start is noted in `cancelled` and honoured on launch.
/// `running` and `cancelled` share one lock, so a cancel cannot slip between "is it running?" and
/// "note it for later" while the job starts.
#[derive(Default)]
pub struct Samples {
    next: AtomicU32,
    state: Mutex<SampleState>,
}

#[derive(Default)]
struct SampleState {
    running: HashMap<u32, Arc<Tree>>,
    cancelled: HashSet<u32>,
}

impl Samples {
    /// On exit: blocks until they are killed.
    pub fn kill_all_now(&self) {
        let all: Vec<_> = self
            .state
            .lock()
            .unwrap()
            .running
            .drain()
            .map(|(_, t)| t)
            .collect();
        for t in all {
            t.kill_now();
        }
    }
}

#[tauri::command]
pub fn sample_new(state: State<'_, Samples>) -> Result<u32> {
    Ok(state.next.fetch_add(1, Ordering::Relaxed) + 1)
}

/// Only these model aliases are accepted from the UI; anything else uses the user's default.
fn allowed_model(model: Option<String>) -> Option<String> {
    model.filter(|m| matches!(m.as_str(), "haiku" | "sonnet"))
}

/// Runs `claude -p`, sending each new text chunk through `on_text` (the UI joins them), and
/// returns the complete final text. Without `model`, the user's default model.
#[tauri::command]
pub async fn sample_start(
    app: AppHandle,
    id: u32,
    prompt: String,
    model: Option<String>,
    on_text: Channel<String>,
) -> Result<String> {
    let claude = resolve("claude").ok_or("Claude Code's CLI (`claude`) is not in PATH.")?;
    let model = allowed_model(model);
    tauri::async_runtime::spawn_blocking(move || {
        let samples = app.state::<Samples>();
        let r = sample_blocking(&samples, id, &claude, &prompt, model.as_deref(), &on_text, true);
        // Old CLIs do not know --include-partial-messages: retry without streaming the text.
        match r {
            Err(AppError::Failed(e)) if e.contains("unknown option") => {
                sample_blocking(&samples, id, &claude, &prompt, model.as_deref(), &on_text, false)
            }
            r => r,
        }
    })
    .await
    .map_err(|e| AppError::Failed(e.to_string()))?
}

#[tauri::command]
pub async fn sample_cancel(state: State<'_, Samples>, id: u32) -> Result<()> {
    let t = {
        let mut s = state.state.lock().unwrap();
        let t = s.running.remove(&id);
        if t.is_none() {
            // Not started yet: it is cancelled as soon as it starts.
            s.cancelled.insert(id);
        }
        t
    };
    if let Some(t) = t {
        t.kill();
    }
    Ok(())
}

/// What is known so far from `claude -p`'s stream-json output.
#[derive(Default, Debug)]
struct Parsed {
    streamed: String,
    assistant: String,
    result: Option<String>,
    error: Option<String>,
}

impl Parsed {
    /// Feeds one output line; returns the text chunk to show, if the line carried one.
    fn feed(&mut self, line: &str) -> Option<String> {
        let v = serde_json::from_str::<serde_json::Value>(line).ok()?;
        match v["type"].as_str() {
            Some("stream_event") => {
                let ev = &v["event"];
                if ev["type"] == "content_block_delta" && ev["delta"]["type"] == "text_delta" {
                    let delta = ev["delta"]["text"].as_str().unwrap_or("");
                    self.streamed.push_str(delta);
                    return Some(delta.to_string());
                }
                None
            }
            Some("assistant") => {
                let text: String = v["message"]["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|b| b["type"] == "text")
                    .filter_map(|b| b["text"].as_str())
                    .collect();
                if text.is_empty() {
                    return None;
                }
                // Without partial chunks (old CLI) the whole message counts as one chunk.
                let chunk = (self.streamed.is_empty() && self.assistant.is_empty()).then(|| text.clone());
                self.assistant = text;
                chunk
            }
            Some("result") => {
                let text = v["result"].as_str().unwrap_or("").to_string();
                let failed = v["is_error"].as_bool().unwrap_or(false)
                    || v["subtype"].as_str().is_some_and(|s| s != "success");
                if failed {
                    self.error = Some(if text.is_empty() {
                        v["subtype"].as_str().unwrap_or("error").to_string()
                    } else {
                        text
                    });
                } else {
                    self.result = Some(text);
                }
                None
            }
            _ => None,
        }
    }

    /// The final answer: the result, else the last assistant message, else what was streamed.
    fn answer(self) -> Option<std::result::Result<String, String>> {
        if let Some(e) = self.error {
            return Some(Err(e));
        }
        if let Some(r) = self.result.filter(|r| !r.is_empty()) {
            return Some(Ok(r));
        }
        if !self.assistant.is_empty() {
            return Some(Ok(self.assistant));
        }
        (!self.streamed.is_empty()).then_some(Ok(self.streamed))
    }
}

fn sample_blocking(
    samples: &Samples,
    id: u32,
    claude: &PathBuf,
    prompt: &str,
    model: Option<&str>,
    on_text: &Channel<String>,
    partial: bool,
) -> Result<String> {
    if samples.state.lock().unwrap().cancelled.remove(&id) {
        return Err(AppError::Aborted);
    }
    // Runs in ~/.brisa/sample so these conversations never become the project's latest (--continue).
    let dir = brisa_dir().join("sample");
    let _ = std::fs::create_dir_all(&dir);
    let mut c = command(claude);
    c.args(["-p", "--output-format", "stream-json", "--verbose"]);
    if partial {
        c.arg("--include-partial-messages");
    }
    if let Some(m) = model {
        c.args(["--model", m]);
    }
    c.current_dir(&dir)
        .env_remove("BRISA_TAB")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = c.spawn().map_err(|e| {
        forget("claude");
        AppError::Failed(format!("Could not launch claude: {e}"))
    })?;
    // Without a Tree (pid 0, should not happen) only the Child itself can kill it.
    let tree = Tree::group(child.id()).map(Arc::new);
    // A cancel that arrived while launching (checked under the lock it is registered with).
    let cancelled_early = {
        let mut s = samples.state.lock().unwrap();
        let c = s.cancelled.remove(&id);
        if let (Some(t), false) = (&tree, c) {
            s.running.insert(id, t.clone());
        }
        c
    };
    if cancelled_early {
        match &tree {
            Some(t) => t.kill(),
            None => {
                let _ = child.kill();
            }
        }
    }
    // The prompt goes through stdin: no length limits or quoting problems on the command line.
    if let Some(mut stdin) = child.stdin.take() {
        let prompt = prompt.to_string();
        thread::spawn(move || {
            let _ = stdin.write_all(prompt.as_bytes());
        });
    }
    let (err_tx, err_rx) = mpsc::channel::<String>();
    if let Some(mut se) = child.stderr.take() {
        thread::spawn(move || {
            let mut s = String::new();
            let _ = se.read_to_string(&mut s);
            let _ = err_tx.send(s);
        });
    }
    // stdout is read on another thread: if the process exits but a grandchild keeps the pipe open,
    // wait no more than 2 s after the exit.
    let (line_tx, line_rx) = mpsc::channel::<String>();
    if let Some(so) = child.stdout.take() {
        thread::spawn(move || {
            for line in BufReader::new(so).lines() {
                let Ok(line) = line else { break };
                if line_tx.send(line).is_err() {
                    break;
                }
            }
        });
    }
    let mut parsed = Parsed::default();
    let (mut status, mut exited_at) = (None, None::<Instant>);
    loop {
        match line_rx.recv_timeout(Duration::from_millis(200)) {
            Ok(line) => {
                if let Some(chunk) = parsed.feed(&line) {
                    let _ = on_text.send(chunk);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if exited_at.is_none() {
            if let Ok(Some(s)) = child.try_wait() {
                status = Some(s);
                exited_at = Some(Instant::now());
            }
        }
        if exited_at.is_some_and(|t| t.elapsed() > Duration::from_secs(2)) {
            break;
        }
    }
    let status = match status {
        Some(s) => Ok(s),
        None => child.wait(),
    };
    // Removed from `running` only if it is still this job; if it is gone, it was cancelled.
    let cancelled = match &tree {
        Some(t) => {
            let mut s = samples.state.lock().unwrap();
            match s.running.get(&id) {
                Some(cur) if Arc::ptr_eq(cur, t) => {
                    s.running.remove(&id);
                    false
                }
                _ => true,
            }
        }
        None => samples.state.lock().unwrap().cancelled.remove(&id),
    } || cancelled_early;
    let stderr = err_rx.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    if cancelled {
        return Err(AppError::Aborted);
    }
    if let Some(answer) = parsed.answer() {
        return answer.map_err(AppError::Failed);
    }
    let tail: Vec<&str> = stderr.trim().lines().rev().take(3).collect();
    Err(AppError::Failed(if tail.is_empty() {
        format!(
            "claude finished without an answer ({})",
            status.map(|s| s.to_string()).unwrap_or_default()
        )
    } else {
        tail.into_iter().rev().collect::<Vec<_>>().join("\n")
    }))
}

/* ---------- PATH on macOS and Linux ---------- */

/// macOS and Linux apps opened from the desktop do not inherit the shell's PATH (Homebrew,
/// ~/.local/bin, npm…). Use the one saved last time in ~/.brisa/path (instant start) and ask the
/// login shell in the background for next time. Only the very first time, without a cache, does
/// it wait for the shell (3 s at most).
#[cfg(unix)]
pub fn fix_path_env() {
    let cache = brisa_dir().join("path");
    let cached = std::fs::read_to_string(&cache)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    match cached {
        Some(p) => {
            std::env::set_var("PATH", p);
            // Only the file is refreshed: changing the environment with other threads running is unsafe.
            thread::spawn(move || {
                if let Some(p) = login_path() {
                    let _ = std::fs::write(&cache, p);
                }
            });
        }
        None => {
            if let Some(p) = login_path() {
                std::env::set_var("PATH", &p);
                let _ = std::fs::create_dir_all(brisa_dir());
                let _ = std::fs::write(&cache, p);
            }
        }
    }
}

#[cfg(unix)]
fn login_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    let mut c = command(shell);
    c.args(["-ilc", "printf '\\n__BRISA_PATH__%s' \"$PATH\""])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = c.spawn().ok()?;
    let pid = child.id();
    let mut so = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut s = String::new();
        let _ = so.read_to_string(&mut s);
        let _ = tx.send(s);
    });
    let out = rx.recv_timeout(Duration::from_secs(3)).ok();
    if out.is_none() {
        kill_tree(pid);
    }
    let _ = child.wait();
    parse_login_path(&out?)
}

/// The PATH printed after the marker (login shells may print banners before it).
#[cfg(any(unix, test))]
fn parse_login_path(out: &str) -> Option<String> {
    let (_, p) = out.rsplit_once("__BRISA_PATH__")?;
    Some(p.trim().to_string()).filter(|p| !p.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_tree_without_pid() {
        // Never pid 0: killpg(0) would kill Brisa's own group.
        assert!(Tree::group(0).is_none());
        #[cfg(unix)]
        assert!(Tree::session(0).is_none());
    }

    #[test]
    fn accepts_only_known_models() {
        assert_eq!(allowed_model(Some("haiku".into())).as_deref(), Some("haiku"));
        assert_eq!(allowed_model(Some("sonnet".into())).as_deref(), Some("sonnet"));
        assert_eq!(allowed_model(Some("--dangerous".into())), None);
        assert_eq!(allowed_model(None), None);
    }

    #[test]
    fn parses_streamed_text() {
        let mut p = Parsed::default();
        let d = r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hola"}}}"#;
        assert_eq!(p.feed(d).as_deref(), Some("Hola"));
        let a = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hola mundo"}]}}"#;
        // Already streamed: the full message is not sent again.
        assert_eq!(p.feed(a), None);
        assert_eq!(
            p.feed(r#"{"type":"result","subtype":"success","result":"Final"}"#),
            None
        );
        assert_eq!(p.answer(), Some(Ok("Final".into())));
    }

    #[test]
    fn parses_old_cli_and_errors() {
        let mut p = Parsed::default();
        let a = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Todo"}]}}"#;
        assert_eq!(p.feed(a).as_deref(), Some("Todo"));
        assert_eq!(p.answer(), Some(Ok("Todo".into())));

        let mut e = Parsed::default();
        e.feed(r#"{"type":"result","subtype":"error_max_turns","is_error":true}"#);
        assert_eq!(e.answer(), Some(Err("error_max_turns".into())));
        assert_eq!(Parsed::default().answer(), None);
        assert_eq!(Parsed::default().feed("not json"), None);
    }

    #[test]
    fn reads_login_path_after_marker() {
        assert_eq!(
            parse_login_path("Welcome!\n__BRISA_PATH__/usr/bin:/bin\n").as_deref(),
            Some("/usr/bin:/bin")
        );
        assert_eq!(parse_login_path("no marker"), None);
        assert_eq!(parse_login_path("__BRISA_PATH__  "), None);
    }
}
