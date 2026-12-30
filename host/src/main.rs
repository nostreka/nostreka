// SPDX-License-Identifier: MPL-2.0
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};

use nostreka_host::error::{AppError, AppResult};
use nostreka_host::{addon, browser, claude_sdk, connect, install, service, session, sys, update};

const HELP: &str = "\
Usage: nostreka-ai install
       nostreka-ai setup [--role agent|tet|storage|both] [--origin HTTPS_URL] [--home DIR] [--port PORT]
       nostreka-ai setup --role browser [--origin HTTPS_URL] [--name NAME] [--always-on]
       nostreka-ai-browser status | update [TAG] | restart TAB_SET | repair | remove [--delete-profile]
       nostreka-ai-browser maintenance status | drain [TAB_SET] | release
       nostreka-ai pair --origin HTTPS_URL
       nostreka-ai update [TAG]
       nostreka-ai rollback
       nostreka-ai claude-sdk
       nostreka-ai addon add DIR | list [--json] | enable NAME | disable NAME | remove NAME | logs NAME
       nostreka-ai serve [--host-only | --tet-only] PROJECT
       nostreka-ai serve --storage-only [--config STORAGE_CONFIG] [HOME]
       nostreka-ai serve --browser-only [HOME]
       nostreka-ai serve --config TET_CONFIG
       nostreka-ai restore-threads BACKUP_ROOT [TET_DIR [STORAGE_HOST_ID]]
       nostreka-ai files spaces | list | stat | get | put | mkdir | mv | rm | mcp
       nostreka-ai onedrive get | put
       nostreka-ai pulls hand-over | status
       nostreka-ai reports next | assess
       nostreka-ai settings-sync on [--use shared|local] | off | status
       nostreka-ai mcp
       nostreka-ai web [--host-only] [--port PORT]
       nostreka-ai web list | approve ID | revoke ID
       nostreka-ai connect manage --origin ORIGIN [--person]
       nostreka-ai connect pair --origin ORIGIN [--name NAME] [--host-only | --seszat | --tet CONFIG | --storage | --browser]
       nostreka-ai connect unpair [--seszat | --tet CONFIG | --browser]
       nostreka-ai connect move
       nostreka-ai connect listen --seszat
       nostreka-ai connect DIR reconcile

Use the same NOSTREKA_HOME for all commands. See HOST.md for setup.";

fn resolve_nostreka_home() -> AppResult<PathBuf> {
    let raw = match std::env::var_os("NOSTREKA_HOME") {
        Some(v) if !v.is_empty() => PathBuf::from(v),
        _ => {
            let xdg = match std::env::var_os("XDG_DATA_HOME") {
                Some(v) if !v.is_empty() => PathBuf::from(v),
                _ => sys::home_dir()?.join(".local/share"),
            };
            xdg.join("nostreka/host")
        }
    };
    let abs = if raw.is_absolute() {
        raw
    } else {
        std::env::current_dir()?.join(raw)
    };
    unsafe { std::env::set_var("NOSTREKA_HOME", &abs) };
    Ok(abs)
}

fn exec_node(root: &Path, script: &str, args: &[String]) -> AppResult<()> {
    let err = Command::new(root.join("node"))
        .arg(root.join(script))
        .args(args)
        .exec();
    Err(err.into())
}

