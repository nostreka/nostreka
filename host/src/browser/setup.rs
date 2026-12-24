// SPDX-License-Identifier: MPL-2.0
use super::*;
use crate::service;
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::time::{Duration, Instant};

const UNIT: &str = "nostreka-browser.service";

fn systemctl(args: &[&str]) -> AppResult<()> {
    require(
        service::systemctl(args).unwrap_or(false),
        "Browser requires a working systemd user service manager.",
    )
}

fn unit(base: &Path) -> AppResult<(PathBuf, Vec<u8>)> {
    let dir = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or(sys::home_dir()?.join(".config"));
    let path = dir.join("systemd/user").join(UNIT);
    let bytes = service::systemd_unit_content(base, false)?;
    let content = String::from_utf8_lossy(&bytes).replacen(
        "Description=Nostreka AI",
        "Description=Nostreka Browser",
        1,
    );
    if let Ok(meta) = path.symlink_metadata() {
        require(
            meta.is_file() && fs::read(&path)? == content.as_bytes(),
            "Conflicting Browser unit. No service was changed.",
        )?;
    }
    Ok((path, content.into_bytes()))
}

fn launcher(base: &Path) -> AppResult<(PathBuf, PathBuf)> {
    let path = install::bin_dir()?.join(LAUNCHER);
    let target = base.join("ai/nostreka-ai");
    if path.symlink_metadata().is_ok() {
        require(
            fs::read_link(&path).is_ok_and(|s| s == target),
            "Conflicting Browser launcher.",
        )?;
    }
    Ok((path, target))
}

fn approve(prompt: &str) -> AppResult<bool> {
    Ok(sys::is_tty(0) && matches!(service::prompt_line(prompt)?.as_str(), "y" | "Y"))
}

fn preflight(base: &Path, foreground: bool) -> AppResult<()> {
    require(
        sys::current_platform() == Some("linux-x64") && sys::getuid() != 0,
        "Browser requires an unprivileged user on Linux x86-64.",
    )?;
    let parent = base
        .ancestors()
        .find(|p| p.is_dir())
        .ok_or_else(|| AppError::msg("Missing installation directory."))?;
    require(
        sys::free_bytes(parent)? >= 3 << 30,
        "Browser setup needs 3 GiB of free space.",
    )?;
    if !foreground {
        systemctl(&["show", "--property=Version", "--quiet"])?;
    }
    let version = Command::new("getconf").arg("GNU_LIBC_VERSION").output()?;
    let version = String::from_utf8_lossy(&version.stdout);
    require(
        version
            .trim()
            .strip_prefix("glibc 2.")
            .and_then(|v| v.parse::<u32>().ok())
            .is_some_and(|v| v >= 35),
        "Browser requires glibc 2.35 or later.",
    )?;
    let libs = Command::new("/sbin/ldconfig").arg("-p").output()?;
    let found = String::from_utf8_lossy(&libs.stdout);
    let mut missing = vec![];
    let os = fs::read_to_string("/etc/os-release")?;
    let field = |key: &str| {
        os.lines()
            .find_map(|line| line.strip_prefix(key))
            .unwrap_or_default()
            .trim_matches('"')
    };
    let version = field("VERSION_ID=");
    let t64 = matches!(version, "24.04" | "26.04" | "13");
    for (lib, package) in [
        (
            "libgtk-3.so.0",
            if t64 { "libgtk-3-0t64" } else { "libgtk-3-0" },
        ),
        (
            "libglib-2.0.so.0",
            if t64 {
                "libglib2.0-0t64"
            } else {
                "libglib2.0-0"
            },
        ),
        ("libatomic.so.1", "libatomic1"),
        ("libX11.so.6", "libx11-6"),
        ("libX11-xcb.so.1", "libx11-xcb1"),
        ("libdbus-1.so.3", "libdbus-1-3"),
        ("libXt.so.6", if t64 { "libxt6t64" } else { "libxt6" }),
        (
            "libasound.so.2",
            if t64 { "libasound2t64" } else { "libasound2" },
        ),
        ("libnss3.so", "libnss3"),
        ("libgbm.so.1", "libgbm1"),
        ("libXcomposite.so.1", "libxcomposite1"),
        ("libXdamage.so.1", "libxdamage1"),
        ("libXrandr.so.2", "libxrandr2"),
        ("libXtst.so.6", "libxtst6"),
    ] {
        if !found
            .lines()
            .any(|s| s.trim_start().starts_with(lib) && s.contains("x86-64"))
        {
            missing.push(package);
        }
    }
    for (path, package) in [
        ("/usr/bin/bwrap", "bubblewrap"),
        ("/usr/bin/bsdtar", "libarchive-tools"),
        (
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "fonts-dejavu-core",
        ),
    ] {
        if !Path::new(path).exists() {
            missing.push(package);
        }
    }
    if !missing.is_empty() {
        let manual = format!("sudo apt-get install {}", missing.join(" "));
        require(
            Path::new("/usr/bin/apt-get").exists(),
            &format!(
                "Browser needs the system equivalents of {}.",
                missing.join(", ")
            ),
        )?;
        let accepted = approve(&format!(
            "Install missing Browser dependencies with '{manual}'? [y/N] "
        ))?;
        require(
            accepted
                && Command::new("sudo")
                    .args(["/usr/bin/apt-get", "install", "-y"])
                    .args(&missing)
                    .status()?
                    .success(),
            &format!("Install Browser dependencies and retry setup. Run {manual}"),
        )?;
    }
    match runtime::sandbox_probe() {
        Err(error) if field("ID=") == "ubuntu" && version == "24.04" => ubuntu_sandbox(error),
        result => result,
    }
}

