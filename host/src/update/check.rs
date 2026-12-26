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
use crate::browser;
use crate::error::AppResult;
use crate::install::{self, InstallOutcome, InstallSource};
use crate::session::ManagedConfig;
use crate::sys;

const TICK: Duration = Duration::from_secs(15);
const FEED_EVERY: Duration = Duration::from_secs(60 * 60);
const SLOT_RETRY: Duration = Duration::from_secs(5 * 60);
const UPTIME: Duration = Duration::from_secs(30 * 60);
/// How long after its hour a Browser update may still end tabs in use. Later it
/// waits for the next night, so an old deadline never strikes during the day.
const NIGHT: f64 = 3.0 * 60.0 * 60.0;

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
            let browser = config.role == "browser";
            let restart = if browser && !attempt {
                browser::take_restart(&base).unwrap_or_default()
            } else {
                None
            };
            let arming = !attempt
                && ((browser && record.slot.is_some())
                    || restart.is_some()
                    || asked
                    || (now >= retry && (record.now || now >= started + UPTIME)));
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
            if !sys::is_stopping() && restart.is_none() && (now >= feed || (asked && !attempt)) {
                feed = now + FEED_EVERY;
                checked = check_feed(&runtime, &base, &root, pairing(), attempt);
                if browser
                    && !attempt
                    && let Err(e) = browser::check_feed(&base, &root)
                {
                    eprintln!("Browser runtime check failed: {e}");
                    checked = Err(e.to_string());
                }
            }
            if arming && !sys::is_stopping() {
                let result = match checked {
                    Err(err) if asked && !browser => {
                        stop_now(&base, format!("Update now failed: {err}"))
                    }
                    _ if browser => runtime.block_on(arm_browser(
                        &base,
                        &root,
                        &config,
                        pairing,
                        restart.as_deref(),
                        checked.err(),
                    )),
                    _ => runtime.block_on(arm(&base, &root, &config, pairing, None)),
                };
                match result {
                    Ok(Armed::Yes) => {
                        // The graceful stop path; systemd or launchd starts the service again.
                        unsafe { libc::kill(libc::getpid(), libc::SIGTERM) };
                        return;
                    }
                    Ok(Armed::Checked) => {
                        // The CLI can request another check before our next
                        // tick. Don't wait to observe now=false on disk.
                        requested = false;
                        retry = now + SLOT_RETRY;
                    }
                    Ok(Armed::Later) => retry = now + SLOT_RETRY,
                    // A fresh request can bypass an earlier backoff, then
                    // wait for the last tab. Recheck it on the next tick.
                    Ok(Armed::Soon) => retry = now,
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
fn stop_now(base: &Path, reason: String) -> AppResult<Armed> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    record.now = false;
    wait(&mut record, reason);
    write(base, &record)?;
    Ok(Armed::Checked)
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

/// Record when a Browser update goes ahead in spite of tabs in use.
fn hold_until(base: &Path, latest: Option<u64>) -> AppResult<()> {
    let _lock = lock(base)?;
    let mut record = read(base)?;
    if record.latest != latest {
        record.latest = latest;
        write(base, &record)?;
    }
    Ok(())
}

enum Armed {
    /// Armed: restart into it.
    Yes,
    /// The explicit update request finished without a restart.
    Checked,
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

/// Browser stages independently while busy. Only one component is tried on a
/// restart, so an AI trial never changes the engine beneath the profile.
async fn arm_browser<'p>(
    base: &Path,
    root: &Path,
    config: &ManagedConfig,
    pairing: impl Fn() -> &'p Pairing,
    restart: Option<&str>,
    feed_error: Option<String>,
) -> AppResult<Armed> {
    let record = read(base)?;
    if record.armed.is_some() || !record.reports.is_empty() || sys::is_stopping() {
        return Ok(Armed::Soon);
    }
    if record.slot.is_some() {
        abandon(base)?;
        return Ok(Armed::Soon);
    }
    let component = browser::pending(base, root)?;
    let mut ai = std::fs::canonicalize(base.join("ai-next"))
        .ok()
        .filter(|next| {
            next.parent() == Some(base)
                && install::candidate_build(base, next).is_some_and(|b| !record.failed.contains(&b))
        });
    if component.is_none() && restart.is_none() && ai.is_none() {
        hold_until(base, None)?;
        if record.now {
            return stop_now(
                base,
                feed_error.unwrap_or_else(|| "No newer compatible release is available.".into()),
            );
        }
        return Ok(Armed::Later);
    }
    if component.is_none()
        && let Some(next) = &ai
        && !browser::compatible(next, &base.join("runtime"))
    {
        // Keep the candidate staged. Finish this check so Fleet can request
        // a fresh feed as soon as the matching runtime is published.
        if restart.is_none() {
            let reason = "incompatible-runtime".into();
            if record.now {
                return stop_now(base, reason);
            }
            note(base, reason)?;
            return Ok(Armed::Later);
        }
        // An explicit restart still works with the current pair. The worker
        // rechecks the exact set of tabs before we commit it below.
        ai = None;
    }
    // An explicit restart ends the tabs the owner saw. An update waits until
    // nobody uses them, at most until the next night, and they come back.
    let late = record.latest.map(|at| sys::now_epoch_secs() - at as f64);
    let overdue = late.is_some_and(|late| (0.0..NIGHT).contains(&late));
    let tabs = match restart {
        Some(set) => browser::Tabs::Set(set),
        None if overdue => browser::Tabs::Any,
        None => browser::Tabs::Unused,
    };
    let home = Path::new(&config.home);
    let hold = match browser::Reservation::acquire(home, tabs) {
        Ok(hold) => hold,
        Err(e) => {
            // The owner can travel, so ask again until the night has come.
            if restart.is_none()
                && !overdue
                && let Some(night) = browser::nightfall(home)
            {
                hold_until(base, Some(night))?;
            }
            note(
                base,
                if e.to_string() == "live-tabs" {
                    "live-tabs"
                } else {
                    "worker-unavailable"
                }
                .into(),
            )?;
            return Ok(Armed::Soon);
        }
    };
    if component.is_some() || ai.is_none() {
        let _lock = lock(base)?;
        let mut current = read(base)?;
        if current.armed.is_some() || sys::is_stopping() {
            return Ok(Armed::Soon);
        }
        if !hold.valid() {
            wait(&mut current, "live-tabs".into());
            write(base, &current)?;
            return Ok(Armed::Soon);
        }
        current.now &= ai.is_some();
        current.waiting = None;
        current.latest = None;
        write(base, &current)?;
        if let Some(build) = component {
            browser::arm(base, root, build)?;
        }
        hold.commit();
        return Ok(Armed::Yes);
    }
    let result = tokio::time::timeout(
        Duration::from_secs(6),
        arm(
            base,
            root,
            config,
            pairing,
            Some((&hold, ai.as_deref().unwrap())),
        ),
    )
    .await;
    if matches!(result, Ok(Ok(Armed::Yes))) {
        hold.commit();
        return Ok(Armed::Yes);
    }
    drop(hold);
    abandon(base)?;
    result.unwrap_or_else(|_| note(base, "connect-timeout".into()).map(|_| Armed::Later))
}

/// Arm the staged release when this host may restart into it. A paired host
/// needs the update slot. A host that cannot reach Connect, or whose Connect has
/// no slot, does not arm on its own.
async fn arm<'p>(
    base: &Path,
    root: &Path,
    config: &ManagedConfig,
    pairing: impl Fn() -> &'p Pairing,
    browser: Option<(&browser::Reservation<'_>, &Path)>,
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
        abandon(base)?;
        if record.now {
            return stop_now(base, "Update now: no newer release is available.".into());
        }
        return Ok(Armed::Later);
    };
    if let Some((_, release)) = browser
        && release != base.join(&name)
    {
        return Ok(Armed::Soon);
    }
    if browser.is_none()
        && let Err(err) = Databases::of(config).check_room(&base.join(&name))
    {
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
    let changed = browser.is_some_and(|(hold, _)| !hold.valid());
    if sys::is_stopping() || changed {
        // Stopping for another reason, as for `rollback`: give the slot back.
        if let Some(build) = slot {
            record.settle(build, Outcome::Release);
        }
        if changed {
            wait(&mut record, "live-tabs".into());
        }
        if changed || slot.is_some() {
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
    record.latest = None;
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

/// Browser must allow retry after a compatibility gap, avoid claiming a slot
/// while busy and reopen admission if the slot is unavailable.
#[tokio::test]
async fn browser_reserves_before_connect() {
    use serde_json::{Value, json};
    use std::fs;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::os::unix::net::UnixListener;
    let temp = sys::create_temp_dir(&std::env::temp_dir(), "b-").unwrap();
    let base = temp.path().canonicalize().unwrap();
    let home = base.join("host");
    let config: ManagedConfig = serde_json::from_value(json!({
        "role":"browser","home":home,"operator":home,"port":0,"project":home,"environmentId":"test",
    }))
    .unwrap();
    for dir in [
        "host/state",
        "ai",
        "new/browser",
        "runtime/worker/bin",
        "runtime/firefox",
    ] {
        fs::create_dir_all(base.join(dir)).unwrap();
    }
    for file in install::REQUIRED_FILES.iter().copied().chain([
        "browser/main.mjs",
        "browser/runtime.mjs",
        "inputs.sha256",
    ]) {
        let path = base.join("new").join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "fixture").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(
        base.join("new/node"),
        "#!/bin/sh\necho '{\"build\":1,\"firefox\":{\"version\":\"162.0\"}}'\n",
    )
    .unwrap();
    fs::write(
        base.join("ai/release.json"),
        r#"{"key":"fixture","build":8}"#,
    )
    .unwrap();
    fs::write(
        base.join("new/release.json"),
        r#"{"key":"fixture","build":9}"#,
    )
    .unwrap();
    let next = format!("ai-{}", &install::digest(&base.join("new")).unwrap()[..16]);
    fs::rename(base.join("new"), base.join(&next)).unwrap();
    symlink(next, base.join("ai-next")).unwrap();
    // A publisher may release AI before the runtime that supports it.
    let root = base.join("ai");
    let mut requested = read(&base).unwrap();
    requested.now = true;
    write(&base, &requested).unwrap();
    let gap = arm_browser(
        &base,
        &root,
        &config,
        || panic!("contacted Connect for an incompatible pair"),
        None,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(gap, Armed::Checked));
    let blocked = read(&base).unwrap();
    assert!(!blocked.now && blocked.slot.is_none() && blocked.armed.is_none());
    assert_eq!(blocked.waiting.as_deref(), Some("incompatible-runtime"));
    for file in ["runtime/worker/bin/python3", "runtime/firefox/firefox"] {
        symlink("/bin/sh", base.join(file)).unwrap();
    }
    let path = home.join("state/gecko.sock");
    let socket = UnixListener::bind(&path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    let listener = std::thread::spawn(move || {
        let actions = [
            "status", "status", "status", "drain", "release", // an open, then no slot
            "status", "status", "status", "drain", "release", // tabs in use, then the night
        ];
        for (i, expected) in actions.iter().enumerate() {
            assert!(
                sys::poll_fds(&[std::os::fd::AsRawFd::as_raw_fd(&socket)], Some(4000)).unwrap()[0]
            );
            let (mut client, _) = socket.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&client).read_line(&mut line).unwrap();
            let asked: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(asked["action"], *expected);
            assert_eq!(asked["force"] == true, i == 8);
            let meta = json!({"liveTabs":u8::from(i>4),"pendingOpens":u8::from(i==0),"tabSet":"set",
                "draining":i==3||i==8,"unused":false,"night":if i > 4 { json!(4_000_000_000u64) } else { json!(null) }})
            .to_string();
            let len = meta.len() as u32;
            client.write_all(&(len + 4).to_be_bytes()).unwrap();
            client.write_all(&len.to_be_bytes()).unwrap();
            client.write_all(meta.as_bytes()).unwrap();
        }
    });
    let busy = arm_browser(
        &base,
        &root,
        &config,
        || panic!("contacted Connect while opening"),
        None,
        None,
    )
    .await
    .unwrap();
    assert!(matches!(busy, Armed::Soon));
    assert_eq!(read(&base).unwrap().waiting.as_deref(), Some("live-tabs"));
    let pairing = Pairing::Broken;
    let refused = arm_browser(&base, &root, &config, || &pairing, None, None)
        .await
        .unwrap();
    assert!(matches!(refused, Armed::Later));
    assert!(read(&base).unwrap().latest.is_none());
    // Tabs in use hold it until the night and no longer.
    let used = arm_browser(&base, &root, &config, || &pairing, None, None)
        .await
        .unwrap();
    assert!(matches!(used, Armed::Soon));
    let mut held = read(&base).unwrap();
    assert_eq!(held.latest, Some(4_000_000_000));
    held.latest = Some(sys::now_epoch_secs() as u64 - 1);
    write(&base, &held).unwrap();
    let night = arm_browser(&base, &root, &config, || &pairing, None, None)
        .await
        .unwrap();
    assert!(matches!(night, Armed::Later));
    listener.join().unwrap();
    assert!(read(&base).unwrap().slot.is_none());
}
