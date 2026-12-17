// SPDX-License-Identifier: MPL-2.0
//! Install, update and activate standalone Nostreka AI releases for this user.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(target_os = "macos")]
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};
use crate::sys;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ReleaseMetadata {
    pub build: u64,
    pub key: String,
}

pub fn installation() -> AppResult<PathBuf> {
    sys::umask_private();
    let data = match std::env::var_os("XDG_DATA_HOME") {
        Some(v) if Path::new(&v).is_absolute() => PathBuf::from(v),
        _ => sys::home_dir()?.join(".local/share"),
    };
    let base = data.join("nostreka");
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

fn is_verified_release_dir(path: &Path, expected_name: &OsStr) -> bool {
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
    for name in ["ai", "ai-next"] {
        let link = resolved_base.join(name);
        if fs::symlink_metadata(&link)
            .map(|m| m.file_type().is_symlink())
            .unwrap_or(false)
            && let Ok(resolved) = fs::canonicalize(&link)
        {
            protected.insert(resolved);
        }
    }
    let mut keep_budget = keep;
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

pub fn validate(source: &Path) -> AppResult<()> {
    const REQUIRED_FILES: &[&str] = &[
        "node",
        "nostreka-ai",
        "seszat",
        "tet/main.mjs",
        "ai-release.mjs",
        "connect/listener.mjs",
        "connect/worker.mjs",
        "connect/pair.mjs",
        "node_modules/@seszat/server/dist/bin.mjs",
        "node_modules/@seszat/sdk/dist/index.js",
    ];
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
    for name in ["node", "nostreka-ai", "seszat"] {
        if !sys::is_executable(&source.join(name)) {
            return Err(AppError::msg("Missing Nostreka AI executable"));
        }
    }
    let _ = metadata(source)?;
    Ok(())
}

fn unpack(archive: &Path, destination: &Path, exe_dir: &Path) -> AppResult<PathBuf> {
    // Only the browser supplies a path. Verify a private copy against its bundled pin.
    let pin_text = fs::read_to_string(exe_dir.join("nostreka-ai.sha256"))?;
    let pin = pin_text
        .split_whitespace()
        .next()
        .ok_or_else(|| AppError::internal("Empty pin file"))?;
    let package = destination.join("host.tar.gz");
    let mut src = File::open(archive)?;
    let mut copy = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&package)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = src.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        copy.write_all(&buf[..n])?;
    }
    copy.flush()?;
    drop(copy);
    if sys::hex_encode(&hasher.finalize()) != pin {
        return Err(AppError::ExitCode(2));
    }
    let status = Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(&package)
        .arg("-C")
        .arg(destination)
        .status()?;
    if !status.success() {
        return Err(AppError::internal("tar extraction failed"));
    }
    Ok(destination.join("nostreka-ai"))
}

fn update(current: &Path, tag: &str, tmp: &Path, exe_dir: &Path) -> AppResult<PathBuf> {
    let root = fs::canonicalize(current)?;
    let current_meta = metadata(&root)?;
    if exe_dir != root || current_meta.is_none() {
        return Err(AppError::msg(
            "Run update using the installed command from a trusted release",
        ));
    }
    let current_meta = current_meta.unwrap();
    let output = Command::new(root.join("node"))
        .arg(root.join("ai-release.mjs"))
        .arg("download")
        .arg(tag)
        .arg(tmp)
        .output()?;
    if !output.status.success() {
        return Err(AppError::internal("Release download failed"));
    }
    let number: u64 = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse()
        .map_err(|_| AppError::internal("Invalid release build number"))?;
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
    let expected = Some(ReleaseMetadata {
        build: number,
        key: current_meta.key,
    });
    if metadata(&source)? != expected {
        return Err(AppError::msg("Mismatched update"));
    }
    Ok(source)
}

