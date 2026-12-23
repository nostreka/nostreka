// SPDX-License-Identifier: MPL-2.0
//! Install and update standalone Nostreka AI releases for this user.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(target_os = "macos")]
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};
use crate::sys;
use crate::update;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ReleaseMetadata {
    pub build: u64,
    pub key: String,
    /// The highest engine migration this release applies, recorded at packaging.
    #[serde(default, rename = "migrationHead")]
    pub migration_head: Option<u64>,
}

pub enum InstallSource<'a> {
    SelfDir,
    /// Retry an interrupted first Browser setup before any runtime went live.
    BrowserBootstrap,
    SignedLatest {
        update_only: bool,
    },
    /// A given tag, or the latest release unless it is not newer than the
    /// installed and staged releases or its build is in `skip`.
    Update {
        tag: Option<&'a str>,
        skip: &'a [u64],
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum InstallOutcome {
    UpToDate,
    Installed(PathBuf),
    Staged(PathBuf),
}

pub(crate) fn data_dir() -> AppResult<PathBuf> {
    let data = match std::env::var_os("XDG_DATA_HOME") {
        Some(v) if Path::new(&v).is_absolute() => PathBuf::from(v),
        _ => sys::home_dir()?.join(".local/share"),
    };
    Ok(data.join("nostreka"))
}

pub fn installation() -> AppResult<PathBuf> {
    sys::umask_private();
    let base = data_dir()?;
    sys::mkdir_p_private(&base)?;
    let info = fs::metadata(&base)?;
    if info.uid() != sys::getuid() || (info.mode() & 0o022) != 0 {
        return Err(AppError::msg("Unsafe installation directory"));
    }
    Ok(fs::canonicalize(&base)?)
}

pub fn metadata(root: &Path) -> AppResult<Option<ReleaseMetadata>> {
    let path = root.join("release.json");
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path)?;
    let value: Option<ReleaseMetadata> = serde_json::from_str(&text)?;
    Ok(value)
}

pub fn digest(source: &Path) -> AppResult<String> {
    let mut hasher = Sha256::new();
    for name in ["inputs.sha256", "release.json"] {
        let mut file =
            sys::open_no_follow(&source.join(name), libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
        if !file.metadata()?.is_file() {
            return Err(AppError::msg("Expected a regular release metadata file"));
        }
        std::io::copy(&mut file, &mut hasher)?;
    }
    Ok(sys::hex_encode(&hasher.finalize()))
}

pub fn is_legacy_python_release(root: &Path) -> bool {
    let Ok(resolved) = fs::canonicalize(root) else {
        return false;
    };
    ["install.py", "service.py", "local-session.py"]
        .iter()
        .all(|name| {
            fs::symlink_metadata(resolved.join(name))
                .map(|m| m.file_type().is_file())
                .unwrap_or(false)
        })
}

fn is_release_dir_name(name: &OsStr) -> bool {
    let Some(s) = name.to_str() else {
        return false;
    };
    let Some(hex) = s.strip_prefix("ai-") else {
        return false;
    };
    hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_verified_release_dir(path: &Path, expected_name: &OsStr) -> bool {
    if !is_release_dir_name(expected_name) {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return false;
    }
    digest(path).is_ok_and(|hash| expected_name == format!("ai-{}", &hash[..16]).as_str())
}

fn chmod_tree_writable(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() {
        return;
    }
    if meta.is_dir() {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                chmod_tree_writable(&entry.path());
            }
        }
    }
}

fn remove_tree(path: &Path) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return;
    }
    if fs::remove_dir_all(path).is_ok() {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("/bin/chmod")
            .args(["-R", "-P", "-N"])
            .arg(path)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    chmod_tree_writable(path);
    let _ = fs::remove_dir_all(path);
}