// Ubuntu ships a profile that lets bubblewrap create the sandbox while
// keeping its children subject to the user namespace restrictions.
fn ubuntu_sandbox(failure: AppError) -> AppResult<()> {
    const PROFILE: &str = "/usr/share/apparmor/extra-profiles/bwrap-userns-restrict";
    const ENABLED: &str = "/etc/apparmor.d/bwrap-userns-restrict";
    const PARSER: &str = "/usr/sbin/apparmor_parser";
    let restricted = fs::read_to_string("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
        .is_ok_and(|value| value.trim() == "1");
    if !restricted || !Path::new(PARSER).is_file() {
        return Err(failure);
    }
    for path in [
        ENABLED,
        "/etc/apparmor.d/bwrap",
        "/etc/apparmor.d/usr.bin.bwrap",
        "/etc/apparmor.d/disable/bwrap-userns-restrict",
        "/etc/apparmor.d/force-complain/bwrap-userns-restrict",
    ] {
        require(
            fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound),
            "The Browser sandbox check failed. Check the existing bubblewrap AppArmor policy.",
        )?;
    }
    let missing = !Path::new(PROFILE).is_file();
    eprintln!(
        "Ubuntu restricts user namespaces. Its bwrap-userns-restrict AppArmor profile applies to all bubblewrap users and may affect other sandboxed apps."
    );
    if missing {
        eprintln!(
            "This also installs apparmor-profiles, including experimental profiles for other programs in complain mode."
        );
    }
    require(
        approve("Enable Ubuntu's bubblewrap profile system-wide with sudo? [y/N] ")?,
        "Ask the administrator to enable Ubuntu's bwrap-userns-restrict profile, then retry setup. See HOST.md.",
    )?;
    let sudo = |args: &[&str]| {
        Command::new("sudo")
            .args(args)
            .status()
            .is_ok_and(|s| s.success())
    };
    if missing {
        let install = [
            "/usr/bin/apt-get",
            "install",
            "-y",
            "--no-install-recommends",
            "apparmor-profiles",
        ];
        require(
            sudo(&install) && Path::new(PROFILE).is_file(),
            "Could not install Ubuntu's bubblewrap profile.",
        )?;
    }
    // Add only. Never replace a site policy or an administrator's file.
    require(
        sudo(&[PARSER, "-a", PROFILE]),
        "Could not load Ubuntu's bubblewrap profile. Check the system AppArmor policy.",
    )?;
    require(
        sudo(&["/usr/bin/ln", "-sT", PROFILE, ENABLED]),
        "The profile is active for this boot only. Check /etc/apparmor.d before retrying setup.",
    )?;
    runtime::sandbox_probe()
}