fn finish(res: AppResult<()>, fallback: &str) -> ExitCode {
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(AppError::ExitCode(code)) => ExitCode::from(code as u8),
        Err(AppError::Message(msg)) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
        Err(AppError::Internal(_)) => {
            eprintln!("{fallback}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    let root = match sys::canonical_root() {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };

    let cmd = args.get(1).map(String::as_str).unwrap_or("");
    let rest = if args.len() > 2 { &args[2..] } else { &[] };

    if browser::selected(&root, &args[0], cmd, rest) {
        return finish(
            browser::run(&root, cmd, rest),
            "Browser service unavailable. Check the installation and user service.",
        );
    }

    if cmd == "service-run" {
        return finish(
            service::run_from_unit(&root),
            "Could not start or pair Nostreka AI. Check the installation and user service, then retry.",
        );
    }
    if cmd == "listen" {
        return finish(
            connect::listener::main(&root, rest),
            "Nostreka Connect unavailable",
        );
    }
    if cmd == "session" {
        return finish(
            session::run_session(rest, None, None, false),
            "Nostreka local service unavailable",
        );
    }
    if cmd == "update-control" && rest.len() == 1 {
        return finish(
            update::control(&root, &rest[0]).map(|value| println!("{value}")),
            "Could not read the update state.",
        );
    }
    if cmd == "rollback" && rest.is_empty() {
        return finish(
            service::run_rollback(&root),
            "Rollback failed. Check the user service and the installation, then retry.",
        );
    }
    if cmd == "setup" || cmd == "pair" {
        return finish(
            service::run_setup_or_pair(&root, &args[1..]),
            "Could not start or pair Nostreka AI. Check the installation and user service, then retry.",
        );
    }

    let home = match resolve_nostreka_home() {
        Ok(h) => h,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::FAILURE;
        }
    };

    match cmd {
        "install" if rest.is_empty() => {
            return finish(
                install::run_install_command(&root),
                "Could not install Nostreka AI.",
            );
        }
        "update" if rest.is_empty() => {
            return finish(
                install::run_update_command(&root, None),
                "Update failed. The installed release is unchanged.",
            );
        }
        "update" if rest.len() == 1 => {
            return finish(
                install::run_update_command(&root, Some(&rest[0])),
                "Update failed. The installed release is unchanged.",
            );
        }
        "claude-sdk" if rest.is_empty() => {
            return finish(
                claude_sdk::run(&home),
                "Could not install the Claude Agent SDK.",
            );
        }
        "addon" => {
            return finish(
                addon::run_cli(&root, &home, rest),
                "Nostreka add-ons unavailable",
            );
        }
        "restore-threads" if matches!(rest.len(), 1..=3) => {
            return finish(
                exec_node(&root, "tet/restore.mjs", rest),
                "Could not import conversations.",
            );
        }
        "serve" => {
            if rest.first().map(String::as_str) == Some("--storage-only") {
                let mut storage_args: Vec<String> = Vec::new();
                let mut slice = &rest[1..];
                let mut has_home = false;
                while let Some(first) = slice.first() {
                    if first == "--config" && slice.len() >= 2 {
                        storage_args.push("--config".to_string());
                        storage_args.push(slice[1].clone());
                        slice = &slice[2..];
                    } else if !has_home && !first.starts_with('-') {
                        storage_args.insert(0, first.clone());
                        has_home = true;
                        slice = &slice[1..];
                    } else {
                        break;
                    }
                }
                if !has_home {
                    storage_args.insert(0, home.to_string_lossy().into_owned());
                }
                if slice.is_empty() {
                    return finish(
                        exec_node(&root, "storage/main.mjs", &storage_args),
                        "Nostreka storage host unavailable",
                    );
                }
            }
            if rest.len() == 2 && rest[0] == "--config" {
                return finish(
                    exec_node(&root, "tet/main.mjs", &rest[1..2]),
                    "Nostreka local service unavailable",
                );
            }
            let mut options = vec!["--headless".to_string()];
            let mut slice = rest;
            if let Some(first) = slice.first()
                && (first == "--host-only" || first == "--tet-only")
            {
                options.push(first.clone());
                slice = &slice[1..];
            }
            if slice.len() == 1 && Path::new(&slice[0]).is_dir() {
                options.push(home.to_string_lossy().into_owned());
                options.push(root.join("seszat").to_string_lossy().into_owned());
                options.push(slice[0].clone());
                return finish(
                    session::run_session(&options, None, None, false),
                    "Nostreka local service unavailable",
                );
            }
        }
        "files" => {
            return finish(
                exec_node(&root, "storage/files-cli.mjs", rest),
                "Nostreka Space files unavailable",
            );
        }
        "settings-sync" => {
            return finish(
                exec_node(&root, "connect/settings-sync.mjs", rest),
                "Nostreka settings sync unavailable",
            );
        }
        "onedrive" => {
            return finish(
                exec_node(&root, "storage/onedrive-cli.mjs", rest),
                "Nostreka OneDrive transfers unavailable",
            );
        }
        "pulls" => {
            return finish(
                exec_node(&root, "storage/pulls-cli.mjs", rest),
                "Nostreka pull requests unavailable",
            );
        }
        "reports" => {
            return finish(
                exec_node(&root, "storage/reports-cli.mjs", rest),
                "Nostreka reports unavailable",
            );
        }
        "mcp" if rest.is_empty() => {
            return finish(
                exec_node(&root, "storage/files-cli.mjs", &["mcp".to_string()]),
                "Nostreka MCP server unavailable",
            );
        }
        "web" => {
            return finish(
                exec_node(&root, "web/main.mjs", rest),
                "Nostreka web service unavailable",
            );
        }
        "connect" => {
            if rest.first().map(String::as_str) == Some("manage") {
                return finish(
                    exec_node(&root, "connect/manage.mjs", &rest[1..]),
                    "Nostreka Connect unavailable",
                );
            }
            if matches!(
                rest.first().map(String::as_str),
                Some("pair") | Some("unpair")
            ) {
                return finish(
                    exec_node(&root, "connect/pair.mjs", rest),
                    "Nostreka Connect unavailable",
                );
            }
            if rest.len() == 1 && rest[0] == "move" {
                return finish(
                    exec_node(&root, "connect/move.mjs", &[]),
                    "Nostreka Connect unavailable",
                );
            }
            if rest.len() == 2 && rest[0] == "listen" && rest[1] == "--seszat" {
                let listener_args =
                    vec![home.to_string_lossy().into_owned(), "--seszat".to_string()];
                return finish(
                    connect::listener::main(&root, &listener_args),
                    "Nostreka Connect unavailable",
                );
            }
            return finish(
                exec_node(&root, "connect/owner.mjs", rest),
                "Nostreka Connect unavailable",
            );
        }
        _ => {}
    }

    println!("{HELP}");
    if cmd == "--help" || cmd == "-h" {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(2)
    }
}
