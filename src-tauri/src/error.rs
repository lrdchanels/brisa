//! The error type every command returns. It reaches the frontend as `{ kind, message }`
//! (see src/lib/errors.ts), so the UI can branch on `kind` and always has a message to show.
//!
//! Filesystem errors keep Node-like kinds (`not_found`, `permission`, `exists`) because the UI
//! branches on them (a missing ~/.claude/settings.json is not an error, for instance).

use serde::{Serialize, Serializer};
use std::io;

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Not allowed: {0}")]
    NotAllowed(String),
    #[error("{action} {path}: {source}")]
    Io {
        action: &'static str,
        path: String,
        #[source]
        source: io::Error,
    },
    /// A file operation on a path the UI chose (explorer, viewer, Claude Code settings).
    #[error("{message}")]
    Fs { kind: &'static str, message: String },
    /// A request was cancelled by the user (`claude -p`).
    #[error("aborted")]
    Aborted,
    /// Anything else: processes, terminals, the tray. The message is shown as is.
    #[error("{0}")]
    Failed(String),
    #[error("{0}")]
    Tauri(String),
}

impl AppError {
    pub fn io(action: &'static str, path: &std::path::Path, source: io::Error) -> Self {
        AppError::Io {
            action,
            path: path.display().to_string(),
            source,
        }
    }

    /// An I/O error on `path`, with the kind the UI checks.
    pub fn fs(e: io::Error, path: &str) -> Self {
        let kind = match e.kind() {
            io::ErrorKind::NotFound => "not_found",
            io::ErrorKind::PermissionDenied => "permission",
            io::ErrorKind::AlreadyExists => "exists",
            _ => "io",
        };
        AppError::Fs {
            kind,
            message: format!("{e}: {path}"),
        }
    }

    fn kind(&self) -> &'static str {
        match self {
            AppError::NotAllowed(_) => "not_allowed",
            AppError::Io { .. } => "io",
            AppError::Fs { kind, .. } => kind,
            AppError::Aborted => "aborted",
            AppError::Failed(_) => "failed",
            AppError::Tauri(_) => "tauri",
        }
    }
}

impl From<tauri::Error> for AppError {
    fn from(e: tauri::Error) -> Self {
        AppError::Tauri(e.to_string())
    }
}

impl From<String> for AppError {
    fn from(s: String) -> Self {
        AppError::Failed(s)
    }
}

impl From<&str> for AppError {
    fn from(s: &str) -> Self {
        AppError::Failed(s.to_string())
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("AppError", 2)?;
        st.serialize_field("kind", self.kind())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}

pub type Result<T> = std::result::Result<T, AppError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_kind_and_message() {
        let e = AppError::NotAllowed("x.json".into());
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"kind":"not_allowed","message":"Not allowed: x.json"}"#
        );
    }

    #[test]
    fn maps_io_kinds() {
        let e = AppError::fs(io::Error::from(io::ErrorKind::NotFound), "/x");
        assert_eq!(e.kind(), "not_found");
        assert!(e.to_string().ends_with(": /x"));
        let e = AppError::fs(io::Error::from(io::ErrorKind::PermissionDenied), "/x");
        assert_eq!(e.kind(), "permission");
        assert_eq!(AppError::from("boom").kind(), "failed");
        assert_eq!(AppError::Aborted.kind(), "aborted");
    }
}
