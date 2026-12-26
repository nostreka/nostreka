// SPDX-License-Identifier: MPL-2.0
use std::ffi::{CString, OsStr};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};

type HmacSha256 = Hmac<Sha256>;

static STOPPING: AtomicBool = AtomicBool::new(false);
static WAKEUP_WRITE_FD: AtomicI32 = AtomicI32::new(-1);

extern "C" fn handle_stop_signal(_sig: libc::c_int) {
    STOPPING.store(true, Ordering::SeqCst);
    let fd = WAKEUP_WRITE_FD.load(Ordering::SeqCst);
    if fd >= 0 {
        let byte: u8 = 1;
        unsafe {
            let _ = libc::write(fd, (&byte as *const u8).cast(), 1);
        }
    }
}

pub fn is_stopping() -> bool {
    STOPPING.load(Ordering::SeqCst)
}

/// Whether a `SignalWakeup` turns a stop signal into a graceful stop.
pub fn stop_handler_installed() -> bool {
    WAKEUP_WRITE_FD.load(Ordering::SeqCst) >= 0
}

pub struct SignalWakeup {
    read_fd: OwnedFd,
    _write_fd: OwnedFd,
}

impl SignalWakeup {
    pub fn install() -> io::Result<Self> {
        let mut fds = [0 as libc::c_int; 2];
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };
        set_nonblock_and_cloexec(read_fd.as_raw_fd())?;
        set_nonblock_and_cloexec(write_fd.as_raw_fd())?;

        STOPPING.store(false, Ordering::SeqCst);
        WAKEUP_WRITE_FD.store(write_fd.as_raw_fd(), Ordering::SeqCst);

        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = handle_stop_signal as *const () as usize;
            libc::sigemptyset(&mut action.sa_mask);
            action.sa_flags = 0;
            for sig in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
                if libc::sigaction(sig, &action, std::ptr::null_mut()) != 0 {
                    return Err(io::Error::last_os_error());
                }
            }
        }
        Ok(Self {
            read_fd,
            _write_fd: write_fd,
        })
    }

    pub fn raw_fd(&self) -> RawFd {
        self.read_fd.as_raw_fd()
    }
}

impl Drop for SignalWakeup {
    fn drop(&mut self) {
        WAKEUP_WRITE_FD.store(-1, Ordering::SeqCst);
    }
}

