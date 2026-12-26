// SPDX-License-Identifier: MPL-2.0
//! Browser owns a separate installation. Resolve it before the generic CLI can
//! select the normal AI home, apply a default role, or replace any launchers.
mod runtime;
mod setup;
mod supervisor;
mod worker;

use std::fs::{self, File};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Value, json};

use crate::error::{AppError, AppResult};
use crate::session::{ManagedConfig, resolve_path};
use crate::{install, sys, update};

pub(crate) use runtime::{arm, check_feed, compatible, pending};
pub(crate) use worker::{Reservation, Tabs, nightfall, take_restart};

const BASE: &str = "nostreka-browser";
const LAUNCHER: &str = "nostreka-ai-browser";

fn default_base() -> AppResult<PathBuf> {
    Ok(install::data_dir()?.with_file_name(BASE))
}

fn in_install(root: &Path) -> bool {
    root.parent()
        .and_then(Path::file_name)
        .is_some_and(|s| s == BASE)
}

pub fn selected(root: &Path, argv0: &str, cmd: &str, args: &[String]) -> bool {
    in_install(root)
        || Path::new(argv0)
            .file_name()
            .is_some_and(|name| name == LAUNCHER)
        || (cmd == "setup" && args.windows(2).any(|w| w == ["--role", "browser"]))
        || (cmd == "connect" && args.iter().any(|a| a == "--browser"))
        || (cmd == "serve" && args.first().is_some_and(|a| a == "--browser-only"))
        || (matches!(cmd, "maintenance" | "status" | "update" | "restart")
            && std::env::var_os("NOSTREKA_BROWSER_RUNTIME").is_some())
}

fn require(ok: bool, message: &str) -> AppResult<()> {
    if ok {
        Ok(())
    } else {
        Err(AppError::msg(message))
    }
}

fn lock(dir: &Path, name: &str) -> AppResult<File> {
    let file = sys::open_no_follow(&dir.join(name), libc::O_CREAT | libc::O_RDWR, 0o600)?;
    sys::flock_ex_nb(file.as_raw_fd())
        .map_err(|_| AppError::msg("Browser operation already in progress."))?;
    Ok(file)
}

fn check_home(home: &Path, requested: Option<&Path>) -> AppResult<()> {
    for value in std::env::var_os("NOSTREKA_HOME")
        .filter(|s| !s.is_empty())
        .as_deref()
        .map(Path::new)
        .into_iter()
        .chain(requested)
    {
        require(
            resolve_path(value)? == resolve_path(home)?,
            "Conflicting Browser home.",
        )?;
    }
    Ok(())
}

fn installed(base: &Path, root: &Path, trial: bool) -> AppResult<ManagedConfig> {
    sys::private(base, sys::FileKind::Dir)?;
    let config: ManagedConfig = serde_json::from_slice(&fs::read(base.join("hosting.json"))?)?;
    let home = base.join("host");
    let current = fs::canonicalize(base.join("ai"))?;
    require(
        config.role == "browser"
            && Path::new(&config.home) == home
            && config.operator == config.home
            && !config.external
            && current.parent() == Some(base)
            && root.parent() == Some(base)
            && root
                .file_name()
                .is_some_and(|name| install::is_verified_release_dir(root, name))
            && (root == current
                || (trial
                    && update::read(base)?
                        .armed
                        .as_deref()
                        .map(std::ffi::OsStr::new)
                        == root.file_name())),
        "Use the active Browser installation.",
    )?;
    sys::private(&home, sys::FileKind::Dir)?;
    require(
        !config.environment_id.is_empty()
            && fs::read_to_string(home.join("userdata/environment-id"))?.trim()
                == config.environment_id,
        "Original Browser identity unavailable.",
    )?;
    Ok(config)
}

fn pair(root: &Path, home: &Path, op: &str, args: &[String]) -> AppResult<()> {
    let mut rest = args;
    while let [flag, _, tail @ ..] = rest {
        require(
            op == "pair" && matches!(flag.as_str(), "--origin" | "--name"),
            "Invalid Browser pairing options.",
        )?;
        rest = tail;
    }
    require(rest.is_empty(), "Invalid Browser pairing options.")?;
    let result = Command::new(root.join("node"))
        .arg(root.join("connect/pair.mjs"))
        .args([op, "--browser"])
        .args(args)
        .env("NOSTREKA_HOME", home)
        .status()?;
    require(result.success(), "Browser pairing operation failed.")
}

