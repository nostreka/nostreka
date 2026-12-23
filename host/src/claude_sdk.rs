// SPDX-License-Identifier: MPL-2.0
//! Install the Claude Agent SDK for the local engine. Its license keeps it out
//! of the release, so it comes from npm to the computer that uses it.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::error::{AppError, AppResult};
use crate::install;
use crate::service;
use crate::session;
use crate::sys;

/// `build-seszat.sh --bump` checks the SDK version against the pinned engine.
const PACKAGES: [&str; 4] = [
    "@anthropic-ai/claude-agent-sdk@0.3.321",
    "@anthropic-ai/sdk@0.93.0",
    "@modelcontextprotocol/sdk@1.32.2",
    "zod@4.6.7",
];

/// The file the engine looks for when it starts.
pub(crate) fn installed(engine_home: &Path) -> bool {
    engine_home
        .join("claude/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")
        .is_file()
}

/// `nostreka-ai claude-sdk`. `home` is the operator directory (`NOSTREKA_HOME`),
/// which differs from the engine's when setup adopted an existing installation.
pub fn run(home: &Path) -> AppResult<()> {
    let base = install::installation()?;
    let home = session::resolve_path(home)?;
    let service = service::read_managed_config(&base.join("hosting.json"))?
        .filter(|config| Path::new(&config.operator) == home || Path::new(&config.home) == home);
    let engine = service
        .as_ref()
        .map_or(home, |config| PathBuf::from(&config.home));
    sys::mkdir_p_private(&engine)?;
    let target = engine.join("claude");
    let status = Command::new("npm")
        .args(["install", "--ignore-scripts", "--omit=optional"])
        .args(["--no-audit", "--no-fund", "--prefix"])
        .arg(&target)
        .args(PACKAGES)
        .status()
        .map_err(|err| match err.kind() {
            ErrorKind::NotFound => AppError::msg(
                "npm was not found. Install Node.js with npm and run nostreka-ai claude-sdk again.",
            ),
            _ => err.into(),
        })?;
    if !status.success() || !installed(&engine) {
        return Err(AppError::msg(
            "npm could not install the Claude Agent SDK. Check the output above and try again.",
        ));
    }
    println!("Installed the Claude Agent SDK in {}.", target.display());
    // A restart ends running work, so its owner picks the moment.
    if service.is_some() {
        println!(
            "Restart the host when no agent is working: {}",
            service::restart_hint()
        );
    } else {
        println!(
            "Restart the host to use it. In Nostreka, open Fleet → This computer & Sync, choose Disable and then Use this computer as a host."
        );
    }
    Ok(())
}