fn set_nonblock_and_cloexec(fd: RawFd) -> io::Result<()> {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(io::Error::last_os_error());
        }
        let fdflags = libc::fcntl(fd, libc::F_GETFD);
        if fdflags < 0 || libc::fcntl(fd, libc::F_SETFD, fdflags | libc::FD_CLOEXEC) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn clear_cloexec(fd: RawFd) -> io::Result<()> {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags < 0 {
            return Err(io::Error::last_os_error());
        }
        if libc::fcntl(fd, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// Report an operator-facing error on stderr and in the system log, since
/// LaunchAgents and browser sessions may discard stderr.
pub fn log_error(message: &str) {
    eprintln!("{message}");
    if let Ok(message) = CString::new(message) {
        unsafe { libc::syslog(libc::LOG_ERR, c"%s".as_ptr(), message.as_ptr()) };
    }
}

pub fn umask_private() {
    unsafe {
        libc::umask(0o077);
    }
}

pub fn getuid() -> u32 {
    unsafe { libc::getuid() }
}

pub fn getpid() -> u32 {
    std::process::id()
}

pub fn is_tty(fd: RawFd) -> bool {
    unsafe { libc::isatty(fd) != 0 }
}

pub fn kill_exists(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    let rc = unsafe { libc::kill(pid, 0) };
    if rc == 0 {
        true
    } else {
        io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

pub fn kill_group_exists(pgid: i32) -> bool {
    if pgid <= 0 {
        return false;
    }
    let rc = unsafe { libc::kill(-pgid, 0) };
    if rc == 0 {
        true
    } else {
        io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

/// Process start time used to distinguish a live process from a recycled PID.
#[cfg(target_os = "linux")]
pub fn process_start_time(pid: i32) -> Option<u64> {
    if pid <= 0 {
        return None;
    }
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let after_comm = stat.rsplit_once(')')?.1;
    // Field 3 (state) is index 0 after ')'; field 22 (starttime) is index 19.
    after_comm.split_ascii_whitespace().nth(19)?.parse().ok()
}

/// Process start time used to distinguish a live process from a recycled PID.
#[cfg(target_os = "macos")]
pub fn process_start_time(pid: i32) -> Option<u64> {
    if pid <= 0 {
        return None;
    }
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let rc = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast(),
            size,
        )
    };
    if rc != size {
        return None;
    }
    Some(
        info.pbi_start_tvsec
            .saturating_mul(1_000_000)
            .saturating_add(info.pbi_start_tvusec),
    )
}

/// Startup can scan the entire event history before writing the first index page.
#[cfg(target_os = "linux")]
pub fn process_bytes_read(pid: i32) -> Option<u64> {
    fs::read_to_string(format!("/proc/{pid}/io"))
        .ok()?
        .lines()
        .find_map(|line| line.strip_prefix("rchar: ")?.parse().ok())
}

#[cfg(target_os = "macos")]
pub fn process_bytes_read(pid: i32) -> Option<u64> {
    let mut usage: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
    let rc = unsafe {
        libc::proc_pid_rusage(
            pid,
            libc::RUSAGE_INFO_V2,
            (&mut usage as *mut libc::rusage_info_v2).cast(),
        )
    };
    (rc == 0).then_some(usage.ri_diskio_bytesread)
}

pub fn pipe_cloexec() -> io::Result<(File, File)> {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let read = unsafe { File::from_raw_fd(fds[0]) };
    let write = unsafe { File::from_raw_fd(fds[1]) };
    for fd in [read.as_raw_fd(), write.as_raw_fd()] {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags < 0 || libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok((read, write))
}

pub fn home_dir() -> AppResult<PathBuf> {
    if let Some(home) = std::env::var_os("HOME")
        && !home.is_empty()
    {
        return Ok(PathBuf::from(home));
    }
    Err(AppError::msg("HOME is not set"))
}

pub fn current_platform() -> Option<&'static str> {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some("linux-x64")
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("darwin-arm64")
    }
    #[cfg(not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64")
    )))]
    {
        None
    }
}

pub fn canonical_exe() -> AppResult<PathBuf> {
    let exe = std::env::current_exe()?;
    Ok(fs::canonicalize(exe)?)
}

pub fn canonical_root() -> AppResult<PathBuf> {
    release_root(&canonical_exe()?)
        .map(Path::to_path_buf)
        .ok_or_else(|| AppError::internal("Cannot determine executable directory"))
}

/// The release directory of `exe`. On macOS the executable sits in an app bundle there.
fn release_root(exe: &Path) -> Option<&Path> {
    let dir = exe.parent()?;
    if dir.ends_with("Nostreka AI.app/Contents/MacOS") {
        dir.ancestors().nth(3)
    } else {
        Some(dir)
    }
}