pub fn run(root: &Path, cmd: &str, args: &[String]) -> AppResult<()> {
    sys::umask_private();
    let explicit = args.first().is_some_and(|s| s == "--browser-only") && cmd == "serve";
    let requested = if explicit {
        args.get(1).map(Path::new)
    } else {
        None
    };
    if explicit {
        require(args.len() <= 2, "Use serve --browser-only [HOME].")?;
    }
    let image = !in_install(root)
        && std::env::var_os("NOSTREKA_BROWSER_RUNTIME").is_some()
        && cmd != "setup";
    let base = if in_install(root) {
        root.parent().unwrap().to_owned()
    } else {
        default_base()?
    };
    require(!base.is_symlink(), "Unsafe Browser installation path.")?;
    let base = resolve_path(&base)?;
    let home = if image {
        let path = requested
            .map(Path::to_owned)
            .or_else(|| std::env::var_os("NOSTREKA_HOME").map(PathBuf::from))
            .ok_or_else(|| {
                AppError::msg("Set a dedicated NOSTREKA_HOME for this Browser image.")
            })?;
        require(
            path.is_absolute()
                && path.parent().is_some()
                && path != install::data_dir()?.join("host"),
            "Use a dedicated absolute Browser home.",
        )?;
        path
    } else {
        base.join("host")
    };
    check_home(&home, requested)?;
    if cmd == "setup" && !in_install(root) {
        return setup::install(root, &base, args);
    }
    let active;
    let (release, config) = if image {
        require(
            !home.join("userdata/server-runtime.json").exists(),
            "Use a dedicated Browser volume.",
        )?;
        if explicit {
            sys::mkdir_p_private(&home)?;
        }
        sys::private(&home, sys::FileKind::Dir)?;
        (root, None)
    } else {
        active = fs::canonicalize(base.join("ai"))
            .map_err(|_| AppError::msg("Run setup --role browser first."))?;
        let release = if in_install(root) {
            root
        } else {
            active.as_path()
        };
        (
            release,
            Some(installed(
                &base,
                release,
                matches!(cmd, "service-run" | "status"),
            )?),
        )
    };
    let argv: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match (cmd, argv.as_slice()) {
        ("setup", _) if !image => return setup::install(release, &base, args),
        ("repair", []) if !image => return setup::install(release, &base, &[]),
        ("remove", [] | ["--delete-profile"]) if !image => {
            return setup::remove(release, &base, !args.is_empty());
        }
        ("pair", _) => return pair(release, &home, "pair", args),
        ("connect", [op @ ("pair" | "unpair"), ..]) if argv.contains(&"--browser") => {
            let options: Vec<_> = args[1..]
                .iter()
                .filter(|s| *s != "--browser")
                .cloned()
                .collect();
            return pair(release, &home, op, &options);
        }
        ("service-run", []) if !image => return supervisor::run(release, &home, config),
        ("serve", _) if explicit => return supervisor::run(release, &home, config),
        ("maintenance", _) => worker::maintenance(&home, &argv)?,
        ("status", []) => {
            let mut status = runtime::status(release, &home, image)?;
            status["ready"] = json!(supervisor::ready(&home, None));
            status
        }
        ("update", [] | [_]) if !image => {
            if let Some(tag) = argv.first() {
                install::install(
                    &base,
                    install::InstallSource::Update {
                        tag: Some(tag),
                        skip: &update::read(&base)?.failed,
                    },
                    release,
                )?;
            }
            update::control(release, "now")?
        }
        ("restart", [set]) if !image => worker::restart(&base, &home, set)?,
        ("update" | "restart", _) if image => {
            json!({"accepted":false,"reason":"Managed by deployment."})
        }
        ("--help" | "-h", []) => {
            println!(
                "Usage: nostreka-ai-browser status | pair --origin URL | update [TAG] | restart TAB_SET | repair | remove [--delete-profile] | maintenance status|drain [TAB_SET]|release"
            );
            return Ok(());
        }
        _ => {
            return Err(AppError::msg(
                "Unsupported Browser command. Use nostreka-ai-browser --help.",
            ));
        }
    };
    println!("{result}");
    Ok(())
}
