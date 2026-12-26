// SPDX-License-Identifier: MPL-2.0
//! The update record of a registered service and the attempts of an armed release.
//!
//! The supervisor's update cycle (`check`) downloads a newer release and arms
//! it once the host has been up for 30 minutes and holds the account's update
//! slot, then stops so the service manager starts it again. `ai` keeps pointing
//! at the known-good release, so every start of the service runs known-good
//! code first. When a release is armed, the known-good supervisor counts an
//! attempt and hands over to the armed release's supervisor, which confirms
//! itself after ten healthy minutes. A clean stop gives its attempt back. After
//! three unclean attempts the known-good supervisor disarms the release, records
//! it as failed, restores the databases it copied before the first attempt and
//! starts. Connect learns every confirmation and failure through `reports`.

mod check;
mod databases;
mod slot;

pub use check::spawn as spawn_check;
pub use slot::connected_since;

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
    /// Why the staged release is not armed yet, such as a busy update slot or
    /// missing space for its database copy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<String>,
    /// When a Browser update goes ahead in spite of tabs in use, in seconds
    /// since the epoch. A newer release does not move it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest: Option<u64>,
    /// The build this host holds the account's update slot for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<u64>,
    /// Set by `nostreka-ai update`: arm without waiting for 30 minutes of uptime.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub now: bool,
    /// Confirmations and failures Connect has not acknowledged yet.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reports: Vec<Report>,
    /// A rollback requested from Fleet, done by the known-good release at its next start.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rollback: bool,
    /// What the last rollback requested from Fleet did, or why it failed.
    #[serde(
        default,
        rename = "rolledBack",
        skip_serializing_if = "Option::is_none"
    )]
    pub rolled_back: Option<String>,
}

/// How an armed release ended, for Connect.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    /// Confirmed, or given up for a reason that is not the release's fault.
    Release,
    /// The release failed here.
    Fail,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Report {
    pub op: Outcome,
    pub build: u64,
}

impl UpdateRecord {
    fn is_armed(&self, release: &Path) -> bool {
        self.armed.as_deref().map(OsStr::new) == release.file_name()
    }

    /// Queue the end of `build` for Connect. A failure is always reported, a
    /// release only when this host holds the slot for that build.
    fn settle(&mut self, build: u64, op: Outcome) {
        let held = self.slot == Some(build);
        if held {
            self.slot = None;
        }
        let report = Report { op, build };
        if (held || op == Outcome::Fail) && !self.reports.contains(&report) {
            self.reports.push(report);
        }
    }

    fn fail(&mut self, build: u64) {
        if !self.failed.contains(&build) {
            self.failed.push(build);
        }
        self.settle(build, Outcome::Fail);
    }
}