pub fn install(
    base: &Path,
    archive: Option<&Path>,
    tag: Option<&str>,
    exe_dir: &Path,
) -> AppResult<PathBuf> {
    let current = base.join("ai");
    if let Ok(meta) = fs::symlink_metadata(&current)
        && !meta.file_type().is_symlink()
    {
        return Err(AppError::msg(
            "Move the existing ai directory aside before installing",
        ));
    }
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(base.join("install.lock"))?;
    sys::flock_ex(lock.as_raw_fd())?;
    let tmp = sys::create_temp_dir(base, ".tmp-install-")?;

    let mut source = if let Some(tag) = tag {
        update(&current, tag, tmp.path(), exe_dir)?
    } else if let Some(archive) = archive {
        unpack(archive, tmp.path(), exe_dir)?
    } else {
        exe_dir.to_path_buf()
    };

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
    if let Some(ref cur_meta) = current_meta
        && tag.is_none()
        && fs::canonicalize(&current).ok().as_deref() != Some(target.as_path())
    {
        // Legacy Python releases (0.1a5/0.1a6) validate local-session.py and service.py
        // inside their own update path, so allow a one-time direct upgrade from a newer
        // release signed with the same key.
        let legacy = archive.is_none() && is_legacy_python_release(&current);
        let legacy_signed_upgrade = legacy
            && source_meta
                .as_ref()
                .is_some_and(|src| src.key == cur_meta.key && src.build > cur_meta.build);
        if !legacy_signed_upgrade {
            if legacy {
                return Err(AppError::msg(
                    "Use a signed Nostreka AI release newer than the installed build to upgrade",
                ));
            }
            return Err(AppError::msg(
                "Use the installed nostreka-ai update TAG for signed upgrades",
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
        return Ok(current);
    }

    // A managed host's clients and pairing command must also keep using
    // the running release. Only its next cold start consumes this link.
    let destination = if tag.is_some() && base.join("hosting.json").exists() {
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
    if destination == current {
        prune(base, 1, previous.as_deref());
    }
    Ok(current)
}

pub fn activate(base: &Path) -> AppResult<()> {
    let lock = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(base.join("install.lock"))?;
    sys::flock_ex(lock.as_raw_fd())?;
    let pending = base.join("ai-next");
    let is_symlink = fs::symlink_metadata(&pending)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if !is_symlink {
        prune(base, 1, None);
        return Ok(());
    }
    let current = base.join("ai");
    let valid = (|| -> AppResult<()> {
        let Some(previous) = metadata(&current)? else {
            return Err(AppError::internal("missing current metadata"));
        };
        let Some(candidate) = metadata(&pending)? else {
            return Err(AppError::internal("missing candidate metadata"));
        };
        validate(&pending)?;
        let rev = digest(&pending)?;
        let resolved_base = fs::canonicalize(base)?;
        if fs::canonicalize(&pending)? != resolved_base.join(format!("ai-{}", &rev[..16]))
            || previous.key != candidate.key
            || previous.build >= candidate.build
        {
            return Err(AppError::internal("invalid candidate"));
        }
        Ok(())
    })();

    if valid.is_err() {
        eprintln!("Invalid pending release. Starting the installed version.");
        return Ok(());
    }

    let previous_target = fs::symlink_metadata(&current)
        .ok()
        .filter(|m| m.file_type().is_symlink())
        .and_then(|_| fs::canonicalize(&current).ok());
    fs::rename(&pending, &current)?;
    prune(base, 1, previous_target.as_deref());
    drop(lock);
    let err = Command::new(current.join("nostreka-ai"))
        .arg("service-run")
        .exec();
    Err(err.into())
}

pub fn run_install_command(exe_dir: &Path) -> AppResult<()> {
    let base = installation()?;
    if base.join("hosting.json").exists() && is_legacy_python_release(&base.join("ai")) {
        return Err(AppError::msg(
            "This installation uses a managed user service. Let active work finish, stop the service, and run ./nostreka-ai setup to upgrade.",
        ));
    }
    let current = install(&base, None, None, exe_dir)?;
    println!("{}", current.join("nostreka-ai").display());
    Ok(())
}

pub fn run_update_command(exe_dir: &Path, tag: &str) -> AppResult<()> {
    let base = installation()?;
    match install(&base, None, Some(tag), exe_dir) {
        Ok(_) => {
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

pub fn run_archive_install(exe_dir: &Path, archive: &Path) -> AppResult<()> {
    let base = installation()?;
    let current = install(&base, Some(archive), None, exe_dir)?;
    println!("{}", current.join("nostreka-ai").display());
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
