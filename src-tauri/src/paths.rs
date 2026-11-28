//! Paths: `~` expansion, Brisa's own folders and path comparison.

use std::path::{Path, PathBuf};

pub fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// `~`, `~/x` and `~\x` → the home folder. Anything else is left alone (Windows accepts `/`).
pub fn expand(p: &str) -> PathBuf {
    if p == "~" {
        return home();
    }
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        return home().join(rest);
    }
    PathBuf::from(p)
}

/// ~/.brisa: hook events, statusLine snapshots and the shell start-up scripts.
pub fn brisa_dir() -> PathBuf {
    home().join(".brisa")
}

pub fn events_file() -> PathBuf {
    brisa_dir().join("events.tsv")
}

pub fn status_dir() -> PathBuf {
    brisa_dir().join("status")
}

/// For comparing paths: forward slashes and, on Windows, case-insensitive.
pub fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let s = s
        .strip_prefix("//?/")
        .unwrap_or(&s)
        .trim_end_matches('/')
        .to_string();
    if cfg!(windows) {
        s.to_lowercase()
    } else {
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_tilde() {
        assert_eq!(expand("~"), home());
        assert_eq!(expand("~/a/b"), home().join("a/b"));
        assert_eq!(expand("~\\a"), home().join("a"));
        assert_eq!(expand("/x/~"), PathBuf::from("/x/~"));
        assert_eq!(expand("~user"), PathBuf::from("~user"));
    }

    #[test]
    fn normalizes() {
        assert_eq!(norm(Path::new("a/b/")), "a/b");
        assert_eq!(norm(Path::new("a\\b")), "a/b");
    }
}