pub fn open_no_follow(path: &Path, flags: libc::c_int, mode: libc::mode_t) -> io::Result<File> {
    let cpath = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"))?;
    let fd = unsafe {
        libc::open(
            cpath.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            mode as libc::c_uint,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

pub fn flock(fd: RawFd, operation: libc::c_int) -> io::Result<()> {
    loop {
        if unsafe { libc::flock(fd, operation) } == 0 {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        return Err(err);
    }
}

pub fn flock_ex(fd: RawFd) -> io::Result<()> {
    flock(fd, libc::LOCK_EX)
}

pub fn flock_ex_nb(fd: RawFd) -> io::Result<()> {
    flock(fd, libc::LOCK_EX | libc::LOCK_NB)
}

pub fn flock_sh(fd: RawFd) -> io::Result<()> {
    flock(fd, libc::LOCK_SH)
}

#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum FileKind {
    Dir,
    Regular,
    Socket,
}

pub fn private(path: &Path, kind: FileKind) -> AppResult<()> {
    let meta = fs::symlink_metadata(path)?;
    let ft = meta.file_type();
    let kind_ok = match kind {
        FileKind::Dir => ft.is_dir(),
        FileKind::Regular => ft.is_file(),
        FileKind::Socket => ft.is_socket(),
    };
    if meta.uid() != getuid() || (meta.mode() & 0o077) != 0 || !kind_ok {
        return Err(AppError::msg("Unsafe local service path"));
    }
    Ok(())
}

pub fn same_stat(fd: RawFd, path: &Path) -> io::Result<bool> {
    let mut fd_stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut fd_stat) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let meta = fs::symlink_metadata(path)?;
    Ok(fd_stat.st_dev as u64 == meta.dev() && fd_stat.st_ino as u64 == meta.ino())
}

pub fn is_executable(path: &Path) -> bool {
    let Ok(cpath) = CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    unsafe { libc::access(cpath.as_ptr(), libc::X_OK) == 0 }
}

pub fn client_pipe(fd: RawFd, attach_only: bool) -> bool {
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return false;
    }
    let file_type = st.st_mode & libc::S_IFMT;
    if file_type == libc::S_IFIFO {
        return true;
    }
    // Node's spawn uses unnamed Unix socketpairs for piped stdio.
    if attach_only && file_type == libc::S_IFSOCK {
        let mut sock_type: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
        if unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_TYPE,
                (&mut sock_type as *mut libc::c_int).cast(),
                &mut len,
            )
        } != 0
            || sock_type != libc::SOCK_STREAM
        {
            return false;
        }
        return is_unnamed_unix_addr(fd, false) && is_unnamed_unix_addr(fd, true);
    }
    false
}

fn is_unnamed_unix_addr(fd: RawFd, peer: bool) -> bool {
    let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
    let rc = unsafe {
        if peer {
            libc::getpeername(fd, (&mut addr as *mut libc::sockaddr_un).cast(), &mut len)
        } else {
            libc::getsockname(fd, (&mut addr as *mut libc::sockaddr_un).cast(), &mut len)
        }
    };
    if rc != 0 || addr.sun_family as libc::c_int != libc::AF_UNIX {
        return false;
    }
    let path_offset = std::mem::offset_of!(libc::sockaddr_un, sun_path);
    (len as usize) <= path_offset || addr.sun_path[0] == 0
}

pub struct ProcessExit {
    fd: OwnedFd,
}

impl ProcessExit {
    #[cfg(target_os = "linux")]
    pub fn open(pid: i32) -> io::Result<Self> {
        let fd =
            unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0 as libc::c_uint) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            fd: unsafe { OwnedFd::from_raw_fd(fd as RawFd) },
        })
    }

    #[cfg(target_os = "macos")]
    pub fn open(pid: i32) -> io::Result<Self> {
        let kq = unsafe { libc::kqueue() };
        if kq < 0 {
            return Err(io::Error::last_os_error());
        }
        let fd = unsafe { OwnedFd::from_raw_fd(kq) };
        unsafe {
            let flags = libc::fcntl(fd.as_raw_fd(), libc::F_GETFD);
            if flags < 0 || libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        let ev = libc::kevent {
            ident: pid as usize,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD,
            fflags: libc::NOTE_EXIT,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        let rc = unsafe {
            libc::kevent(
                fd.as_raw_fd(),
                &ev,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        };
        if rc < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { fd })
    }

    pub fn raw_fd(&self) -> RawFd {
        self.fd.as_raw_fd()
    }
}

/// Poll a list of file descriptors for readability (or HUP/ERR).
/// `timeout_ms`: `Some(ms)` or `None` for infinite wait.
/// Returns a bool vec matching `fds` indicating which descriptors are ready.
pub fn poll_fds(fds: &[RawFd], timeout_ms: Option<i32>) -> io::Result<Vec<bool>> {
    let mut pfds: Vec<libc::pollfd> = fds
        .iter()
        .map(|&fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        })
        .collect();
    let timeout = timeout_ms.unwrap_or(-1);
    let rc = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as libc::nfds_t, timeout) };
    if rc < 0 {
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::Interrupted {
            return Ok(vec![false; fds.len()]);
        }
        return Err(err);
    }
    Ok(pfds.iter().map(|p| p.revents != 0).collect())
}

