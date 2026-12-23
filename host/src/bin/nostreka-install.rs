// SPDX-License-Identifier: MPL-2.0
//! Browser helper binary bundled in nostreka-client to download, verify and install or update Nostreka AI.

use std::process::ExitCode;

use nostreka_host::error::AppError;
use nostreka_host::{install, sys};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let update_only = match args.as_slice() {
        [_] => false,
        [_, flag] if flag == "--update" => true,
        _ => {
            eprintln!("Usage: nostreka-install [--update]");
            return ExitCode::from(2);
        }
    };
    let exe_dir = match sys::canonical_root() {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };
    match install::run_browser_install(&exe_dir, update_only) {
        Ok(()) => ExitCode::SUCCESS,
        Err(AppError::ExitCode(code)) => ExitCode::from(code as u8),
        Err(AppError::Message(msg)) => {
            eprintln!("{msg}");
            // The browser explains a missing library in the user's language.
            if msg == install::NEEDS_LIBATOMIC {
                ExitCode::from(3)
            } else {
                ExitCode::FAILURE
            }
        }
        Err(AppError::Internal(_)) => {
            eprintln!("Could not install Nostreka AI.");
            ExitCode::FAILURE
        }
    }
}
