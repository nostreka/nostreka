// SPDX-License-Identifier: MPL-2.0
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::process::Command;

use nostreka_host::{install, sys};
use serde_json::{Value, json};

/// Catches the general launcher, changed XDG defaults or inherited home sending
/// Browser pairing and emergency operations to the co-installed AI service.
#[test]
fn isolated_browser_cli() {
    let tmp = sys::create_temp_dir(&std::env::temp_dir(), "browser-cli-").unwrap();
    let dir = tmp.path().canonicalize().unwrap();
    let other = dir.join("nostreka");
    let base = dir.join("nostreka-browser");
    let home = base.join("host");
    let source = base.join("source");
    let bin = dir.join("bin");
    for path in [&other, &home, &base, &source, &bin] {
        fs::create_dir_all(path).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let unchanged = [
        other.join("hosting.json"),
        other.join("operator"),
        bin.join("nostreka-ai"),
        bin.join("ntsk"),
    ];
    for path in &unchanged {
        fs::write(path, "existing").unwrap();
    }
    fs::create_dir(home.join("userdata")).unwrap();
    fs::write(home.join("userdata/environment-id"), "browser-id").unwrap();
    fs::write(
        base.join("hosting.json"),
        json!({"role":"browser","home":home,"operator":home,"project":home,
        "port":0,"environmentId":"browser-id"})
        .to_string(),
    )
    .unwrap();
    fs::write(
        source.join("release.json"),
        r#"{"key":"fixture","build":42}"#,
    )
    .unwrap();
    fs::write(source.join("inputs.sha256"), "app").unwrap();
    fs::copy(
        env!("CARGO_BIN_EXE_nostreka-ai"),
        source.join("nostreka-ai"),
    )
    .unwrap();
    fs::write(
        source.join("node"),
        "#!/bin/sh\nprintf '%s\\n' \"$NOSTREKA_HOME\" \"$2\" \"$3\"\n",
    )
    .unwrap();
    fs::set_permissions(source.join("node"), fs::Permissions::from_mode(0o700)).unwrap();
    let name = format!("ai-{}", &install::digest(&source).unwrap()[..16]);
    fs::rename(&source, base.join(&name)).unwrap();
    symlink(name, base.join("ai")).unwrap();
    let launcher = bin.join("nostreka-ai-browser");
    symlink(base.join("ai/nostreka-ai"), &launcher).unwrap();
    let command = |exe: &std::path::Path| {
        let mut cmd = Command::new(exe);
        cmd.env_clear()
            .env("HOME", &dir)
            .env("XDG_DATA_HOME", &dir)
            .env("NOSTREKA_BIN_DIR", &bin);
        cmd
    };
    let general = std::path::Path::new(env!("CARGO_BIN_EXE_nostreka-ai"));
    let pair = [
        "connect",
        "pair",
        "--browser",
        "--origin",
        "https://example.test",
    ];
    for exe in [general, &launcher] {
        let reply = command(exe).args(pair).output().unwrap();
        assert!(reply.status.success(), "{:?}", reply);
        assert_eq!(
            String::from_utf8(reply.stdout).unwrap(),
            format!("{}\npair\n--browser\n", home.display())
        );
        let wrong = command(exe)
            .env("NOSTREKA_HOME", other.join("host"))
            .args(pair)
            .output()
            .unwrap();
        assert!(!wrong.status.success());
        assert!(String::from_utf8_lossy(&wrong.stderr).contains("Conflicting Browser home"));
    }
    let status = command(&launcher)
        .env("XDG_DATA_HOME", &other)
        .arg("status")
        .output()
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&status.stdout).unwrap()["ai"]["running"],
        42
    );
    assert!(
        !command(&launcher)
            .args(["connect", "manage"])
            .output()
            .unwrap()
            .status
            .success()
    );
    assert!(
        !command(&launcher)
            .args(["setup", "--role", "agent"])
            .output()
            .unwrap()
            .status
            .success()
    );
    assert!(!other.join("host").exists());
    for path in unchanged {
        assert_eq!(fs::read_to_string(path).unwrap(), "existing");
    }
}
