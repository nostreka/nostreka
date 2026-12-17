// SPDX-License-Identifier: MPL-2.0
//! Install, update and activate standalone Nostreka AI releases for this user.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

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
    hasher.update(fs::read(source.join("inputs.sha256"))?);
    hasher.update(fs::read(source.join("release.json"))?);
    Ok(sys::hex_encode(&hasher.finalize()))
}

pub fn validate(source: &Path) -> AppResult<()> {
    const REQUIRED_FILES: &[&str] = &[
        "node",
        "nostreka-ai",
        "seszat",
        "tet/main.mjs",
        "ai-release.mjs",
        "connect/listener.mjs",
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

    if current.exists()
        && metadata(&current)?.is_some()
        && tag.is_none()
        && fs::canonicalize(&current).ok().as_deref() != Some(target.as_path())
    {
        return Err(AppError::msg(
            "Use the installed nostreka-ai update TAG for signed upgrades",
        ));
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
                return Err(AppError::msg(
                    "An equal or newer update is already pending",
                ));
            }
        }
        next
    } else {
        current.clone()
    };

    let link = tmp.path().join("ai");
    let target_name = target
        .file_name()
        .ok_or_else(|| AppError::internal("Invalid target name"))?;
    std::os::unix::fs::symlink(target_name, &link)?;
    fs::rename(&link, &destination)?;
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
        if fs::canonicalize(&pending)? != base.join(format!("ai-{}", &rev[..16]))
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

    fs::rename(&pending, &current)?;
    drop(lock);
    let err = Command::new(current.join("nostreka-ai"))
        .arg("service-run")
        .exec();
    Err(err.into())
}

pub fn run_install_command(exe_dir: &Path) -> AppResult<()> {
    let base = installation()?;
    let current = install(&base, None, None, exe_dir)?;
    println!("{}", current.join("nostreka-ai").display());
    Ok(())
}

pub fn run_update_command(exe_dir: &Path, tag: &str) -> AppResult<()> {
    let base = installation()?;
    match install(&base, None, Some(tag), exe_dir) {
        Ok(_) => {
            println!("Update verified. Running work continues on the current version until the next service start.");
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
