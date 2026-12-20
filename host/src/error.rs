// SPDX-License-Identifier: MPL-2.0
use std::fmt;

#[derive(Debug)]
pub enum AppError {
    /// User-facing error printed verbatim with exit status 1.
    Message(String),
    /// Silent exit with a specific status code (e.g. exit(2) on archive digest mismatch).
    ExitCode(i32),
    /// Internal / IO error mapped to a safe top-level fallback message.
    Internal(String),
}

impl AppError {
    pub fn msg(s: impl Into<String>) -> Self {
        Self::Message(s.into())
    }

    pub fn internal(s: impl Into<String>) -> Self {
        Self::Internal(s.into())
    }

    pub fn is_connection(&self) -> bool {
        matches!(self, Self::Internal(_))
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Message(m) | Self::Internal(m) => f.write_str(m),
            Self::ExitCode(code) => write!(f, "exit {code}"),
        }
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        Self::Internal(err.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;
