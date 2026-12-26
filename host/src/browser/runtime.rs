// SPDX-License-Identifier: MPL-2.0
//! Browser builds never enter the AI slot or its failure list. Only a stopped
//! worker can start a migration. Its original profile stays outside the sandbox.
use super::*;
use serde::{Deserialize, Serialize};
use std::io;
use std::process::Stdio;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Runtime {
    pub build: u64,
    firefox: Firefox,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Firefox {
    version: String,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Journal {
    active: Option<Runtime>,
    trial: Option<u64>,
    failed: Vec<u64>,
    pending_since: Option<u64>,
    armed: Option<u64>,
}

fn read(home: &Path) -> AppResult<Journal> {
    match fs::read(home.join("runtime.json")) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Journal::default()),
        Err(e) => Err(e.into()),
    }
}

fn save(home: &Path, journal: &Journal) -> AppResult<()> {
    sys::write_state_atomic(&home.join("runtime.json"), &serde_json::to_value(journal)?)
}

pub(super) fn validate_release(root: &Path) -> AppResult<()> {
    require(
        root.join("browser/main.mjs").is_file()
            && root.join("browser/runtime.mjs").is_file()
            && install::metadata(root)?.is_some(),
        "Use a signed AI release with Browser support.",
    )
}

fn command(root: &Path, op: &str, path: &Path) -> AppResult<Command> {
    validate_release(root)?;
    let release = install::metadata(root)?.ok_or_else(|| AppError::msg("Missing AI build."))?;
    let mut cmd = Command::new(root.join("node"));
    cmd.arg(root.join("browser/runtime.mjs"))
        .arg(op)
        .arg(path)
        .arg(release.build.to_string())
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .stdin(Stdio::null());
    Ok(cmd)
}

pub(super) fn verify(root: &Path, path: &Path) -> AppResult<Runtime> {
    let output = command(root, "verify", path)?
        .stderr(Stdio::inherit())
        .output()?;
    require(
        output.status.success()
            && sys::is_executable(&path.join("worker/bin/python3"))
            && sys::is_executable(&path.join("firefox/firefox")),
        "Incomplete or incompatible Browser runtime.",
    )?;
    Ok(serde_json::from_slice(&output.stdout)?)
}

pub(crate) fn compatible(root: &Path, path: &Path) -> bool {
    verify(root, path).is_ok()
}

// Retire only a directory that was just displaced from an installer-owned
// link. Never traverse the volume looking for other files to delete.
fn point(base: &Path, link: &str, target: &std::ffi::OsStr) -> AppResult<()> {
    let replaced = fs::read_link(base.join(link)).ok();
    update::point(base, link, target)?;
    if let Some(old) = replaced
        && old
            .to_str()
            .and_then(|s| s.strip_prefix("runtime-"))
            .and_then(|s| s.parse::<u64>().ok())
            .is_some()
        && ["runtime", "runtime-next", "runtime-prev"]
            .iter()
            .all(|name| fs::read_link(base.join(name)).ok().as_ref() != Some(&old))
    {
        let path = base.join(old);
        if !path.is_symlink() && path.join("browser.json").is_file() {
            let _ = fs::remove_dir_all(path);
        }
    }
    Ok(())
}

pub(super) fn sandbox_probe() -> AppResult<()> {
    require(
        Command::new("/usr/bin/bwrap")
            .args([
                "--unshare-net",
                "--unshare-user",
                "--unshare-pid",
                "--unshare-ipc",
                "--unshare-uts",
                "--ro-bind",
                "/usr",
                "/usr",
                "--ro-bind",
                "/lib",
                "/lib",
                "--ro-bind",
                "/lib64",
                "/lib64",
                "--",
                "/usr/bin/true",
            ])
            .status()
            .is_ok_and(|s| s.success()),
        "Browser requires bubblewrap and unprivileged user namespaces.",
    )
}

pub(super) fn worker(root: &Path, path: &Path, state: &Path) -> AppResult<Command> {
    let mut worker = command(root, "worker", path)?;
    worker.arg(state);
    Ok(worker)
}