pub(crate) fn lock(base: &Path) -> AppResult<File> {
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

pub(crate) fn point(base: &Path, link: &str, target: &OsStr) -> AppResult<()> {
    let tmp = sys::create_temp_dir(base, ".tmp-update-")?;
    let staged = tmp.path().join(link);
    std::os::unix::fs::symlink(target, &staged)?;
    fs::rename(&staged, base.join(link))?;
    Ok(())
}

/// Record why the staged release waits, logging only a new reason.
fn wait(record: &mut UpdateRecord, reason: String) {
    if record.waiting.as_ref() != Some(&reason) {
        eprintln!("{reason}");
        record.waiting = Some(reason);
    }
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
    if record.rollback {
        record.rollback = false;
        let report = roll_back_locked(base, &databases, &mut record)
            .unwrap_or_else(|err| format!("Rollback failed: {err}"));
        eprintln!("{report}");
        record.rolled_back = Some(report);
        write(base, &record)?;
        if fs::canonicalize(base.join("ai"))? != root {
            // Switched back to `ai-prev`: start that release.
            drop(lock);
            let err = Command::new(base.join("ai/nostreka-ai"))
                .arg("service-run")
                .exec();
            return Err(err.into());
        }
    }
    if record.is_armed(root) {
        // Its confirmation stopped after it became `ai`: finish it.
        record.armed = None;
        record.attempts = 0;
        if let Some(build) = record.slot {
            eprintln!("Confirmed build {build}.");
            record.settle(build, Outcome::Release);
        }
    }
    if let Some(armed) = record.armed.clone() {
        match install::candidate_build(base, &base.join(&armed)) {
            Some(_) if record.attempts < MAX_ATTEMPTS => {}
            Some(build) => {
                eprintln!(
                    "Build {build} failed {MAX_ATTEMPTS} attempts. Starting the known-good release."
                );
                record.fail(build);
                disarm(&databases, &mut record)?;
            }
            None => {
                eprintln!("Invalid armed release. Starting the installed version.");
                if let Some(build) = record.slot {
                    record.settle(build, Outcome::Release);
                }
                disarm(&databases, &mut record)?;
            }
        }
    }
    if let Some(armed) = record.armed.clone() {
        let release = base.join(&armed);
        let copied = if record.attempts == 0 && config.role != "browser" {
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
                if let Some(build) = record.slot {
                    record.settle(build, Outcome::Release);
                }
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
        remove_link(&base.join("ai-next"))?;
    }
    record.armed = None;
    record.attempts = 0;
    if let Some(build) = install::metadata(root)?.map(|m| m.build) {
        eprintln!("Confirmed build {build}.");
        record.settle(build, Outcome::Release);
    }
    write(base, &record)?;
    Databases::of(config).discard()?;
    install::prune(base, 1, None);
    Ok(true)
}

fn remove_link(path: &Path) -> AppResult<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err.into()),
        _ => Ok(()),
    }
}

/// Whether `rollback` has something to return to, checked before it stops the service.
pub fn check_rollback(base: &Path) -> AppResult<()> {
    if read(base)?.armed.is_some() {
        return Ok(());
    }
    let previous = base.join("ai-prev");
    let usable = fs::symlink_metadata(&previous).is_ok_and(|meta| meta.file_type().is_symlink())
        && install::validate(&previous).is_ok()
        && install::metadata(&previous).is_ok_and(|meta| meta.is_some());
    if !usable {
        return Err(AppError::msg(
            "Nothing to roll back: no armed release and no previous release.",
        ));
    }
    Ok(())
}

/// Return a stopped service to its known-good release, for `nostreka-ai rollback`.
/// An armed release is disarmed and its database copies are restored. Otherwise
/// `ai` switches back to `ai-prev`. Either way the abandoned build is recorded as
/// failed. Returns what happened, including a warning about a newer schema.
pub fn roll_back(base: &Path, config: &ManagedConfig) -> AppResult<String> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    let report = roll_back_locked(base, &Databases::of(config), &mut record)?;
    write(base, &record)?;
    Ok(report)
}

