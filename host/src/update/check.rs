// SPDX-License-Identifier: MPL-2.0
//! The supervisor's update cycle. It runs beside the service, so a stop never
//! waits for it. It reports confirmations and failures to Connect, checks the
//! signed feed every hour, and arms a downloaded release once the host has been
//! up for 30 minutes (at once after `nostreka-ai update`) and holds the
//! account's update slot. Then it stops the service gracefully, and the service
//! manager starts it again into the armed release.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::databases::Databases;
use super::slot::{self, Pairing};
use super::{Outcome, Report, lock, read, wait, write};
use crate::error::AppResult;
use crate::install::{self, InstallOutcome, InstallSource};
use crate::session::ManagedConfig;
use crate::sys;

const TICK: Duration = Duration::from_secs(15);
const FEED_EVERY: Duration = Duration::from_secs(60 * 60);
const SLOT_RETRY: Duration = Duration::from_secs(5 * 60);
const UPTIME: Duration = Duration::from_secs(30 * 60);

/// Start the cycle for the supervisor running `root`. Only the installed release
/// with nothing armed downloads and arms. An attempt only reports until it is
/// confirmed and becomes the installed release.
pub fn spawn(base: PathBuf, root: PathBuf, config: ManagedConfig) {
    std::thread::spawn(move || {
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            return;
        };
        // Stopping on its own needs the graceful stop handler of `service-run`.
        while !sys::stop_handler_installed() {
            std::thread::sleep(Duration::from_millis(100));
        }
        let started = Instant::now();
        let mut feed = started + Duration::from_secs(60);
        let mut retry = started;
        let mut requested = false;
        while !sys::is_stopping() {
            let record = read(&base).unwrap_or_default();
            if record.rollback {
                // The known-good release rolls back at its next start.
                eprintln!("Rolling back as requested from Fleet. Restarting.");
                unsafe { libc::kill(libc::getpid(), libc::SIGTERM) };
                return;
            }
            let installed = std::fs::canonicalize(base.join("ai")).is_ok_and(|ai| ai == root);
            let attempt = !installed || record.armed.is_some();
            let now = Instant::now();
            // Update now skips the uptime wait and the retry interval once and checks the feed at once.
            let asked = record.now && !requested;
            requested = record.now;
            let arming =
                !attempt && (asked || (now >= retry && (record.now || now >= started + UPTIME)));
            if record.reports.is_empty() && now < feed && !arming {
                pause();
                continue;
            }
            // Restore the Connect client only when a step needs it.
            let cell = std::cell::OnceCell::new();
            let pairing = || cell.get_or_init(|| slot::pairing(&config));
            if !record.reports.is_empty() {
                runtime.block_on(report(&base, pairing(), &record.reports));
            }
            let mut checked = Ok(());
            if !sys::is_stopping() && (now >= feed || (asked && !attempt)) {
                feed = now + FEED_EVERY;
                checked = check_feed(&runtime, &base, &root, pairing(), attempt);
            }
            if arming && !sys::is_stopping() {
                let result = match checked {
                    Err(err) if asked => {
                        stop_now(&base, format!("Update now failed: {err}")).map(|()| Armed::Later)
                    }
                    _ => runtime.block_on(arm(&base, &root, &config, pairing)),
                };
                match result {
                    Ok(Armed::Yes) => {
                        // The graceful stop path; systemd or launchd starts the service again.
                        unsafe { libc::kill(libc::getpid(), libc::SIGTERM) };
                        return;
                    }
                    Ok(Armed::Later) => retry = now + SLOT_RETRY,
                    Ok(Armed::Soon) => {}
                    Err(err) => {
                        eprintln!("Update check failed: {err}");
                        retry = now + SLOT_RETRY;
                    }
                }
            }
            pause();
        }
    });
}

