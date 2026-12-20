// SPDX-License-Identifier: MPL-2.0
//! The update record of a registered service and the attempts of an armed release.
//!
//! `ai` keeps pointing at the known-good release, so every start of the service
//! runs known-good code first. When a staged release is armed, the
//! known-good supervisor counts an attempt and hands over to the armed
//! release's supervisor, which confirms itself after ten healthy minutes. A
//! clean stop gives its attempt back. After three unclean attempts the
//! known-good supervisor disarms the release, records it as failed and starts.

use std::ffi::OsStr;
use std::fs::{self, File};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::install;
use crate::sys;

/// How long an armed release must stay healthy before it becomes `ai`.
pub const CONFIRM_AFTER: Duration = Duration::from_secs(10 * 60);
/// Unclean attempts after which the known-good release gives up on an armed one.
const MAX_ATTEMPTS: u32 = 3;

/// `update.json` next to the release directories, changed under `install.lock`.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct UpdateRecord {
    /// The release directory (`ai-<16 hex>`) armed for the next start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub armed: Option<String>,
    /// Attempts of the armed release that have not ended in a clean stop.
    #[serde(default)]
    pub attempts: u32,
    /// Builds that failed on this computer. They are never armed again automatically.
    #[serde(default)]
    pub failed: Vec<u64>,
}

impl UpdateRecord {
    fn is_armed(&self, release: &Path) -> bool {
        self.armed.as_deref().map(OsStr::new) == release.file_name()
    }
}

fn lock(base: &Path) -> AppResult<File> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(base.join("install.lock"))?;
    sys::flock_ex(lock.as_raw_fd())?;
    Ok(lock)
}

pub fn read(base: &Path) -> AppResult<UpdateRecord> {
    match fs::read_to_string(base.join("update.json")) {
        Ok(text) => Ok(serde_json::from_str(&text)?),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(UpdateRecord::default()),
        Err(err) => Err(err.into()),
    }
}

fn write(base: &Path, record: &UpdateRecord) -> AppResult<()> {
    sys::write_state_atomic(&base.join("update.json"), &serde_json::to_value(record)?)
}

fn point(base: &Path, link: &str, target: &OsStr) -> AppResult<()> {
    let tmp = sys::create_temp_dir(base, ".tmp-update-")?;
    let staged = tmp.path().join(link);
    std::os::unix::fs::symlink(target, &staged)?;
    fs::rename(&staged, base.join(link))?;
    Ok(())
}

/// Until hosts take an update slot, the staged release (`ai-next`) is armed,
/// whichever updater staged it. A build that failed here is never armed again.
fn arm_staged(base: &Path, record: &mut UpdateRecord) {
    let Some(name) = fs::read_link(base.join("ai-next"))
        .ok()
        .and_then(|target| target.file_name()?.to_str().map(String::from))
    else {
        return;
    };
    if record.armed.as_deref() != Some(name.as_str())
        && install::candidate_build(base, &base.join(&name))
            .is_some_and(|build| !record.failed.contains(&build))
    {
        record.armed = Some(name);
        record.attempts = 0;
    }
}

/// Run at every start of the service from `root`. The known-good release hands
/// over to an armed release and never returns, or disarms it after its last
/// attempt. Returns whether `root` runs an attempt of the armed release.
pub fn start(base: &Path, root: &Path) -> AppResult<bool> {
    let lock = lock(base)?;
    let mut record = read(base)?;
    if fs::canonicalize(base.join("ai"))? != root {
        return Ok(record.is_armed(root));
    }
    arm_staged(base, &mut record);
    let Some(armed) = record.armed.clone() else {
        install::prune(base, 1, None);
        return Ok(false);
    };
    let release = base.join(&armed);
    match install::candidate_build(base, &release) {
        Some(_) if record.attempts < MAX_ATTEMPTS => {
            record.attempts += 1;
            write(base, &record)?;
            drop(lock);
            let err = Command::new(release.join("nostreka-ai"))
                .arg("service-run")
                .exec();
            return Err(err.into());
        }
        Some(build) => {
            eprintln!(
                "Build {build} failed {MAX_ATTEMPTS} attempts. Starting the known-good release."
            );
            record.failed.push(build);
        }
        None => eprintln!("Invalid armed release. Starting the installed version."),
    }
    record.armed = None;
    record.attempts = 0;
    write(base, &record)?;
    install::prune(base, 1, None);
    Ok(false)
}

/// Make the armed release running from `root` the known-good release once it
/// passed its confirmation window. The previous release becomes `ai-prev`.
pub fn confirm(base: &Path, root: &Path) -> AppResult<()> {
    let _lock = lock(base)?;
    let name = root
        .file_name()
        .ok_or_else(|| AppError::internal("Invalid release name"))?;
    let previous = fs::canonicalize(base.join("ai"))?;
    if let Some(previous) = previous.file_name()
        && previous != name
    {
        point(base, "ai-prev", previous)?;
    }
    point(base, "ai", name)?;
    if fs::read_link(base.join("ai-next")).is_ok_and(|next| next == name) {
        fs::remove_file(base.join("ai-next"))?;
    }
    let mut record = read(base)?;
    if record.is_armed(root) {
        record.armed = None;
        record.attempts = 0;
        write(base, &record)?;
    }
    install::prune(base, 1, None);
    Ok(())
}

/// Give back the attempt of the armed release running from `root` after a
/// clean stop, such as a reboot or a manual restart, before its confirmation.
pub fn clean_stop(base: &Path, root: &Path) -> AppResult<()> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    if record.is_armed(root) && record.attempts > 0 {
        record.attempts -= 1;
        write(base, &record)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Catches a confirmed release that does not become `ai` with `ai-prev` and stays
    /// armed, and a clean stop that still counts as an unclean attempt.
    #[test]
    fn confirm_promotes_and_clean_stop_gives_back_the_attempt() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-update-").unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        for name in ["ai-aaaaaaaaaaaaaaaa", "ai-bbbbbbbbbbbbbbbb"] {
            fs::create_dir(base.join(name)).unwrap();
        }
        std::os::unix::fs::symlink("ai-aaaaaaaaaaaaaaaa", base.join("ai")).unwrap();
        std::os::unix::fs::symlink("ai-bbbbbbbbbbbbbbbb", base.join("ai-next")).unwrap();
        let armed = base.join("ai-bbbbbbbbbbbbbbbb");
        let record = UpdateRecord {
            armed: Some("ai-bbbbbbbbbbbbbbbb".to_string()),
            attempts: 2,
            failed: vec![],
        };
        write(&base, &record).unwrap();

        clean_stop(&base, &armed).unwrap();
        clean_stop(&base, &base.join("ai-aaaaaaaaaaaaaaaa")).unwrap();
        assert_eq!(read(&base).unwrap().attempts, 1);

        confirm(&base, &armed).unwrap();
        assert_eq!(
            fs::read_link(base.join("ai")).unwrap(),
            Path::new("ai-bbbbbbbbbbbbbbbb")
        );
        assert_eq!(
            fs::read_link(base.join("ai-prev")).unwrap(),
            Path::new("ai-aaaaaaaaaaaaaaaa")
        );
        assert!(fs::symlink_metadata(base.join("ai-next")).is_err());
        let record = read(&base).unwrap();
        assert!(record.armed.is_none() && record.attempts == 0);
    }
}
