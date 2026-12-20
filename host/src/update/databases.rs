// SPDX-License-Identifier: MPL-2.0
//! The databases an update attempt can change. The known-good supervisor copies
//! them before the first attempt of an armed release and restores them when it
//! gives up on that release. Copies exist only while a release is armed.

use std::ffi::OsStr;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::Connection;
use rusqlite::backup::Backup;

use crate::error::{AppError, AppResult};
use crate::install;
use crate::service::open_sqlite_ro;
use crate::session::ManagedConfig;
use crate::sys;

/// A copy is complete once it carries this suffix. An interrupted copy keeps `.tmp`.
const COPY: &str = ".update-copy";
const PARTIAL: &str = ".update-copy.tmp";
/// Room left beyond the copy and the migration's growth, each the size of the database and its WAL.
const HEADROOM: u64 = 1 << 30;

pub(super) struct Databases {
    /// The engine database, copied only before a release that migrates it.
    engine: PathBuf,
    /// The engine's ownership lock. While it is held, no engine or command can migrate.
    owner: PathBuf,
    /// Tet, Tasks and library caches, copied before every armed release. Never the
    /// Connect directory (`*.fleet.sqlite`), whose restore would undo revocations.
    small: [PathBuf; 4],
    /// Tet's ownership lock, which also keeps its Tasks ledger stopped.
    tet: PathBuf,
}

impl Databases {
    pub(super) fn of(config: &ManagedConfig) -> Self {
        let userdata = Path::new(&config.home).join("userdata");
        let secrets = Path::new(&config.operator).join("userdata/secrets");
        let tet = userdata.join("secrets/tet");
        Self {
            engine: userdata.join("state.sqlite"),
            owner: userdata.join("server-owner.sqlite"),
            small: [
                tet.join("tet.sqlite"),
                tet.join("tasks/tasks.db"),
                secrets.join("synced-library-cache.sqlite"),
                secrets.join("standalone-library.sqlite"),
            ],
            tet: tet.join("tet.sqlite.lock"),
        }
    }

    /// Whether `release` migrates the engine database: the migration head in its
    /// `release.json` is higher than any migration the database records.
    pub(super) fn migrates(&self, release: &Path) -> AppResult<bool> {
        self.compare(release, false)
    }

    /// `migrates`, with `live` when the engine may be running.
    fn compare(&self, release: &Path, live: bool) -> AppResult<bool> {
        let head = install::metadata(release)?
            .and_then(|m| m.migration_head)
            .unwrap_or(0);
        Ok(head > recorded_head(&self.engine, live)?)
    }

    /// Fails when `release` migrates the engine database and the free space next to
    /// it does not cover twice the database and its WAL plus 1 GiB.
    pub(super) fn check_room(&self, release: &Path) -> AppResult<()> {
        if !self.compare(release, true)? {
            return Ok(());
        }
        let size = len(&self.engine)? + len(&suffixed(&self.engine, "-wal"))?;
        let needed = 2 * size + HEADROOM;
        let free = sys::free_bytes(parent(&self.engine)?)?;
        if free < needed {
            return Err(AppError::msg(format!(
                "its migration needs {} free next to {}, {} available",
                gib(needed),
                self.engine.display(),
                gib(free)
            )));
        }
        Ok(())
    }

    /// Copy each database that has no copy yet, the engine database only when `engine`.
    /// Copies made before an earlier attempt still hold the known-good state.
    pub(super) fn copy(&self, engine: bool) -> AppResult<()> {
        let engine = engine && self.engine.exists();
        let _owner = if engine { hold(&self.owner)? } else { None };
        let _tet = hold_existing(&self.tet)?;
        if engine && !suffixed(&self.engine, COPY).exists() {
            eprintln!("Copying {} before its migration.", self.engine.display());
            copy_one(&self.engine)?;
        }
        self.small.iter().try_for_each(|path| copy_one(path))
    }

    /// Put every copy back in place of its database.
    pub(super) fn restore(&self) -> AppResult<()> {
        let engine = suffixed(&self.engine, COPY).exists();
        let _owner = if engine { hold(&self.owner)? } else { None };
        let _tet = hold_existing(&self.tet)?;
        self.all().try_for_each(|path| restore_one(path))
    }

    /// Fails while an engine or Tet still holds its ownership lock.
    pub(super) fn idle(&self) -> AppResult<()> {
        hold_existing(&self.owner)?;
        hold_existing(&self.tet)?;
        Ok(())
    }