fn linger(always: bool) -> AppResult<()> {
    let uid = sys::getuid().to_string();
    let enabled = || {
        Command::new("loginctl")
            .args(["show-user", &uid, "-p", "Linger", "--value"])
            .output()
            .is_ok_and(|o| o.status.success() && o.stdout.trim_ascii() == b"yes")
    };
    if !enabled() {
        if always {
            require(
                Command::new("loginctl")
                    .args(["enable-linger", &uid])
                    .status()?
                    .success()
                    && enabled(),
                "Could not enable the user service after logout.",
            )?;
        } else {
            eprintln!(
                "Browser may stop at logout. Use setup --role browser --always-on to enable lingering for this user."
            );
        }
    }
    Ok(())
}

pub(super) fn install(root: &Path, base: &Path, mut args: &[String]) -> AppResult<()> {
    let mut origin = None;
    let mut name = None;
    let mut always = false;
    let mut foreground = false;
    while let Some((arg, rest)) = args.split_first() {
        if arg == "--foreground" {
            foreground = true;
            args = rest;
            continue;
        }
        if arg == "--always-on" {
            always = true;
            args = rest;
            continue;
        }
        let Some((value, tail)) = rest.split_first() else {
            return Err(AppError::msg("Missing Browser option value."));
        };
        match arg.as_str() {
            "--role" if value == "browser" => (),
            "--origin" => origin = Some(service::https_origin(value)?),
            "--name" => name = Some(value.clone()),
            "--home" => check_home(&base.join("host"), Some(Path::new(value)))?,
            _ => return Err(AppError::msg("Invalid Browser setup option.")),
        }
        args = tail;
    }
    let base = resolve_path(base)?;
    require(
        !foreground || (!always && origin.is_none() && name.is_none()),
        "Use --foreground alone and pair with connect pair --browser.",
    )?;
    preflight(&base, foreground)?;
    sys::mkdir_p_private(&base)?;
    sys::private(&base, sys::FileKind::Dir)?;
    let setup = lock(&base, "setup.lock")?;
    let home = base.join("host");
    if foreground {
        // A container's restart policy stands in for the service manager. The
        // installed copy then updates itself like any other Browser.
        ready_base(root, &base, !base.join("runtime").try_exists()?)?;
        drop(setup);
        return Err(Command::new(base.join("ai/nostreka-ai"))
            .arg("service-run")
            .exec()
            .into());
    }
    let active = provision(root, &base)?;
    systemctl(&["daemon-reload"])?;
    systemctl(&["enable", "--now", UNIT])?;
    linger(always)?;
    let until = Instant::now() + Duration::from_secs(60);
    while !supervisor::ready(&home, None) {
        require(
            Instant::now() < until,
            "Browser not ready. Check journalctl --user -u nostreka-browser and retry setup.",
        )?;
        std::thread::sleep(Duration::from_millis(500));
    }
    println!("Browser ready at {}", home.display());
    if origin.is_none() && sys::is_tty(0) && !home.join("userdata/secrets/connect.json").exists() {
        let value = service::prompt_line("Connect HTTPS address (Enter for local checks only): ")?;
        if !value.is_empty() {
            origin = Some(service::https_origin(&value)?);
        }
    }
    if let Some(origin) = origin {
        let mut options = vec!["--origin".into(), origin];
        if let Some(name) = name {
            options.extend(["--name".into(), name]);
        }
        pair(&active, &home, "pair", &options)?;
    }
    Ok(())
}

fn provision(root: &Path, base: &Path) -> AppResult<PathBuf> {
    let (unit_path, content) = unit(base)?;
    let (bin, target) = launcher(base)?;
    // A first download interrupted after AI was copied can pin a build the
    // feed no longer supports. Only an unregistered Browser may bootstrap.
    let first =
        !base.join("runtime").try_exists()? && !unit_path.try_exists()? && !bin.is_symlink();
    let active = ready_base(root, base, first)?;
    let dir = unit_path.parent().unwrap();
    fs::create_dir_all(dir)?;
    if !unit_path.exists() {
        sys::write_bytes_atomic(dir, &unit_path, &content)?;
    }
    fs::create_dir_all(bin.parent().unwrap())?;
    if bin.symlink_metadata().is_err() {
        symlink(target, &bin)?;
    }
    Ok(active)
}