pub fn any_ready(fds: &[RawFd]) -> io::Result<bool> {
    Ok(poll_fds(fds, Some(0))?.into_iter().any(|r| r))
}

#[cfg(target_os = "linux")]
pub fn unix_peer_pid(stream: &UnixStream) -> io::Result<i32> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(cred.pid)
}

#[cfg(target_os = "macos")]
pub fn unix_peer_pid(stream: &UnixStream) -> io::Result<i32> {
    const SOL_LOCAL: libc::c_int = 0;
    const LOCAL_PEERPID: libc::c_int = 2;
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            SOL_LOCAL,
            LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(pid)
}

pub fn random_bytes(buf: &mut [u8]) -> AppResult<()> {
    getrandom::fill(buf).map_err(|e| AppError::internal(format!("random failed: {e}")))
}

pub fn token_hex(num_bytes: usize) -> AppResult<String> {
    let mut bytes = vec![0u8; num_bytes];
    random_bytes(&mut bytes)?;
    Ok(hex_encode(&bytes))
}

pub fn token_urlsafe(num_bytes: usize) -> AppResult<String> {
    let mut bytes = vec![0u8; num_bytes];
    random_bytes(&mut bytes)?;
    Ok(base64url_encode(&bytes))
}

pub fn uuid_v4() -> AppResult<String> {
    let mut b = [0u8; 16];
    random_bytes(&mut b)?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
        b[6],
        b[7],
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    ))
}

pub fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3f) as usize] as char);
        }
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex_encode(&hasher.finalize())
}

pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

pub fn hmac_sha256_hex(secret: &[u8], message: &[u8]) -> AppResult<String> {
    let mut mac =
        HmacSha256::new_from_slice(secret).map_err(|_| AppError::internal("Invalid HMAC key"))?;
    mac.update(message);
    Ok(hex_encode(&mac.finalize().into_bytes()))
}

pub fn hmac_verify_hex(secret: &[u8], message: &[u8], expected_hex: &[u8]) -> bool {
    let Ok(expected_str) = std::str::from_utf8(expected_hex) else {
        return false;
    };
    let Ok(expected_bytes) = hex_decode(expected_str) else {
        return false;
    };
    let Ok(mut mac) = HmacSha256::new_from_slice(secret) else {
        return false;
    };
    mac.update(message);
    mac.verify_slice(&expected_bytes).is_ok()
}

fn hex_decode(s: &str) -> Result<Vec<u8>, ()> {
    if !s.len().is_multiple_of(2) {
        return Err(());
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Result<u8, ()> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(()),
    }
}

pub fn write_state_atomic(path: &Path, data: &serde_json::Value) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::internal("Missing parent directory"))?;
    let bytes = serde_json::to_vec(data)?;
    write_bytes_atomic(parent, path, &bytes)
}

pub fn write_bytes_atomic(parent: &Path, path: &Path, bytes: &[u8]) -> AppResult<()> {
    let suffix = token_hex(8)?;
    let temp = parent.join(format!(".tmp-{suffix}"));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&temp)?;
    if let Err(err) = file.write_all(bytes).and_then(|()| file.flush()) {
        drop(file);
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    drop(file);
    if let Err(err) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(err.into());
    }
    Ok(())
}

