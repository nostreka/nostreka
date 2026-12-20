// SPDX-License-Identifier: MPL-2.0
//! The update record of a registered service and the attempts of an armed release.
//!
//! `ai` keeps pointing at the known-good release, so every start of the service
//! runs known-good code first. When a staged release is armed, the
//! known-good supervisor counts an attempt and hands over to the armed
//! release's supervisor, which confirms itself after ten healthy minutes. A
//! clean stop gives its attempt back. After three unclean attempts the
//! known-good supervisor disarms the release, records it as failed, restores the
//! databases it copied before the first attempt and starts.

mod databases;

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
use crate::session::ManagedConfig;
use crate::sys;
use databases::Databases;

/// How long an armed release must stay healthy before it becomes `ai`.
pub const CONFIRM_AFTER: Duration = Duration::from_secs(10 * 60);
/// Unclean attempts after which the known-good release gives up on an armed one.
const MAX_ATTEMPTS: u32 = 3;

/// `update.json` next to the release directories, changed under `install.lock`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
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
    /// Why the staged release was not armed at the last start, such as missing
    /// space for its database copy. It is tried again at the next start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<String>,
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
/// A release that migrates the engine database waits until there is room to copy it.
fn arm_staged(base: &Path, databases: &Databases, record: &mut UpdateRecord) {
    record.waiting = None;
    let Some(name) = fs::read_link(base.join("ai-next"))
        .ok()
        .and_then(|target| target.file_name()?.to_str().map(String::from))
    else {
        return;
    };
    let release = base.join(&name);
    if record.armed.as_deref() == Some(name.as_str())
        || !install::candidate_build(base, &release)
            .is_some_and(|build| !record.failed.contains(&build))
    {
        return;
    }
    match databases.check_room(&release) {
        Ok(()) => {
            record.armed = Some(name);
            record.attempts = 0;
        }
        Err(err) => wait(record, format!("{name} is not armed: {err}")),
    }
}

fn wait(record: &mut UpdateRecord, reason: String) {
    eprintln!("{reason}");
    record.waiting = Some(reason);
}

/// Run at every start of the service from `root`, before anything that the
/// armed release's data could make fail. The known-good release hands over to
/// an armed release and never returns, or disarms it after its last attempt.
/// Returns whether `root` runs an attempt of the armed release.
pub fn start(base: &Path, root: &Path, config: &ManagedConfig) -> AppResult<bool> {
    let lock = lock(base)?;
    let mut record = read(base)?;
    if fs::canonicalize(base.join("ai"))? != root {
        return Ok(record.is_armed(root));
    }
    let original = record.clone();
    let databases = Databases::of(config);
    if record.is_armed(root) {
        // Its confirmation stopped after it became `ai`.
        record.armed = None;
        record.attempts = 0;
    }
    // Settle the armed release before a newer staged release can replace it.
    if let Some(armed) = record.armed.clone() {
        match install::candidate_build(base, &base.join(&armed)) {
            Some(_) if record.attempts < MAX_ATTEMPTS => {}
            Some(build) => {
                eprintln!(
                    "Build {build} failed {MAX_ATTEMPTS} attempts. Starting the known-good release."
                );
                record.failed.push(build);
                disarm(&databases, &mut record)?;
            }
            None => {
                eprintln!("Invalid armed release. Starting the installed version.");
                disarm(&databases, &mut record)?;
            }
        }
    }
    arm_staged(base, &databases, &mut record);
    if let Some(armed) = record.armed.clone() {
        let release = base.join(&armed);
        let copied = if record.attempts == 0 {
            databases
                .migrates(&release)
                .and_then(|engine| databases.copy(engine))
        } else {
            Ok(())
        };
        match copied {
            Ok(()) => {
                record.attempts += 1;
                write(base, &record)?;
                drop(lock);
                let err = Command::new(release.join("nostreka-ai"))
                    .arg("service-run")
                    .exec();
                return Err(err.into());
            }
            Err(err) => {
                wait(
                    &mut record,
                    format!("{armed} is not armed: could not copy its databases: {err}"),
                );
                disarm(&databases, &mut record)?;
            }
        }
    } else {
        databases.discard()?;
    }
    if record != original {
        write(base, &record)?;
    }
    install::prune(base, 1, None);
    Ok(false)
}