fn pause() {
    let until = Instant::now() + TICK;
    while !sys::is_stopping() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// Deliver queued reports and drop the acknowledged ones. A host that is no
/// longer paired has nobody to tell.
async fn report(base: &Path, pairing: &Pairing, reports: &[Report]) {
    let mut done = Vec::new();
    for report in reports {
        let delivered = match pairing {
            Pairing::Unpaired => true,
            Pairing::Broken => false,
            Pairing::Paired(client) => slot::deliver(client, report).await,
        };
        if delivered {
            if matches!(pairing, Pairing::Paired(_)) {
                eprintln!(
                    "Reported to Connect: {:?} build {}.",
                    report.op, report.build
                );
            }
            done.push(report.clone());
        }
    }
    if done.is_empty() {
        return;
    }
    let result = (|| -> AppResult<()> {
        let _lock = lock(base)?;
        let mut record = read(base)?;
        record.reports.retain(|report| !done.contains(report));
        write(base, &record)
    })();
    if let Err(err) = result {
        eprintln!("Could not record the Connect reports: {err}");
    }
}

/// Report the running build and download a newer release that failed neither
/// here nor, for a paired host, on another host of the account.
fn check_feed(
    runtime: &tokio::runtime::Runtime,
    base: &Path,
    root: &Path,
    pairing: &Pairing,
    attempt: bool,
) -> Result<(), String> {
    let mut skip = read(base).map(|record| record.failed).unwrap_or_default();
    if let Pairing::Paired(client) = pairing {
        let running = install::metadata(root).ok().flatten().map(|m| m.build);
        if let Ok(Some(updates)) = runtime.block_on(slot::updates(client, running)) {
            skip.extend(updates.failed);
        }
    }
    if attempt {
        return Ok(());
    }
    match install::install(
        base,
        InstallSource::Update {
            tag: None,
            skip: &skip,
        },
        root,
    ) {
        Ok(InstallOutcome::Staged(next)) => {
            let build = install::metadata(&next)
                .ok()
                .flatten()
                .map_or(0, |m| m.build);
            eprintln!("Downloaded and verified build {build}.");
            Ok(())
        }
        Ok(_) => Ok(()),
        Err(err) => {
            eprintln!("Update check failed: {err}");
            Err(err.to_string())
        }
    }
}

/// End a request to update now that cannot be met, saying why.
fn stop_now(base: &Path, reason: String) -> AppResult<()> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    record.now = false;
    wait(&mut record, reason);
    write(base, &record)
}

/// Note why the staged release waits, in the record and once in the log.
fn note(base: &Path, reason: String) -> AppResult<()> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    let before = record.waiting.clone();
    wait(&mut record, reason);
    if record.waiting != before {
        write(base, &record)?;
    }
    Ok(())
}

enum Armed {
    /// Armed: restart into it.
    Yes,
    /// Waits for the slot, Connect or space: try again after `SLOT_RETRY`.
    Later,
    /// Waits for queued reports to reach Connect: try again at the next tick.
    Soon,
}

/// Record the slot before taking it, so a lost reply or a stop never leaves
/// Connect holding a slot this host does not know about. A slot still recorded
/// for another build is queued for release first. Returns whether `build` may
/// be taken now.
fn claim(base: &Path, build: u64) -> AppResult<bool> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    if sys::is_stopping() || record.armed.is_some() || !record.reports.is_empty() {
        return Ok(false);
    }
    match record.slot {
        Some(held) if held == build => return Ok(true),
        Some(held) => record.settle(held, Outcome::Release),
        None => record.slot = Some(build),
    }
    write(base, &record)?;
    Ok(record.slot == Some(build))
}

/// Queue the release of a slot recorded for a release that is not armed and
/// will not be: superseded, abandoned or refused by Connect.
fn abandon(base: &Path) -> AppResult<()> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    if record.armed.is_none()
        && let Some(held) = record.slot
    {
        record.settle(held, Outcome::Release);
        write(base, &record)?;
    }
    Ok(())
}

