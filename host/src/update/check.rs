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
use super::{Report, lock, read, wait, write};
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
            let pairing = slot::pairing(&config);
            runtime.block_on(report(&base, &pairing, &record.reports));
            let mut checked = Ok(());
            if now >= feed || (asked && !attempt) {
                feed = now + FEED_EVERY;
                checked = check_feed(&runtime, &base, &root, &pairing, attempt);
            }
            if arming {
                retry = now + SLOT_RETRY;
                let result = match checked {
                    Err(err) if asked => {
                        stop_now(&base, format!("Update now failed: {err}")).map(|()| false)
                    }
                    _ => runtime.block_on(arm(&base, &root, &config, &pairing)),
                };
                match result {
                    Ok(true) => {
                        // The graceful stop path; systemd or launchd starts the service again.
                        unsafe { libc::kill(libc::getpid(), libc::SIGTERM) };
                        return;
                    }
                    Ok(false) => {}
                    Err(err) => eprintln!("Update check failed: {err}"),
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

/// Arm the staged release when this host may restart into it. A paired host
/// needs the update slot. A host that cannot reach Connect, or whose Connect has
/// no slot, does not arm on its own. Returns whether it armed.
async fn arm(
    base: &Path,
    root: &Path,
    config: &ManagedConfig,
    pairing: &Pairing,
) -> AppResult<bool> {
    let record = read(base)?;
    if record.armed.is_some() {
        return Ok(false);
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
        return Ok(false);
    };
    if let Err(err) = Databases::of(config).check_room(&base.join(&name)) {
        note(base, format!("Build {build} waits: {err}"))?;
        return Ok(false);
    }
    let slot = match pairing {
        Pairing::Unpaired => None,
        Pairing::Broken => {
            note(
                base,
                format!("Build {build} waits: the Connect pairing cannot be read."),
            )?;
            return Ok(false);
        }
        Pairing::Paired(client) => {
            let running = install::metadata(root)?.map(|m| m.build);
            let waits = match slot::updates(client, running).await {
                Err(err) => format!("Build {build} waits: Connect is unreachable ({err})."),
                Ok(None) => {
                    format!("Build {build} waits: Connect offers no update slot to this host.")
                }
                Ok(Some(state)) if state.failed.contains(&build) => {
                    format!("Build {build} failed on another host. Waiting for a newer release.")
                }
                Ok(Some(_)) => match client.update_slot("take", build).await {
                    Ok(()) => String::new(),
                    Err(err) if err.status == Some(409) => {
                        format!(
                            "Build {build} waits for the update slot, which another host holds."
                        )
                    }
                    Err(err) => format!("Build {build} waits: Connect is unreachable ({err})."),
                },
            };
            if !waits.is_empty() {
                note(base, waits)?;
                return Ok(false);
            }
            Some(build)
        }
    };
    let _lock = lock(base)?;
    let mut record = read(base)?;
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
    Ok(true)
}