fn qualified(root: &Path, path: &Path, parent: &Path) -> AppResult<()> {
    require(
        command(root, "qualify", path)?
            .arg(parent)
            .status()?
            .success(),
        "Browser failed its offline check.",
    )
}

fn version(runtime: &Runtime) -> Vec<u32> {
    runtime
        .firefox
        .version
        .trim_end_matches("esr")
        .split('.')
        .map(|s| s.parse().unwrap_or_default())
        .collect()
}

fn newer(current: Option<&Runtime>, next: &Runtime) -> bool {
    current.is_none_or(|old| next.build > old.build && version(next) >= version(old))
}

pub(crate) fn check_feed(base: &Path, root: &Path) -> AppResult<()> {
    let home = base.join("host");
    let journal = read(&home)?;
    let mut held = if journal.active.is_some() {
        journal.failed.iter().copied().max().unwrap_or(0)
    } else {
        0
    };
    for link in ["runtime", "runtime-next"] {
        let path = base.join(link);
        if path.exists() {
            held = held.max(verify(root, &path)?.build);
        }
    }
    let tmp = sys::create_temp_dir(base, ".tmp-browser-")?;
    let path = tmp.path().join("runtime");
    let output = command(root, "stage", &path)?
        .arg(held.to_string())
        .stderr(Stdio::inherit())
        .output()?;
    require(
        output.status.success(),
        "Could not download the signed Browser release.",
    )?;
    let build: u64 = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .map_err(|_| AppError::msg("Invalid Browser build."))?;
    if build == 0 {
        return Ok(());
    }
    let next = verify(root, &path)?;
    require(
        build == next.build && build > held && newer(journal.active.as_ref(), &next),
        "Refusing an older Firefox or Browser build.",
    )?;
    if let Err(e) = qualified(root, &path, tmp.path()) {
        let _lock = update::lock(base)?;
        let mut journal = read(&home)?;
        if !journal.failed.contains(&build) {
            journal.failed.push(build);
        }
        save(&home, &journal)?;
        return Err(e);
    }
    let _lock = update::lock(base)?;
    let mut journal = read(&home)?;
    require(
        fs::canonicalize(base.join("ai"))? == root
            && journal.armed.is_none()
            && journal.trial.is_none()
            && newer(journal.active.as_ref(), &next),
        "Browser installation changed during staging.",
    )?;
    let first = !base.join("runtime").exists();
    if base.join("runtime-next").exists()
        && verify(root, &base.join("runtime-next"))?.build >= build
    {
        return Ok(());
    }
    let name = format!("runtime-{build}");
    let target = base.join(&name);
    if target.exists() {
        require(
            fs::read(target.join("browser.json"))? == fs::read(path.join("browser.json"))?,
            "Conflicting Browser runtime.",
        )?;
    } else {
        fs::rename(&path, &target)?;
    }
    if first {
        journal.failed.retain(|b| *b != next.build);
    } else {
        journal
            .pending_since
            .get_or_insert(sys::now_epoch_secs() as u64);
    }
    save(&home, &journal)?;
    point(
        base,
        if first { "runtime" } else { "runtime-next" },
        name.as_ref(),
    )
}

pub(crate) fn pending(base: &Path, root: &Path) -> AppResult<Option<u64>> {
    let next = base.join("runtime-next");
    if !next.exists() {
        return Ok(None);
    }
    let candidate = verify(root, &next)?;
    let journal = read(&base.join("host"))?;
    Ok(
        (!journal.failed.contains(&candidate.build) && newer(journal.active.as_ref(), &candidate))
            .then_some(candidate.build),
    )
}

/// Caller holds install.lock, after a successful reservation in the worker.
pub(crate) fn arm(base: &Path, root: &Path, build: u64) -> AppResult<()> {
    let home = base.join("host");
    require(
        pending(base, root)? == Some(build),
        "Staged runtime changed.",
    )?;
    let mut journal = read(&home)?;
    journal.armed = Some(build);
    save(&home, &journal)
}

