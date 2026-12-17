// SPDX-License-Identifier: MPL-2.0
//! Browser helper binary bundled in nostreka-client to verify and install a Nostreka AI archive.

use std::path::Path;
use std::process::ExitCode;

use nostreka_host::error::AppError;
use nostreka_host::{install, sys};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 2 {
        eprintln!("Usage: nostreka-install ARCHIVE");
        return ExitCode::from(2);
    }
    let exe_dir = match sys::canonical_root() {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    match install::run_archive_install(&exe_dir, Path::new(&args[1])) {
        Ok(()) => ExitCode::SUCCESS,
        Err(AppError::ExitCode(code)) => ExitCode::from(code as u8),
        Err(AppError::Message(msg)) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
        Err(AppError::Internal(_)) => {
            eprintln!("Could not install Nostreka AI.");
            ExitCode::FAILURE
        }
    }
}