pub fn create_temp_dir(parent: &Path, prefix: &str) -> AppResult<TempDir> {
    for _ in 0..16 {
        let suffix = token_hex(8)?;
        let path = parent.join(format!("{prefix}{suffix}"));
        let cpath = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| AppError::internal("NUL in path"))?;
        let rc = unsafe { libc::mkdir(cpath.as_ptr(), 0o700) };
        if rc == 0 {
            return Ok(TempDir { path });
        }
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::AlreadyExists {
            return Err(err.into());
        }
    }
    Err(AppError::internal("Failed to create temporary directory"))
}

pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub fn terminate_child(child: &mut Option<Child>) {
    let Some(mut proc) = child.take() else {
        return;
    };
    if matches!(proc.try_wait(), Ok(Some(_))) {
        return;
    }
    let pid = proc.id() as libc::pid_t;
    unsafe {
        libc::kill(pid, libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        match proc.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => return,
        }
    }
    let _ = proc.kill();
    let _ = proc.wait();
}

/// Bytes available to this user on the filesystem holding `path`.
pub fn free_bytes(path: &Path) -> io::Result<u64> {
    let cpath = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(stat.f_bavail as u64 * stat.f_frsize as u64)
}

/// Send SIGTERM to every child at once, wait up to `grace` for all of them and
/// kill the rest.
pub fn terminate_children(children: &mut [&mut Option<Child>], grace: Duration) {
    // A reaped child's PID may already belong to another process.
    let mut running: Vec<Child> = children
        .iter_mut()
        .filter_map(|child| child.take())
        .filter_map(|mut proc| matches!(proc.try_wait(), Ok(None)).then_some(proc))
        .collect();
    for proc in &running {
        unsafe {
            libc::kill(proc.id() as libc::pid_t, libc::SIGTERM);
        }
    }
    let deadline = Instant::now() + grace;
    while !running.is_empty() && Instant::now() < deadline {
        running.retain_mut(|proc| matches!(proc.try_wait(), Ok(None)));
        std::thread::sleep(Duration::from_millis(50));
    }
    for mut proc in running {
        let _ = proc.kill();
        let _ = proc.wait();
    }
}

pub fn now_epoch_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Parse an ISO-8601 / RFC 3339 timestamp with `Z` or `±HH:MM` offset into Unix epoch seconds.
pub fn parse_iso8601_epoch(input: &str) -> AppResult<f64> {
    let s = input.trim();
    let bytes = s.as_bytes();
    // Minimum: YYYY-MM-DDTHH:MM:SSZ (20 chars)
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return Err(AppError::internal("Invalid timestamp"));
    }
    let year: i64 = s[0..4]
        .parse()
        .map_err(|_| AppError::internal("Invalid year"))?;
    let month: u32 = s[5..7]
        .parse()
        .map_err(|_| AppError::internal("Invalid month"))?;
    let day: u32 = s[8..10]
        .parse()
        .map_err(|_| AppError::internal("Invalid day"))?;
    let hour: u32 = s[11..13]
        .parse()
        .map_err(|_| AppError::internal("Invalid hour"))?;
    let minute: u32 = s[14..16]
        .parse()
        .map_err(|_| AppError::internal("Invalid minute"))?;
    let second: u32 = s[17..19]
        .parse()
        .map_err(|_| AppError::internal("Invalid second"))?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return Err(AppError::internal("Timestamp component out of range"));
    }

    let mut idx = 19;
    let mut frac = 0.0f64;
    if idx < bytes.len() && bytes[idx] == b'.' {
        idx += 1;
        let start = idx;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx == start {
            return Err(AppError::internal("Invalid fractional seconds"));
        }
        let frac_str = format!("0.{}", &s[start..idx]);
        frac = frac_str
            .parse()
            .map_err(|_| AppError::internal("Invalid fractional seconds"))?;
    }

    let offset_secs: i64 = if idx < bytes.len() && (bytes[idx] == b'Z' || bytes[idx] == b'z') {
        if idx + 1 != bytes.len() {
            return Err(AppError::internal("Trailing characters in timestamp"));
        }
        0
    } else if idx + 6 == bytes.len()
        && (bytes[idx] == b'+' || bytes[idx] == b'-')
        && bytes[idx + 3] == b':'
    {
        let sign: i64 = if bytes[idx] == b'+' { 1 } else { -1 };
        let oh: i64 = s[idx + 1..idx + 3]
            .parse()
            .map_err(|_| AppError::internal("Invalid offset hour"))?;
        let om: i64 = s[idx + 4..idx + 6]
            .parse()
            .map_err(|_| AppError::internal("Invalid offset minute"))?;
        if oh > 23 || om > 59 {
            return Err(AppError::internal("Offset out of range"));
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return Err(AppError::internal(
            "Missing or invalid timezone in timestamp",
        ));
    };

    let days = days_from_civil(year, month, day);
    let secs =
        days * 86_400 + (hour as i64) * 3600 + (minute as i64) * 60 + (second as i64) - offset_secs;
    Ok(secs as f64 + frac)
}