/// `roll_back` for a caller that holds `install.lock` and writes `record`.
fn roll_back_locked(
    base: &Path,
    databases: &Databases,
    record: &mut UpdateRecord,
) -> AppResult<String> {
    databases.idle()?;
    let report = if let Some(armed) = record.armed.clone() {
        // Without readable metadata, the slot names the build it was taken for.
        let build = install::metadata(&base.join(&armed))
            .ok()
            .flatten()
            .map(|m| m.build)
            .or(record.slot);
        disarm(databases, record)?;
        if let Some(held) = record.slot.filter(|held| Some(*held) != build) {
            record.settle(held, Outcome::Release);
        }
        match build {
            Some(build) => {
                record.fail(build);
                format!("Disarmed build {build} and restored the databases it changed.")
            }
            None => "Disarmed the armed release and restored the databases it changed.".into(),
        }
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
        // Nothing staged for the abandoned release survives it. An older `ai-prev`
        // would arm a staged release without the update slot.
        remove_link(&base.join("ai-next"))?;
        if let Some(held) = record.slot {
            record.settle(held, Outcome::Release);
        }
        record.fail(current.build);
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
    Ok(report)
}

/// The operations of the Fleet management channel, run by `nostreka-ai
/// update-control OP` from the release `root` that serves the channel.
/// `status` reads the update state. `now` asks the service to install a newer
/// release at once, with the update slot. `rollback` asks the known-good
/// release to roll back at its next start, which follows within 15 seconds.
pub fn control(root: &Path, op: &str) -> AppResult<serde_json::Value> {
    use serde_json::json;
    let base = root
        .parent()
        .ok_or_else(|| AppError::internal("Missing installation directory"))?;
    let refuse = |reason: &str| json!({ "accepted": false, "reason": reason });
    if !base.join("hosting.json").exists() {
        return Ok(match op {
            "status" => json!({ "registered": false }),
            _ => refuse("This host has no service registered by setup."),
        });
    }
    let _lock = lock(base)?;
    let mut record = read(base)?;
    let build = |path: &Path| install::metadata(path).ok().flatten().map(|m| m.build);
    let link = |name: &str| {
        fs::symlink_metadata(base.join(name))
            .is_ok_and(|meta| meta.file_type().is_symlink())
            .then(|| build(&base.join(name)))
            .flatten()
    };
    let attempt = record.armed.is_some() || fs::canonicalize(base.join("ai"))? != root;
    match op {
        "status" => Ok(json!({
            "registered": true,
            "running": build(root),
            "installed": link("ai"),
            "previous": link("ai-prev"),
            "staged": link("ai-next"),
            "armed": record.armed.as_ref().and_then(|name| build(&base.join(name))),
            "attempts": record.attempts,
            "slot": record.slot,
            "now": record.now,
            "rollback": record.rollback,
            "waiting": record.waiting,
            "latest": record.latest,
            "failed": record.failed,
            "reports": record.reports,
            "rolledBack": record.rolled_back,
        })),
        "now" if record.rollback => Ok(refuse("A rollback is pending.")),
        "now" if attempt => Ok(refuse(
            "An update attempt is in progress. Wait for its confirmation or roll it back.",
        )),
        "now" => {
            if !record.now {
                record.now = true;
                write(base, &record)?;
            }
            Ok(json!({ "accepted": true }))
        }
        "rollback" if !record.rollback && check_rollback(base).is_err() => Ok(refuse(
            "Nothing to roll back: no armed release and no previous release.",
        )),
        "rollback" => {
            if !record.rollback {
                record.rollback = true;
                record.rolled_back = None;
                write(base, &record)?;
            }
            Ok(json!({ "accepted": true }))
        }
        _ => Err(AppError::msg("Unknown update operation.")),
    }
}

/// For `nostreka-ai update`: arm the staged release without waiting for 30
/// minutes of uptime. Returns whether a release is staged for that.
pub fn request_now(base: &Path) -> AppResult<bool> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    let staged = fs::read_link(base.join("ai-next"))
        .ok()
        .and_then(|target| install::candidate_build(base, &base.join(target.file_name()?)))
        .is_some_and(|build| !record.failed.contains(&build));
    if staged && !record.now && record.armed.is_none() {
        record.now = true;
        write(base, &record)?;
    }
    Ok(staged)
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

    /// Catches a confirmation interrupted after `ai` switched that keeps the account's
    /// update slot forever: the next start must finish it and queue the slot's release.
    #[test]
    fn start_finishes_an_interrupted_confirmation() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-recover-").unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        let release = base.join("ai-cccccccccccccccc");
        fs::create_dir(&release).unwrap();
        std::os::unix::fs::symlink("ai-cccccccccccccccc", base.join("ai")).unwrap();
        let home = base.join("host");
        fs::create_dir_all(home.join("userdata")).unwrap();
        let config: ManagedConfig = serde_json::from_value(serde_json::json!({
            "home": home, "project": home, "role": "agent", "port": 0,
            "environmentId": "env", "operator": home,
        }))
        .unwrap();
        let record = UpdateRecord {
            armed: Some("ai-cccccccccccccccc".to_string()),
            attempts: 1,
            slot: Some(7),
            ..UpdateRecord::default()
        };
        write(&base, &record).unwrap();
        assert!(!start(&base, &release, &config).unwrap());
        let record = read(&base).unwrap();
        assert!(record.armed.is_none() && record.slot.is_none());
        assert_eq!(
            record.reports,
            [Report {
                op: Outcome::Release,
                build: 7
            }]
        );
    }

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