    /// Delete every copy, after a confirmation or when no release is armed.
    pub(super) fn discard(&self) -> AppResult<()> {
        for path in self.all() {
            remove_sqlite(&suffixed(path, PARTIAL))?;
            remove(&suffixed(path, COPY))?;
        }
        Ok(())
    }

    fn all(&self) -> impl Iterator<Item = &PathBuf> {
        std::iter::once(&self.engine).chain(&self.small)
    }
}

fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn parent(path: &Path) -> AppResult<&Path> {
    path.parent()
        .ok_or_else(|| AppError::internal("Missing database directory"))
}

fn len(path: &Path) -> AppResult<u64> {
    match fs::metadata(path) {
        Ok(meta) => Ok(meta.len()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(err) => Err(err.into()),
    }
}

fn gib(bytes: u64) -> String {
    format!("{:.1} GiB", bytes as f64 / (1u64 << 30) as f64)
}

fn remove(path: &Path) -> AppResult<()> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(err.into()),
        _ => Ok(()),
    }
}

fn remove_sqlite(path: &Path) -> AppResult<()> {
    remove(path)?;
    ["-wal", "-shm", "-journal"]
        .iter()
        .try_for_each(|suffix| remove(&suffixed(path, suffix)))
}

fn sync_parent(path: &Path) -> AppResult<()> {
    Ok(File::open(parent(path)?)?.sync_all()?)
}

/// An idle database without a journal opens immutable, as in setup's identity check.
fn open(path: &Path) -> AppResult<Connection> {
    let cold = !suffixed(path, "-wal").exists() && !suffixed(path, "-journal").exists();
    Ok(open_sqlite_ro(path, cold)?)
}

/// The highest migration the engine database records, or 0 before its first migration.
fn recorded_head(engine: &Path, live: bool) -> AppResult<u64> {
    if !engine.exists() {
        return Ok(0);
    }
    let db = if live {
        // The engine may be writing: no immutable snapshot, and wait briefly for its locks.
        let db = open_sqlite_ro(engine, false)?;
        db.busy_timeout(Duration::from_secs(2))?;
        db
    } else {
        open(engine)?
    };
    let table: i64 = db.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = 'effect_sql_migrations'",
        [],
        |row| row.get(0),
    )?;
    if table == 0 {
        return Ok(0);
    }
    let head: Option<i64> = db.query_row(
        "SELECT max(migration_id) FROM effect_sql_migrations",
        [],
        |row| row.get(0),
    )?;
    Ok(head.unwrap_or(0).max(0) as u64)
}

/// Take an owner's lock the way the owner does, so it cannot start meanwhile.
fn hold(lock: &Path) -> AppResult<Option<Connection>> {
    let db = Connection::open(lock)?;
    db.busy_timeout(Duration::from_secs(10))?;
    db.execute_batch("BEGIN EXCLUSIVE").map_err(|_| {
        AppError::msg(format!(
            "{} is held by a running process.",
            lock.file_name()
                .and_then(OsStr::to_str)
                .unwrap_or("A database owner")
        ))
    })?;
    Ok(Some(db))
}

fn hold_existing(lock: &Path) -> AppResult<Option<Connection>> {
    if !lock.exists() {
        return Ok(None);
    }
    hold(lock)
}

/// SQLite's online backup to a temporary file next to the database, synced and
/// renamed into place, so only a complete copy ever carries the final name.
fn copy_one(path: &Path) -> AppResult<()> {
    let done = suffixed(path, COPY);
    if !path.exists() || done.exists() {
        return Ok(());
    }
    let partial = suffixed(path, PARTIAL);
    remove_sqlite(&partial)?;
    {
        let source = open(path)?;
        let mut target = Connection::open(&partial)?;
        Backup::new(&source, &mut target)?.run_to_completion(4096, Duration::ZERO, None)?;
    }
    File::open(&partial)?.sync_all()?;
    fs::rename(&partial, &done)?;
    sync_parent(path)
}

/// Remove the failed release's journal files first, so they never apply to the copy.
fn restore_one(path: &Path) -> AppResult<()> {
    let done = suffixed(path, COPY);
    if !done.exists() {
        return Ok(());
    }
    for suffix in ["-wal", "-shm", "-journal"] {
        remove(&suffixed(path, suffix))?;
    }
    fs::rename(&done, path)?;
    sync_parent(path)
}