/// Howard Hinnant's civil-from-epoch-days inverse (1970-01-01 == 0).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

pub fn mkdir_p_private(path: &Path) -> io::Result<()> {
    if path.exists() {
        return Ok(());
    }
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
        && !parent.exists()
    {
        mkdir_p_private(parent)?;
    }
    let cpath = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "NUL in path"))?;
    let rc = unsafe { libc::mkdir(cpath.as_ptr(), 0o700) };
    if rc != 0 {
        let err = io::Error::last_os_error();
        if err.kind() != io::ErrorKind::AlreadyExists {
            return Err(err);
        }
    }
    Ok(())
}

pub fn path_bytes(path: &Path) -> &[u8] {
    OsStr::as_bytes(path.as_os_str())
}

pub fn copy_tree(src: &Path, dst: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(src)?;
    if meta.file_type().is_symlink() {
        let target = fs::read_link(src)?;
        std::os::unix::fs::symlink(&target, dst)?;
        return Ok(());
    }
    if meta.is_dir() {
        fs::create_dir(dst)?;
        fs::set_permissions(dst, meta.permissions())?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            copy_tree(&entry.path(), &dst.join(entry.file_name()))?;
        }
        return Ok(());
    }
    fs::copy(src, dst)?;
    fs::set_permissions(dst, meta.permissions())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_root_is_outside_the_app_bundle() {
        let root = Path::new("/data/ai-0123456789abcdef");
        for exe in ["nostreka-ai", "Nostreka AI.app/Contents/MacOS/nostreka-ai"] {
            assert_eq!(release_root(&root.join(exe)), Some(root));
        }
    }

    #[test]
    fn parses_iso8601_utc_and_offset() {
        assert_eq!(parse_iso8601_epoch("1970-01-01T00:00:00Z").unwrap(), 0.0);
        assert_eq!(
            parse_iso8601_epoch("2026-12-17T08:20:59.5Z").unwrap(),
            1797495659.5
        );
        assert_eq!(
            parse_iso8601_epoch("2026-12-17T10:20:59+02:00").unwrap(),
            1797495659.0
        );
    }

    #[test]
    fn hmac_roundtrip_and_rejects_mismatch() {
        let secret = b"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let proof = hmac_sha256_hex(secret, b"t3-desktop-readiness:abc").unwrap();
        assert!(hmac_verify_hex(
            secret,
            b"t3-desktop-readiness:abc",
            proof.as_bytes()
        ));
        assert!(!hmac_verify_hex(
            secret,
            b"t3-desktop-readiness:abd",
            proof.as_bytes()
        ));
    }
}
