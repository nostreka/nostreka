// SPDX-License-Identifier: MPL-2.0
use std::fs;
use std::path::Path;
use std::process::Command;

use nostreka_host::sys;

// Keep package copies beside Cargo outputs, even on hosts with a small shared /tmp.
pub fn temp_dir(prefix: &str) -> sys::TempDir {
    sys::create_temp_dir(Path::new(env!("CARGO_TARGET_TMPDIR")), prefix).unwrap()
}

pub fn copy_binary(src: &Path, dst: &Path) {
    let option = if cfg!(target_os = "macos") {
        "-c"
    } else {
        "--reflink=auto"
    };
    if !Command::new("cp")
        .arg(option)
        .arg(src)
        .arg(dst)
        .status()
        .is_ok_and(|status| status.success())
    {
        fs::copy(src, dst).unwrap();
    }
}