pub fn prune(base: &Path, keep: usize, previous: Option<&Path>) {
    let Ok(resolved_base) = fs::canonicalize(base) else {
        return;
    };
    let mut protected = HashSet::new();
    let mut keep_budget = keep;
    for name in ["ai", "ai-next", "ai-prev"] {
        let link = resolved_base.join(name);
        if fs::symlink_metadata(&link)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
            && let Ok(resolved) = fs::canonicalize(&link)
        {
            protected.insert(resolved);
            // The recorded previous release is the previous release to keep.
            if name == "ai-prev" {
                keep_budget = keep_budget.saturating_sub(1);
            }
        }
    }
    if let Some(prev_path) = previous
        && let Ok(prev) = fs::canonicalize(prev_path)
        && prev.parent() == Some(resolved_base.as_path())
        && prev
            .file_name()
            .is_some_and(|name| is_verified_release_dir(&prev, name))
        && !protected.contains(&prev)
    {
        protected.insert(prev);
        keep_budget = keep_budget.saturating_sub(1);
    }
    if let Ok(running) = sys::canonical_root()
        && running.parent() == Some(resolved_base.as_path())
        && running.file_name().is_some_and(is_release_dir_name)
    {
        protected.insert(running);
    }

    let Ok(entries) = fs::read_dir(&resolved_base) else {
        return;
    };
    let mut candidates: Vec<(i64, i64, OsString, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let path = entry.path();
        if !is_verified_release_dir(&path, &name) {
            continue;
        }
        let Ok(lmeta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let Ok(resolved) = fs::canonicalize(&path) else {
            continue;
        };
        if resolved.parent() != Some(resolved_base.as_path()) || protected.contains(&resolved) {
            continue;
        }
        candidates.push((lmeta.mtime(), lmeta.mtime_nsec(), name, path));
    }
    candidates.sort_by(|a, b| b.cmp(a));
    for (_, _, _, entry) in candidates.into_iter().skip(keep_budget) {
        remove_tree(&entry);
    }
}

pub(crate) const REQUIRED_FILES: &[&str] = &[
    "node",
    "nostreka-ai",
    "ntsk",
    "seszat",
    "tet/main.mjs",
    "tet/tasks.mjs",
    "tet/library-main.mjs",
    "shared/library-store.mjs",
    "shared/owner-library.mjs",
    "shared/providers.mjs",
    "ai-release.mjs",
    "connect/listener.mjs",
    "connect/worker.mjs",
    "connect/pair.mjs",
    "node_modules/@seszat/server/dist/bin.mjs",
    "node_modules/@seszat/sdk/dist/index.js",
];

pub fn validate(source: &Path) -> AppResult<()> {
    for name in REQUIRED_FILES {
        let path = source.join(name);
        let Ok(meta) = fs::metadata(&path) else {
            return Err(AppError::msg(
                "Use the complete Nostreka AI release for this computer",
            ));
        };
        if !meta.is_file() || meta.len() == 0 {
            return Err(AppError::msg(
                "Use the complete Nostreka AI release for this computer",
            ));
        }
    }
    for name in ["node", "nostreka-ai", "ntsk", "seszat"] {
        if !sys::is_executable(&source.join(name)) {
            return Err(AppError::msg("Missing Nostreka AI executable"));
        }
    }
    let _ = metadata(source)?;
    Ok(())
}

pub const NEEDS_LIBATOMIC: &str = "Nostreka AI needs the system library libatomic.so.1. Install it and try again. Debian and Ubuntu: sudo apt install libatomic1. Fedora: sudo dnf install libatomic.";

/// Start the release's Node once. Every other step hides or misreads the
/// loader error of a computer without the libraries Node needs.
pub fn check_node(root: &Path) -> AppResult<()> {
    let output = Command::new(root.join("node")).arg("--version").output()?;
    if output.status.success() {
        return Ok(());
    }
    let reason = String::from_utf8_lossy(&output.stderr);
    if reason.contains("libatomic.so.1") {
        return Err(AppError::msg(NEEDS_LIBATOMIC));
    }
    Err(AppError::msg(format!(
        "The bundled Node.js does not start on this computer. {}",
        reason.trim()
    )))
}

enum FetchResult {
    UpToDate,
    Ready(PathBuf),
}

fn extract_verified(
    root: &Path,
    tmp: &Path,
    expected_build: u64,
    expected_key: String,
) -> AppResult<PathBuf> {
    let platform = fs::read_to_string(root.join("platform"))?;
    let status = Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(tmp.join(format!("nostreka-ai-{platform}.tar.gz")))
        .arg("-C")
        .arg(tmp)
        .status()?;
    if !status.success() {
        return Err(AppError::internal("tar extraction failed"));
    }
    let source = tmp.join("nostreka-ai");
    if !metadata(&source)?.is_some_and(|m| m.build == expected_build && m.key == expected_key) {
        return Err(AppError::msg("Mismatched update"));
    }
    // The signature and checksum already vouch for these files. With the mark a
    // browser puts on downloads, macOS would hold the host until someone answers
    // a prompt.
    #[cfg(target_os = "macos")]
    Command::new("/usr/bin/xattr")
        .args(["-dr", "com.apple.quarantine"])
        .arg(&source)
        .stderr(Stdio::null())
        .status()?;
    Ok(source)
}

fn fetch_signed(
    exe_dir: &Path,
    tmp: &Path,
    min_build: Option<u64>,
    expected_key: &str,
) -> AppResult<FetchResult> {
    let mut cmd = Command::new(exe_dir.join("node"));
    cmd.arg(exe_dir.join("ai-release.mjs"))
        .arg("fetch")
        .arg(tmp);
    if let Some(min) = min_build {
        cmd.arg(min.to_string());
    }
    let output = cmd.output()?;
    if !output.status.success() {
        return Err(AppError::internal("Release download failed"));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    if min_build.is_some() && trimmed == "up-to-date" {
        return Ok(FetchResult::UpToDate);
    }
    let number: u64 = trimmed
        .parse()
        .map_err(|_| AppError::internal("Invalid release build number"))?;
    if number == 0 || min_build.is_some_and(|min| number <= min) {
        return Err(AppError::msg("Mismatched update"));
    }
    let source = extract_verified(exe_dir, tmp, number, expected_key.to_string())?;
    Ok(FetchResult::Ready(source))
}

fn update(
    base: &Path,
    tag: Option<&str>,
    skip: &[u64],
    tmp: &Path,
    exe_dir: &Path,
) -> AppResult<FetchResult> {
    let root = fs::canonicalize(base.join("ai"))?;
    let current_meta = metadata(&root)?;
    if exe_dir != root || current_meta.is_none() {
        return Err(AppError::msg(
            "Run update using the installed command from a trusted release",
        ));
    }
    let current_meta = current_meta.unwrap();
    let mut cmd = Command::new(root.join("node"));
    cmd.arg(root.join("ai-release.mjs"))
        .arg("download")
        .arg(tag.unwrap_or("--latest"))
        .arg(tmp);
    if tag.is_none() {
        // Compare before downloading the archive.
        let staged = metadata(&base.join("ai-next"))
            .ok()
            .flatten()
            .filter(|next| next.key == current_meta.key)
            .map_or(0, |next| next.build);
        let skip: Vec<String> = skip.iter().map(u64::to_string).collect();
        cmd.arg(current_meta.build.max(staged).to_string())
            .arg(skip.join(","));
    }
    let output = cmd.output()?;
    if !output.status.success() {
        return Err(AppError::internal("Release download failed"));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let trimmed = stdout.trim();
    if tag.is_none() && trimmed == "up-to-date" {
        return Ok(FetchResult::UpToDate);
    }
    let number: u64 = trimmed
        .parse()
        .map_err(|_| AppError::internal("Invalid release build number"))?;
    if number <= current_meta.build {
        return Err(AppError::msg("Mismatched update"));
    }
    let source = extract_verified(&root, tmp, number, current_meta.key)?;
    Ok(FetchResult::Ready(source))
}

pub fn install(
    base: &Path,
    source_mode: InstallSource<'_>,
    exe_dir: &Path,
) -> AppResult<InstallOutcome> {
    let current = base.join("ai");
    if let Ok(meta) = fs::symlink_metadata(&current)
        && !meta.file_type().is_symlink()
    {
        return Err(AppError::msg(
            "Move the existing ai directory aside before installing",
        ));
    }
    let tmp = sys::create_temp_dir(base, ".tmp-install-")?;

    // Download and verify without install.lock, so a stopping or confirming
    // service never waits for a download.
    let is_signed_upgrade = matches!(
        source_mode,
        InstallSource::Update { .. } | InstallSource::SignedLatest { .. }
    );
    let mut source = match source_mode {
        InstallSource::SelfDir | InstallSource::BrowserBootstrap => exe_dir.to_path_buf(),
        InstallSource::Update { tag, skip } => {
            match update(base, tag, skip, tmp.path(), exe_dir)? {
                FetchResult::UpToDate => return Ok(InstallOutcome::UpToDate),
                FetchResult::Ready(dir) => dir,
            }
        }
        InstallSource::SignedLatest { update_only } => {
            let key = fs::read_to_string(exe_dir.join("nostreka-ai.pub.pem"))?;
            if !key.starts_with("-----BEGIN PUBLIC KEY-----") {
                return Err(AppError::internal("Invalid public update key"));
            }
            if current.exists() {
                if is_legacy_python_release(&current) {
                    if update_only {
                        return Ok(InstallOutcome::UpToDate);
                    }
                    return Err(AppError::msg(
                        "Update the local Nostreka AI host once from the terminal",
                    ));
                }
                let Some(cur_meta) = metadata(&current)? else {
                    return Ok(if update_only {
                        InstallOutcome::UpToDate
                    } else {
                        InstallOutcome::Installed(current)
                    });
                };
                if cur_meta.key != key {
                    if update_only {
                        return Ok(InstallOutcome::UpToDate);
                    }
                    return Err(AppError::msg(
                        "Installed Nostreka AI uses a different signing key",
                    ));
                }
                let mut min_build = cur_meta.build;
                let pending = base.join("ai-next");
                if pending.exists()
                    && let Ok(Some(next_meta)) = metadata(&pending)
                    && next_meta.key == key
                {
                    min_build = min_build.max(next_meta.build);
                }
                match fetch_signed(exe_dir, tmp.path(), Some(min_build), &key)? {
                    FetchResult::UpToDate => return Ok(InstallOutcome::UpToDate),
                    FetchResult::Ready(dir) => dir,
                }
            } else {
                if update_only {
                    return Ok(InstallOutcome::UpToDate);
                }
                match fetch_signed(exe_dir, tmp.path(), None, &key)? {
                    FetchResult::UpToDate => return Ok(InstallOutcome::UpToDate),
                    FetchResult::Ready(dir) => dir,
                }
            }
        }
    };

    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(base.join("install.lock"))?;
    sys::flock_ex(lock.as_raw_fd())?;
    validate(&source)?;
    let packaged_platform = fs::read_to_string(source.join("platform"))?;
    if Some(packaged_platform.as_str()) != sys::current_platform() {
        return Err(AppError::msg(
            "Choose the Nostreka AI release for this computer",
        ));
    }
    let revision = digest(&source)?;
    let target = base.join(format!("ai-{}", &revision[..16]));

    let current_meta = if current.exists() {
        metadata(&current)?
    } else {
        None
    };
    let source_meta = metadata(&source)?;
    // Another update may have switched releases during this download.
    if is_signed_upgrade
        && let (Some(cur), Some(src)) = (&current_meta, &source_meta)
        && src.build <= cur.build
    {
        return Ok(InstallOutcome::UpToDate);
    }
    if let Some(ref cur_meta) = current_meta
        && !is_signed_upgrade
        && fs::canonicalize(&current).ok().as_deref() != Some(target.as_path())
    {
        // Legacy Python releases (0.1a5/0.1a6) validate local-session.py and service.py
        // inside their own update path, so allow a one-time direct upgrade from a newer
        // release signed with the same key.
        let legacy = is_legacy_python_release(&current);
        let bootstrap = matches!(source_mode, InstallSource::BrowserBootstrap)
            && !base.join("runtime").is_symlink()
            && !base.join("runtime").try_exists()?
            && !base.join("host/state").try_exists()?;
        if !(legacy || bootstrap) {
            return Err(AppError::msg(
                "Use the installed nostreka-ai update for signed upgrades",
            ));
        }
        if !source_meta
            .as_ref()
            .is_some_and(|src| src.key == cur_meta.key && src.build > cur_meta.build)
        {
            return Err(AppError::msg(
                "Use a newer signed Nostreka AI release with the same update key",
            ));
        }
    }
    if fs::symlink_metadata(&target)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(AppError::msg("Unsafe release directory"));
    }

    if !target.exists() {
        if source.parent() != Some(tmp.path()) {
            let resolved_base = fs::canonicalize(base)?;
            if resolved_base.starts_with(&source) {
                return Err(AppError::msg(
                    "Extract the release outside the installation directory",
                ));
            }
            let copied = tmp.path().join("nostreka-ai");
            sys::copy_tree(&source, &copied)?;
            source = copied;
        }
        fs::rename(&source, &target)?;
    } else {
        validate(&target)?;
        if digest(&target)? != revision {
            return Err(AppError::msg(
                "Different release already installed at this path",
            ));
        }
    }

    if fs::canonicalize(&current).ok().as_deref() == Some(target.as_path()) {
        return Ok(if is_signed_upgrade {
            InstallOutcome::UpToDate
        } else {
            InstallOutcome::Installed(current)
        });
    }

    // A managed host's clients and pairing command must also keep using
    // the running release. Only its next cold start consumes this link.
    let stage_next = is_signed_upgrade && current.exists() && base.join("hosting.json").exists();
    let destination = if stage_next {
        let next = base.join("ai-next");
        if next.exists() {
            let existing_build = metadata(&next)?.map(|m| m.build).unwrap_or(0);
            let target_build = metadata(&target)?.map(|m| m.build).unwrap_or(0);
            if existing_build >= target_build {
                return Err(AppError::msg("An equal or newer update is already pending"));
            }
        }
        next
    } else {
        current.clone()
    };

    let previous = fs::symlink_metadata(&current)
        .ok()
        .filter(|m| m.file_type().is_symlink())
        .and_then(|_| fs::canonicalize(&current).ok());

    let link = tmp.path().join("ai");
    let target_name = target
        .file_name()
        .ok_or_else(|| AppError::internal("Invalid target name"))?;
    std::os::unix::fs::symlink(target_name, &link)?;
    fs::rename(&link, &destination)?;
    if stage_next {
        Ok(InstallOutcome::Staged(destination))
    } else {
        prune(base, 1, previous.as_deref());
        Ok(InstallOutcome::Installed(current))
    }
}

/// The build of a release directory in `base` that may replace the current
/// release, or `None` when it is incomplete, foreign or not newer.
pub(crate) fn candidate_build(base: &Path, release: &Path) -> Option<u64> {
    let current = metadata(&base.join("ai")).ok()??;
    let candidate = metadata(release).ok()??;
    let valid = release
        .file_name()
        .is_some_and(|name| is_verified_release_dir(release, name))
        && validate(release).is_ok()
        && current.key == candidate.key
        && current.build < candidate.build;
    valid.then_some(candidate.build)
}

pub(crate) fn bin_dir() -> AppResult<PathBuf> {
    Ok(match std::env::var_os("NOSTREKA_BIN_DIR") {
        Some(v) if !v.is_empty() => PathBuf::from(v),
        _ => sys::home_dir()?.join(".local/bin"),
    })
}

pub fn link_user_bins(base: &Path) -> AppResult<()> {
    let bin_dir = bin_dir()?;
    fs::create_dir_all(&bin_dir)?;
    let tmp = sys::create_temp_dir(&bin_dir, ".tmp-nostreka-link-")?;
    for name in ["nostreka-ai", "ntsk"] {
        let target = base.join("ai").join(name);
        if !sys::is_executable(&target) {
            continue;
        }
        let dest = bin_dir.join(name);
        let replace = match fs::symlink_metadata(&dest) {
            Ok(meta) => meta.file_type().is_symlink(),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
            Err(err) => return Err(err.into()),
        };
        if !replace {
            continue;
        }
        let staged = tmp.path().join(name);
        std::os::unix::fs::symlink(&target, &staged)?;
        fs::rename(&staged, &dest)?;
    }
    Ok(())
}

pub fn run_install_command(exe_dir: &Path) -> AppResult<()> {
    check_node(exe_dir)?;
    let base = installation()?;
    if base.join("hosting.json").exists() && is_legacy_python_release(&base.join("ai")) {
        return Err(AppError::msg(
            "This installation uses a managed user service. Let active work finish, stop the service, and run ./nostreka-ai setup to upgrade.",
        ));
    }
    let _ = install(&base, InstallSource::SelfDir, exe_dir)?;
    link_user_bins(&base)?;
    println!("{}", base.join("ai/nostreka-ai").display());
    Ok(())
}

pub fn run_update_command(exe_dir: &Path, tag: Option<&str>) -> AppResult<()> {
    let base = installation()?;
    let skip = update::read(&base)?.failed;
    let outcome = install(&base, InstallSource::Update { tag, skip: &skip }, exe_dir);
    // A registered service installs a staged release as soon as it holds the update slot.
    if outcome.is_ok() && base.join("hosting.json").exists() && update::request_now(&base)? {
        println!("Update verified. The service installs it as soon as it holds the update slot.");
        return Ok(());
    }
    match outcome {
        Ok(InstallOutcome::UpToDate) => {
            println!("Already up to date.");
            Ok(())
        }
        Ok(InstallOutcome::Installed(_) | InstallOutcome::Staged(_)) => {
            println!(
                "Update verified. Running work continues on the current version until the next service start."
            );
            Ok(())
        }
        Err(AppError::Message(msg)) => Err(AppError::Message(msg)),
        Err(AppError::ExitCode(c)) => Err(AppError::ExitCode(c)),
        Err(AppError::Internal(_)) => Err(AppError::msg(
            "Update failed. The installed release is unchanged.",
        )),
    }
}

pub fn run_browser_install(exe_dir: &Path, update_only: bool) -> AppResult<()> {
    check_node(exe_dir)?;
    let base = installation()?;
    let outcome = install(&base, InstallSource::SignedLatest { update_only }, exe_dir)?;
    if update_only {
        match outcome {
            InstallOutcome::UpToDate => println!("up-to-date"),
            InstallOutcome::Installed(_) => println!("updated"),
            InstallOutcome::Staged(_) => println!("staged"),
        }
    } else {
        println!("{}", base.join("ai/nostreka-ai").display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    fn set_mtime(path: &Path, secs: i64) {
        let cpath = CString::new(path.as_os_str().as_bytes()).unwrap();
        let ts = [
            libc::timespec {
                tv_sec: secs,
                tv_nsec: 0,
            },
            libc::timespec {
                tv_sec: secs,
                tv_nsec: 0,
            },
        ];
        assert_eq!(
            unsafe { libc::utimensat(libc::AT_FDCWD, cpath.as_ptr(), ts.as_ptr(), 0) },
            0
        );
    }

    fn make_release(base: &Path, label: &str, mtime: i64) -> String {
        let stage = base.join(format!(".tmp-{label}"));
        fs::create_dir_all(&stage).unwrap();
        fs::write(stage.join("inputs.sha256"), format!("inputs-{label}\n")).unwrap();
        fs::write(stage.join("release.json"), "null").unwrap();
        let name = format!("ai-{}", &digest(&stage).unwrap()[..16]);
        let dest = base.join(&name);
        fs::rename(&stage, &dest).unwrap();
        set_mtime(&dest, mtime);
        name
    }

    /// Catches regressions where pruning removes active, pending ai-next, previous,
    /// non-verified ai-<16hex> directories, or follows symlinks during cleanup.
    #[test]
    fn prune_only_removes_verified_stale_releases() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "nostreka-prune-").unwrap();
        let base = tmp.path().join("base");
        let foreign = tmp.path().join("foreign");
        fs::create_dir_all(&base).unwrap();
        fs::create_dir_all(&foreign).unwrap();
        fs::write(foreign.join("keep.txt"), "foreign").unwrap();

        let old_a = make_release(&base, "old-a", 100);
        let old_b = make_release(&base, "old-b", 200);
        let old_b_dir = base.join(&old_b);
        std::os::unix::fs::symlink(&foreign, old_b_dir.join("escape")).unwrap();
        let locked = old_b_dir.join("nested");
        fs::create_dir(&locked).unwrap();
        fs::write(locked.join("data"), "x").unwrap();
        fs::set_permissions(locked.join("data"), fs::Permissions::from_mode(0o400)).unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o500)).unwrap();
        set_mtime(&old_b_dir, 200);

        let prev = make_release(&base, "prev", 300);
        let active = make_release(&base, "active", 400);
        let pending = make_release(&base, "pending", 500);

        // Foreign directories matching ai-<16hex> without a matching regular-file digest must stay.
        let decoy_empty = base.join("ai-aaaaaaaaaaaaaaaa");
        let decoy_wrong = base.join("ai-bbbbbbbbbbbbbbbb");
        let decoy_symlink = base.join("ai-cccccccccccccccc");
        for d in [&decoy_empty, &decoy_wrong, &decoy_symlink] {
            fs::create_dir_all(d).unwrap();
        }
        fs::write(decoy_wrong.join("inputs.sha256"), "mismatch\n").unwrap();
        fs::write(decoy_wrong.join("release.json"), "null").unwrap();
        std::os::unix::fs::symlink(
            base.join(&old_a).join("inputs.sha256"),
            decoy_symlink.join("inputs.sha256"),
        )
        .unwrap();
        fs::write(decoy_symlink.join("release.json"), "null").unwrap();
        fs::create_dir_all(base.join("host")).unwrap();
        fs::write(base.join("ai-0000000000000000"), "file").unwrap();
        std::os::unix::fs::symlink(&active, base.join("ai-0000000000000001")).unwrap();
        std::os::unix::fs::symlink(&active, base.join("ai")).unwrap();
        std::os::unix::fs::symlink(&pending, base.join("ai-next")).unwrap();

        prune(&base, 1, None);

        assert!(
            base.join(&active).exists()
                && base.join(&pending).exists()
                && base.join(&prev).exists()
        );
        assert!(!base.join(&old_a).exists() && !base.join(&old_b).exists());
        assert!(foreign.join("keep.txt").exists());
        assert!(decoy_empty.exists() && decoy_wrong.exists() && decoy_symlink.exists());
        assert!(base.join("host").exists() && base.join("ai-0000000000000000").exists());
        assert!(
            fs::symlink_metadata(base.join("ai-0000000000000001"))
                .unwrap()
                .file_type()
                .is_symlink()
        );

        let superseded = make_release(&base, "superseded", 600);
        prune(&base, 1, Some(&base.join(&prev)));
        assert!(base.join(&prev).exists() && !base.join(&superseded).exists());
    }
}