/// Give the known-good release back the databases it left, then disarm.
fn disarm(databases: &Databases, record: &mut UpdateRecord) -> AppResult<()> {
    databases.restore()?;
    record.armed = None;
    record.attempts = 0;
    Ok(())
}

/// Make the armed release running from `root` the known-good release once it
/// passed its confirmation window. The previous release becomes `ai-prev`, and
/// the database copies are deleted. Returns whether it did. Under the lock it
/// checks again that the release is armed, the service is not stopping and
/// `healthy` still holds, since waiting for the lock can take a while.
pub fn confirm(
    base: &Path,
    root: &Path,
    config: &ManagedConfig,
    healthy: &dyn Fn() -> bool,
) -> AppResult<bool> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    if !record.is_armed(root) || sys::is_stopping() || !healthy() {
        return Ok(false);
    }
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
    record.armed = None;
    record.attempts = 0;
    write(base, &record)?;
    Databases::of(config).discard()?;
    install::prune(base, 1, None);
    Ok(true)
}

/// Return a stopped service to its known-good release, for `nostreka-ai rollback`.
/// An armed release is disarmed and its database copies are restored. Otherwise
/// `ai` switches back to `ai-prev`. Either way the abandoned build is recorded as
/// failed. Returns what happened, including a warning about a newer schema.
pub fn roll_back(base: &Path, config: &ManagedConfig) -> AppResult<String> {
    let _lock = lock(base)?;
    let databases = Databases::of(config);
    databases.idle()?;
    let mut record = read(base)?;
    let report = if let Some(armed) = record.armed.clone() {
        let build = install::metadata(&base.join(&armed))?.map_or(0, |m| m.build);
        disarm(&databases, &mut record)?;
        record_failure(&mut record, build);
        format!("Disarmed build {build} and restored the databases it changed.")
    } else {
        let previous = fs::read_link(base.join("ai-prev"))
            .ok()
            .and_then(|target| target.file_name().map(OsStr::to_owned))
            .ok_or_else(|| {
                AppError::msg("Nothing to roll back: no armed release and no previous release.")
            })?;
        let current = install::metadata(&base.join("ai"))?
            .ok_or_else(|| AppError::msg("The installed release has no build number."))?;
        let target = base.join(&previous);
        install::validate(&target)?;
        let earlier = install::metadata(&target)?
            .ok_or_else(|| AppError::msg("The previous release has no build number."))?;
        point(base, "ai", &previous)?;
        fs::remove_file(base.join("ai-prev"))?;
        record_failure(&mut record, current.build);
        let mut report = format!(
            "Switched back from build {} to build {}.",
            current.build, earlier.build
        );
        if !matches!((current.migration_head, earlier.migration_head), (Some(a), Some(b)) if a <= b)
        {
            report.push_str(&format!(
                " Warning: build {} may have migrated the engine database, and its copy is gone \
                 after confirmation. Build {} now runs on that newer schema. Check the host \
                 before relying on it.",
                current.build, earlier.build
            ));
        }
        report
    };
    write(base, &record)?;
    Ok(report)
}

fn record_failure(record: &mut UpdateRecord, build: u64) {
    if !record.failed.contains(&build) {
        record.failed.push(build);
    }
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

    /// Catches a confirmed release that does not become `ai` with `ai-prev`, stays armed
    /// or keeps database copies, and a clean stop that still counts as an unclean attempt.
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
            ..UpdateRecord::default()
        };
        write(&base, &record).unwrap();
        let home = base.join("host");
        fs::create_dir_all(home.join("userdata")).unwrap();
        let copy = home.join("userdata/state.sqlite.update-copy");
        fs::write(&copy, "copy").unwrap();
        let config: ManagedConfig = serde_json::from_value(serde_json::json!({
            "home": home, "project": home, "role": "agent", "port": 0,
            "environmentId": "env", "operator": home,
        }))
        .unwrap();

        clean_stop(&base, &armed).unwrap();
        clean_stop(&base, &base.join("ai-aaaaaaaaaaaaaaaa")).unwrap();
        assert_eq!(read(&base).unwrap().attempts, 1);

        assert!(confirm(&base, &armed, &config, &|| true).unwrap());
        assert!(!copy.exists());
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