/// Forget a claim Connect refused: the slot is definitely not this host's.
fn unclaim(base: &Path, build: u64) -> AppResult<()> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    if record.armed.is_none() && record.slot == Some(build) {
        record.slot = None;
        write(base, &record)?;
    }
    Ok(())
}

/// Arm the staged release when this host may restart into it. A paired host
/// needs the update slot. A host that cannot reach Connect, or whose Connect has
/// no slot, does not arm on its own.
async fn arm<'p>(
    base: &Path,
    root: &Path,
    config: &ManagedConfig,
    pairing: impl Fn() -> &'p Pairing,
) -> AppResult<Armed> {
    let record = read(base)?;
    if record.armed.is_some() {
        return Ok(Armed::Later);
    }
    // A queued report may concern the build about to be armed: deliver it first.
    if !record.reports.is_empty() {
        return Ok(Armed::Soon);
    }
    let Some((name, build)) = std::fs::read_link(base.join("ai-next"))
        .ok()
        .and_then(|target| target.file_name()?.to_str().map(String::from))
        .and_then(|name| {
            Some((
                name.clone(),
                install::candidate_build(base, &base.join(&name))?,
            ))
        })
        .filter(|(_, build)| !record.failed.contains(build))
    else {
        if record.now {
            stop_now(base, "Update now: no newer release is available.".into())?;
        }
        abandon(base)?;
        return Ok(Armed::Later);
    };
    if let Err(err) = Databases::of(config).check_room(&base.join(&name)) {
        note(base, format!("Build {build} waits: {err}"))?;
        abandon(base)?;
        return Ok(Armed::Later);
    }
    let slot = match pairing() {
        Pairing::Unpaired => None,
        Pairing::Broken => {
            note(
                base,
                format!("Build {build} waits: the Connect pairing cannot be read."),
            )?;
            return Ok(Armed::Later);
        }
        Pairing::Paired(client) => {
            let running = install::metadata(root)?.map(|m| m.build);
            let waits = match slot::updates(client, running).await {
                Err(err) => format!("Build {build} waits: Connect is unreachable ({err})."),
                Ok(None) => {
                    format!("Build {build} waits: Connect offers no update slot to this host.")
                }
                Ok(Some(state)) if state.failed.contains(&build) => {
                    abandon(base)?;
                    format!("Build {build} failed on another host. Waiting for a newer release.")
                }
                Ok(Some(_)) if !claim(base, build)? => return Ok(Armed::Soon),
                Ok(Some(_)) if sys::is_stopping() => return Ok(Armed::Later),
                Ok(Some(_)) => match client.update_slot("take", build).await {
                    Ok(()) => String::new(),
                    Err(err) if err.status == Some(409) => {
                        unclaim(base, build)?;
                        format!(
                            "Build {build} waits for the update slot, which another host holds."
                        )
                    }
                    Err(err) => format!("Build {build} waits: Connect is unreachable ({err})."),
                },
            };
            if !waits.is_empty() {
                note(base, waits)?;
                return Ok(Armed::Later);
            }
            Some(build)
        }
    };
    let _lock = lock(base)?;
    let mut record = read(base)?;
    if sys::is_stopping() {
        // Stopping for another reason, as for `rollback`: give the slot back.
        if let Some(build) = slot {
            record.settle(build, Outcome::Release);
            write(base, &record)?;
        }
        return Ok(Armed::Later);
    }
    if record.armed.is_some() || !record.reports.is_empty() {
        return Ok(Armed::Soon);
    }
    record.armed = Some(name);
    record.attempts = 0;
    record.slot = slot;
    record.now = false;
    record.waiting = None;
    write(base, &record)?;
    eprintln!(
        "Armed build {build}{}. Restarting into it.",
        if slot.is_some() {
            " with the update slot"
        } else {
            ""
        }
    );
    Ok(Armed::Yes)
}