fn image_runtime() -> AppResult<PathBuf> {
    std::env::var_os("NOSTREKA_BROWSER_RUNTIME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or_else(|| AppError::msg("Set NOSTREKA_BROWSER_RUNTIME to an absolute path."))
}

pub(super) struct Selection {
    pub path: PathBuf,
    pub trial: bool,
    runtime: Runtime,
}

fn backup(home: &Path) -> AppResult<()> {
    let temp = sys::create_temp_dir(home, ".tmp-profile-")?;
    let profile = home.join("state/profile");
    let copy = temp.path().join("profile");
    if profile.exists() {
        sys::private(&profile, sys::FileKind::Dir)?;
        sys::copy_tree(&profile, &copy)?;
    } else {
        fs::create_dir(&copy)?;
    }
    let previous = home.join("profile-prev");
    if previous.exists() {
        fs::remove_dir_all(&previous)?;
    }
    fs::rename(copy, previous)?;
    Ok(())
}

fn restore(home: &Path) -> AppResult<()> {
    let profile = home.join("state/profile");
    let previous = home.join("profile-prev");
    if previous.exists() {
        if profile.exists() {
            fs::remove_dir_all(&profile)?;
        }
        fs::rename(previous, profile)?;
    }
    Ok(())
}

pub(super) fn start(root: &Path, home: &Path, base: Option<&Path>) -> AppResult<Selection> {
    let _lock = update::lock(base.unwrap_or(home))?;
    let mut journal = read(home)?;
    if let Some(build) = journal.trial.take() {
        // A crash after the active link moved must finish the commit, never
        // put the old profile under a confirmed browser.
        if let Some(base) = base
            && verify(root, &base.join("runtime"))?.build == build
        {
            journal.active = Some(verify(root, &base.join("runtime"))?);
            journal.pending_since = None;
        } else {
            restore(home)?;
            journal.failed.push(build);
        }
        if let Some(base) = base
            && base.join("runtime-next").is_symlink()
        {
            fs::remove_file(base.join("runtime-next"))?;
        }
        journal.pending_since = None;
        save(home, &journal)?;
    }
    let path = match base {
        None => image_runtime()?,
        Some(base) => {
            let staged = journal.armed.take().is_some_and(|build| {
                !home.join("worker-running").exists()
                    && pending(base, root).ok().flatten() == Some(build)
            });
            // If preparing the trial fails (e.g. no space for a profile copy),
            // the next cold start must still be able to use the known-good pair.
            save(home, &journal)?;
            fs::canonicalize(base.join(if staged { "runtime-next" } else { "runtime" }))?
        }
    };
    let runtime = verify(root, &path)?;
    let trial = journal.active.as_ref().is_some_and(|old| old != &runtime);
    if trial {
        require(
            !home.join("worker-running").exists(),
            "The previous Browser worker did not stop cleanly. Start and stop the known-good version before migration.",
        )?;
        require(
            newer(journal.active.as_ref(), &runtime) && !journal.failed.contains(&runtime.build),
            "Browser update failed or would open a newer profile with an older Firefox.",
        )?;
        if base.is_none() {
            qualified(root, &path, home)?;
        }
        backup(home)?;
        journal.trial = Some(runtime.build);
    } else if journal.active.is_none() {
        let profile = home.join("state/profile");
        require(
            !profile.exists() || fs::read_dir(profile)?.next().is_none(),
            "The original Browser runtime record is missing for this profile.",
        )?;
        if base.is_none() {
            qualified(root, &path, home)?;
        }
        journal.active = Some(runtime.clone());
    }
    save(home, &journal)?;
    Ok(Selection {
        path,
        trial,
        runtime,
    })
}

pub(super) fn confirm(selection: &Selection, home: &Path, base: Option<&Path>) -> AppResult<()> {
    let _lock = update::lock(base.unwrap_or(home))?;
    let mut journal = read(home)?;
    require(
        journal.trial == Some(selection.runtime.build),
        "Browser trial changed.",
    )?;
    // A profile that came from a managed image starts on its first runtime here.
    if let Some(base) = base
        && base.join("runtime-next").is_symlink()
    {
        let old = fs::read_link(base.join("runtime"))?;
        point(base, "runtime-prev", old.as_os_str())?;
        update::point(base, "runtime", selection.path.file_name().unwrap())?;
        fs::remove_file(base.join("runtime-next"))?;
    }
    journal.active = Some(selection.runtime.clone());
    journal.trial = None;
    journal.pending_since = None;
    save(home, &journal)
}

pub(super) fn status(root: &Path, home: &Path, image: bool) -> AppResult<Value> {
    let journal = read(home)?;
    let mut status = worker::status(home).unwrap_or_else(|_| json!({"offline":true}));
    status["managedImage"] = json!(image);
    status["runtime"] = json!({
        "active":journal.active, "failed":journal.failed, "trial":journal.trial,
        "pendingSince":journal.pending_since, "armed":journal.armed,
    });
    if image {
        status["ai"] = json!({"running":install::metadata(root)?.map(|m| m.build)});
    } else {
        status["ai"] = update::control(root, "status")?;
        status["ai"]["pendingSince"] = json!(
            fs::symlink_metadata(root.parent().unwrap().join("ai-next"))
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
        );
        status["waiting"] = status["ai"]["waiting"].clone();
        status["latest"] = status["ai"]["latest"].clone();
        status["runtime"]["staged"] = json!(pending(root.parent().unwrap(), root)?);
    }
    Ok(status)
}

/// Catches restoring an unconfirmed migration after commit or keeping its
/// modified profile after a crash, and crossing runtime failures into AI state.
#[test]
fn interrupted_profile_migration() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let temp = sys::create_temp_dir(&std::env::temp_dir(), "browser-trial-").unwrap();
    let base = temp.path();
    let root = base.join("release");
    let home = base.join("host");
    for dir in [
        "release/browser",
        "host/state/profile",
        "host/userdata/secrets",
    ] {
        fs::create_dir_all(base.join(dir)).unwrap();
    }
    fs::set_permissions(
        home.join("state/profile"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();
    fs::write(
        home.join("userdata/secrets/connect.json"),
        "original binding",
    )
    .unwrap();
    fs::write(root.join("release.json"), r#"{"key":"fixture","build":4}"#).unwrap();
    for file in ["browser/runtime.mjs", "browser/main.mjs"] {
        fs::write(root.join(file), "fixture").unwrap();
    }
    fs::write(root.join("node"), "#!/bin/sh\ncat \"$3/browser.json\"\n").unwrap();
    fs::set_permissions(root.join("node"), fs::Permissions::from_mode(0o700)).unwrap();
    for build in 1..=3 {
        let path = base.join(format!("runtime-{build}"));
        for bin in ["worker/bin/python3", "firefox/firefox"] {
            fs::create_dir_all(path.join(bin).parent().unwrap()).unwrap();
            symlink("/bin/sh", path.join(bin)).unwrap();
        }
        fs::write(
            path.join("browser.json"),
            json!({"build":build,"firefox":{"version":format!("16{build}.0")}}).to_string(),
        )
        .unwrap();
    }
    symlink("runtime-1", base.join("runtime")).unwrap();
    let profile = home.join("state/profile/session");
    start(&root, &home, Some(base)).unwrap();
    fs::write(&profile, "original").unwrap();
    for build in 2..=3 {
        update::point(base, "runtime-next", format!("runtime-{build}").as_ref()).unwrap();
        arm(base, &root, build).unwrap();
        let selection = start(&root, &home, Some(base)).unwrap();
        assert!(selection.trial);
        fs::write(&profile, "migrated").unwrap();
        if build == 3 {
            confirm(&selection, &home, Some(base)).unwrap();
            fs::write(&profile, "new data").unwrap();
        }
        let current = start(&root, &home, Some(base)).unwrap();
        assert!(!current.trial);
        assert_eq!(current.runtime.build, if build == 2 { 1 } else { 3 });
        assert_eq!(
            fs::read_to_string(&profile).unwrap(),
            if build == 2 { "original" } else { "new data" }
        );
    }
    assert_eq!(read(&home).unwrap().failed, vec![2]);
    assert!(update::read(base).unwrap().failed.is_empty());
    assert_eq!(
        fs::read_to_string(home.join("userdata/secrets/connect.json")).unwrap(),
        "original binding"
    );
}