/// Installs the release, identity and runtime without registering a service.
fn ready_base(root: &Path, base: &Path, first: bool) -> AppResult<PathBuf> {
    let home = base.join("host");
    let ai = base.join("ai");
    let runtime = base.join("runtime");
    if first || !ai.try_exists()? {
        let _stopped = lock(base, "supervisor.lock")?;
        runtime::validate_release(root)?;
        install::install(base, install::InstallSource::BrowserBootstrap, root)?;
    }
    let active = fs::canonicalize(&ai)?;
    let config_file = base.join("hosting.json");
    if !config_file.exists() {
        sys::mkdir_p_private(&home)?;
        sys::private(&home, sys::FileKind::Dir)?;
        let data = home.join("userdata");
        sys::mkdir_p_private(&data)?;
        let id = data.join("environment-id");
        if !id.exists() {
            sys::write_bytes_atomic(&data, &id, sys::uuid_v4()?.as_bytes())?;
        }
        sys::write_state_atomic(
            &config_file,
            &json!({
                "role":"browser", "home":home, "operator":home, "project":home,
                "port":0, "environmentId":fs::read_to_string(id)?.trim()
            }),
        )?;
    }
    installed(base, &active, false)?;
    if !runtime.try_exists()? {
        runtime::check_feed(base, &active)?;
    }
    runtime::verify(&active, &runtime)?;
    Ok(active)
}

pub(super) fn remove(root: &Path, base: &Path, delete: bool) -> AppResult<()> {
    let _setup = lock(base, "setup.lock")?;
    let (unit_path, _) = unit(base)?;
    let (bin, _) = launcher(base)?;
    let home = base.join("host");
    let _hold = if lock(base, "supervisor.lock").is_err() {
        Some(worker::Reservation::acquire(&home, worker::Tabs::None)?)
    } else {
        None
    };
    pair(root, &home, "unpair", &[])?;
    if unit_path.exists() {
        systemctl(&["disable", "--now", UNIT])?;
        fs::remove_file(unit_path)?;
        systemctl(&["daemon-reload"])?;
    }
    let _stopped = lock(base, "supervisor.lock")?;
    if bin.symlink_metadata().is_ok() {
        fs::remove_file(bin)?;
    }
    if delete {
        delete_profile(&home)?;
    }
    Ok(())
}

/// The profile, and the key that signs its pages in. The pairing and identity stay.
fn delete_profile(home: &Path) -> AppResult<()> {
    for dir in [home.join("state"), home.join("profile-prev")] {
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
    }
    // The count of requests stays, because its limit belongs to the 1Password account.
    // A crash while saving can leave the temporary file behind.
    for name in ["onepassword.json", "onepassword.json.tmp"] {
        let file = home.join("userdata/secrets").join(name);
        if file.exists() {
            fs::remove_file(file)?;
        }
    }
    Ok(())
}

#[test]
fn deletes_the_1password_key_with_the_profile() {
    let home = sys::create_temp_dir(&std::env::temp_dir(), "browser-delete-").unwrap();
    let home = home.path();
    let kept = [
        "userdata/secrets/connect.json",
        "userdata/secrets/onepassword-requests.json",
        "userdata/environment-id",
    ];
    let gone = [
        "state/profile/cookies.sqlite",
        "profile-prev/prefs.js",
        "userdata/secrets/onepassword.json",
        "userdata/secrets/onepassword.json.tmp",
    ];
    for path in kept.iter().chain(&gone) {
        fs::create_dir_all(home.join(path).parent().unwrap()).unwrap();
        fs::write(home.join(path), "fixture").unwrap();
    }
    delete_profile(home).unwrap();
    delete_profile(home).unwrap();
    assert!(kept.iter().all(|path| home.join(path).exists()));
    assert!(gone.iter().all(|path| !home.join(path).exists()));
}

