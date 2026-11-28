//! `brisa hook` and `brisa status`: called by Claude Code (hooks and statusLine in
//! ~/.claude/settings.json). They start without a window or Tauri, read the JSON on stdin and
//! leave it in ~/.brisa, where the app picks it up at once. They only act inside Brisa: without
//! BRISA_TAB (the tab) they do nothing.
use crate::paths;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    process::Stdio,
    sync::mpsc,
    thread,
    time::Duration,
};

fn tab() -> Option<String> {
    std::env::var("BRISA_TAB")
        .ok()
        .map(|t| {
            t.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
                .collect::<String>()
        })
        .filter(|t| !t.is_empty())
}

fn stdin() -> String {
    let mut s = String::new();
    let _ = std::io::stdin().read_to_string(&mut s);
    s
}

fn truncate(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// Only what the UI uses from the event (PostToolUse carries the whole file).
pub fn reduce(v: &Value) -> Option<Value> {
    let name = v["hook_event_name"].as_str().unwrap_or("");
    Some(match name {
        "PostToolUse" => {
            let input = &v["tool_input"];
            let file = input["file_path"]
                .as_str()
                .or_else(|| input["notebook_path"].as_str())?;
            json!({ "hook_event_name": name, "cwd": v["cwd"], "tool_input": { "file_path": file } })
        }
        // session_id: tells each tab which conversation to resume when Brisa reopens (--resume).
        "Stop" => json!({
            "hook_event_name": name,
            "session_id": v["session_id"],
            "last_assistant_message": truncate(v["last_assistant_message"].as_str().unwrap_or(""), 400)
        }),
        "Notification" => {
            json!({ "hook_event_name": name, "session_id": v["session_id"], "message": v["message"] })
        }
        // The prompt is not kept: it is enough to know Claude started working (and in which conversation).
        "UserPromptSubmit" => json!({ "hook_event_name": name, "session_id": v["session_id"] }),
        "SessionStart" => {
            json!({ "hook_event_name": name, "session_id": v["session_id"], "source": v["source"] })
        }
        "" => return None,
        _ => json!({ "hook_event_name": name }),
    })
}

pub fn hook() -> i32 {
    let Some(tag) = tab() else { return 0 };
    let Ok(v) = serde_json::from_str::<Value>(&stdin()) else {
        return 0;
    };
    let Some(ev) = reduce(&v) else { return 0 };
    let _ = fs::create_dir_all(paths::brisa_dir());
    // One write per line in append mode: events from tabs finishing at once never interleave.
    if let Ok(mut f) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(paths::events_file())
    {
        let _ = f.write_all(format!("{tag}\t{ev}\n").as_bytes());
    }
    0
}

/// "model · effort" for the row Claude Code reserves for the statusLine.
pub fn status_line(v: &Value) -> String {
    let model = v["model"]["display_name"].as_str().unwrap_or("");
    let effort = v["effort"]["level"].as_str().unwrap_or("");
    match (model.is_empty(), effort.is_empty()) {
        (_, true) => model.to_string(),
        (true, false) => effort.to_string(),
        _ => format!("{model} · {effort}"),
    }
}

pub fn status() -> i32 {
    let input = stdin();
    if let Some(tag) = tab() {
        let dir = paths::status_dir();
        let _ = fs::create_dir_all(&dir);
        // Written aside and renamed: the app never reads half a JSON.
        let tmp = dir.join(format!("{tag}.tmp"));
        if fs::write(&tmp, &input).is_ok() {
            let _ = fs::rename(&tmp, dir.join(format!("{tag}.json")));
        }
    }
    // A statusLine you had before Brisa's gets the same input, and its output is shown.
    let prev = fs::read_to_string(paths::brisa_dir().join("prev-statusline.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["command"].as_str().map(str::to_string));
    let out = match prev {
        Some(cmd) => run_previous(&cmd, &input),
        None => serde_json::from_str::<Value>(&input)
            .map(|v| status_line(&v))
            .unwrap_or_default(),
    };
    print!("{out}");
    let _ = std::io::stdout().flush();
    0
}

#[cfg(windows)]
fn cmd_c(cmd: &str) -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut c = crate::proc::command("cmd");
    c.raw_arg("/C").raw_arg(cmd);
    c
}
#[cfg(not(windows))]
fn cmd_c(cmd: &str) -> std::process::Command {
    let mut c = crate::proc::command("sh");
    c.args(["-c", cmd]);
    c
}

fn run_previous(cmd: &str, input: &str) -> String {
    // Claude Code runs statusLines with sh (on Windows, with Git's bash).
    let shell = if cfg!(windows) {
        crate::pty::git_bash().map(|p| p.to_string_lossy().into_owned())
    } else {
        Some("sh".into())
    };
    let mut c = match shell {
        Some(sh) => {
            let mut c = crate::proc::command(sh);
            c.args(["-c", cmd]);
            c
        }
        // cmd.exe does not understand normal argument quoting: the command goes as is.
        None => cmd_c(cmd),
    };
    let Ok(mut child) = c
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return String::new();
    };
    // stdin and stdout on their own threads (a statusLine that never reads its input cannot
    // block us) and 3 s at most: Claude Code waits for this command to paint the row.
    if let Some(mut si) = child.stdin.take() {
        let input = input.to_string();
        thread::spawn(move || {
            let _ = si.write_all(input.as_bytes());
        });
    }
    let Some(mut so) = child.stdout.take() else {
        return String::new();
    };
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut b = Vec::new();
        let _ = so.read_to_end(&mut b);
        let _ = tx.send(b);
    });
    match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(out) => {
            let _ = child.wait();
            String::from_utf8_lossy(&out).into_owned()
        }
        Err(_) => {
            crate::proc::kill_tree(child.id());
            let _ = child.kill();
            String::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reduces_post_tool_use_to_path() {
        let v = json!({ "hook_event_name": "PostToolUse", "cwd": "/p", "tool_input": { "file_path": "/p/a.rs", "content": "x".repeat(10_000) } });
        let r = reduce(&v).unwrap();
        assert_eq!(r["tool_input"]["file_path"], "/p/a.rs");
        assert!(r["tool_input"]["content"].is_null());
        assert!(reduce(&json!({ "hook_event_name": "PostToolUse", "tool_input": {} })).is_none());
    }

    #[test]
    fn keeps_notification_message_and_trims_stop() {
        let n = reduce(&json!({ "hook_event_name": "Notification", "message": "Claude needs your permission to use Bash" })).unwrap();
        assert_eq!(n["message"], "Claude needs your permission to use Bash");
        let s = reduce(&json!({ "hook_event_name": "Stop", "last_assistant_message": "a".repeat(1000) }))
            .unwrap();
        assert_eq!(s["last_assistant_message"].as_str().unwrap().len(), 400);
    }

    #[test]
    fn keeps_session_id() {
        let s = reduce(
            &json!({ "hook_event_name": "Stop", "session_id": "abc-123", "transcript_path": "/x.jsonl" }),
        )
        .unwrap();
        assert_eq!(s["session_id"], "abc-123");
        assert!(s["transcript_path"].is_null());
        let n =
            reduce(&json!({ "hook_event_name": "Notification", "session_id": "abc-123", "message": "m" }))
                .unwrap();
        assert_eq!(n["session_id"], "abc-123");
    }

    #[test]
    fn keeps_turn_events_without_prompt() {
        let u = reduce(
            &json!({ "hook_event_name": "UserPromptSubmit", "session_id": "s1", "prompt": "secreto" }),
        )
        .unwrap();
        assert_eq!(u["session_id"], "s1");
        assert!(u["prompt"].is_null());
        let s = reduce(&json!({ "hook_event_name": "SessionStart", "session_id": "s2", "source": "resume", "model": "x" })).unwrap();
        assert_eq!(s["source"], "resume");
        assert!(s["model"].is_null());
    }

    #[test]
    fn formats_status_line() {
        assert_eq!(
            status_line(&json!({ "model": { "display_name": "Opus" }, "effort": { "level": "high" } })),
            "Opus · high"
        );
        assert_eq!(
            status_line(&json!({ "model": { "display_name": "Opus" } })),
            "Opus"
        );
        assert_eq!(status_line(&json!({})), "");
    }
}