/// Retrying a failed first download must use the new installer, while an
/// installed pair and both roles' identities must survive subsequent setup.
#[test]
fn provision_twice() {
    use std::os::unix::fs::PermissionsExt;
    if std::env::var_os("BROWSER_PROVISION_TEST").is_none() {
        let tmp = sys::create_temp_dir(&std::env::temp_dir(), "browser-install-").unwrap();
        let exit = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "browser::setup::provision_twice"])
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", tmp.path())
            .env("BROWSER_PROVISION_TEST", "1")
            .status()
            .unwrap();
        assert!(exit.success());
        return;
    }
    sys::umask_private();
    let dir = sys::home_dir().unwrap().canonicalize().unwrap();
    let source = dir.join("release");
    let base = dir.join("nostreka-browser");
    fs::create_dir(&base).unwrap();
    for file in install::REQUIRED_FILES.iter().copied().chain([
        "browser/main.mjs",
        "browser/runtime.mjs",
        "inputs.sha256",
    ]) {
        let path = source.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, "fixture").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    fs::write(
        source.join("node"),
        r#"#!/bin/sh
set -eu
case "$2" in
  stage)
    [ "$4" = 8 ] || exit 1
    mkdir "$HOME/downloaded-once"
    mkdir -p "$3/firefox" "$3/worker/bin"
    ln -s /bin/sh "$3/firefox/firefox"
    ln -s /bin/sh "$3/worker/bin/python3"
    echo 5 ;;
  verify) echo '{"build":5,"firefox":{"version":"162.0"}}' ;;
  qualify) exit 0 ;;
  *) exit 1 ;;
esac
"#,
    )
    .unwrap();
    fs::write(source.join("platform"), sys::current_platform().unwrap()).unwrap();
    let release = |build: u64| {
        fs::write(
            source.join("release.json"),
            json!({"key":"fixture", "build":build}).to_string(),
        )
        .unwrap()
    };
    let existing = [
        ".local/bin/nostreka-ai",
        ".local/bin/ntsk",
        ".local/share/nostreka/hosting.json",
        ".local/share/nostreka/host/userdata/secrets/connect.json",
        ".config/systemd/user/nostreka-ai.service",
    ];
    for path in existing {
        fs::create_dir_all(dir.join(path).parent().unwrap()).unwrap();
        fs::write(dir.join(path), "unchanged").unwrap();
    }
    release(7);
    assert!(provision(&source, &base).is_err());
    assert!(!base.join("runtime").exists());
    assert!(!dir.join(".local/bin/nostreka-ai-browser").is_symlink());
    let id = fs::read_to_string(base.join("host/userdata/environment-id")).unwrap();
    release(6);
    assert!(provision(&source, &base).is_err());
    fs::write(source.join("release.json"), r#"{"key":"other","build":8}"#).unwrap();
    assert!(provision(&source, &base).is_err());
    assert_eq!(
        install::metadata(&base.join("ai")).unwrap().unwrap().build,
        7
    );
    release(8);
    assert!(install::install(&base, install::InstallSource::SelfDir, &source).is_err());
    let active = provision(&source, &base).unwrap();
    assert_eq!(install::metadata(&active).unwrap().unwrap().build, 8);
    let before = installed(&base, &active, false).unwrap();
    assert_eq!(before.environment_id, id.trim());
    release(9);
    assert_eq!(provision(&source, &base).unwrap(), active);
    assert_eq!(
        installed(&base, &active, false).unwrap().environment_id,
        before.environment_id
    );
    assert_eq!(
        fs::read_link(dir.join(".local/bin/nostreka-ai-browser")).unwrap(),
        base.join("ai/nostreka-ai")
    );
    assert!(
        fs::read_to_string(dir.join(".config/systemd/user/nostreka-browser.service"))
            .unwrap()
            .contains("nostreka-browser/ai/nostreka-ai")
    );
    for path in existing {
        assert_eq!(fs::read_to_string(dir.join(path)).unwrap(), "unchanged");
    }
}
