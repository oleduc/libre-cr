//! Process plumbing: PID files and liveness checks.
//!
//! We deliberately avoid `sysinfo` to keep the binary lean. On Unix we use
//! `kill(pid, 0)` semantics via `nix`; on Windows we fall back to attempting
//! to open the process via the standard library's exit-code check.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result};

/// Read a PID from a file. Returns `Ok(None)` if the file is missing or
/// contains garbage; we treat both as "no daemon recorded".
pub fn read_pid_file(path: &Path) -> Result<Option<u32>> {
    if !path.exists() {
        return Ok(None);
    }
    let s = std::fs::read_to_string(path)
        .with_context(|| format!("read pid file {}", path.display()))?;
    Ok(s.trim().parse::<u32>().ok())
}

/// Atomically (best-effort) write a PID to a file, creating parents as
/// needed. We tighten the mode to 0600 on Unix because the file lives inside
/// the per-user state dir; defense-in-depth.
pub fn write_pid_file(path: &Path, pid: u32) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create dir {}", parent.display()))?;
    }
    std::fs::write(path, format!("{pid}\n"))
        .with_context(|| format!("write pid file {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(path)?.permissions();
        perms.set_mode(0o600);
        let _ = std::fs::set_permissions(path, perms);
    }
    Ok(())
}

/// Remove a PID file if it exists. Missing file is not an error.
pub fn remove_pid_file(path: &Path) -> Result<()> {
    if path.exists() {
        std::fs::remove_file(path)
            .with_context(|| format!("remove pid file {}", path.display()))?;
    }
    Ok(())
}

/// Is the given PID currently alive?
///
/// On Unix this issues `kill(pid, 0)` — present + permitted → alive,
/// `ESRCH` → dead, `EPERM` → alive-but-not-ours (still treat as alive).
/// On Windows a handle opens only while the process object exists, and it is
/// signalled once the process exits.
#[cfg(unix)]
pub fn is_alive(pid: u32) -> bool {
    use nix::errno::Errno;
    use nix::sys::signal::kill;
    use nix::unistd::Pid;
    let p = Pid::from_raw(pid as i32);
    match kill(p, None) {
        Ok(()) => true,
        Err(Errno::EPERM) => true,
        Err(_) => false,
    }
}

#[cfg(windows)]
pub fn is_alive(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };
    // SAFETY: plain FFI calls; the handle is checked before use and closed once.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            // Alive but not ours, like EPERM on Unix. Anything else is gone.
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let running = WaitForSingleObject(handle, 0) == WAIT_TIMEOUT;
        CloseHandle(handle);
        running
    }
}

/// Ask a PID to exit with SIGTERM. Always an error on Windows, which has no
/// equivalent for a process in another console.
#[cfg(unix)]
pub fn send_term(pid: u32) -> Result<()> {
    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;
    kill(Pid::from_raw(pid as i32), Signal::SIGTERM)
        .with_context(|| format!("SIGTERM pid {pid}"))?;
    Ok(())
}

#[cfg(windows)]
pub fn send_term(_pid: u32) -> Result<()> {
    anyhow::bail!("no soft stop signal on Windows")
}

/// Force-kill: SIGKILL on Unix, `TerminateProcess` on Windows.
#[cfg(unix)]
pub fn send_kill(pid: u32) -> Result<()> {
    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;
    kill(Pid::from_raw(pid as i32), Signal::SIGKILL)
        .with_context(|| format!("SIGKILL pid {pid}"))?;
    Ok(())
}

#[cfg(windows)]
pub fn send_kill(pid: u32) -> Result<()> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    // SAFETY: plain FFI calls; the handle is checked before use and closed once.
    let result = unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if handle.is_null() {
            Err(std::io::Error::last_os_error())
        } else {
            let result = match TerminateProcess(handle, 1) {
                0 => Err(std::io::Error::last_os_error()),
                _ => Ok(()),
            };
            CloseHandle(handle);
            result
        }
    };
    result.with_context(|| format!("TerminateProcess pid {pid}"))
}

/// SIGTERM `pid`, wait up to `timeout` for it to go away, then SIGKILL. When
/// the soft signal can't be sent there is nothing to wait for, so go straight
/// to the kill. Returns whether the process is gone by the time we return.
///
/// Shared by `stop` and `start` so the escalation policy lives in one place:
/// both need to end a process that may ignore a soft signal, and `start` has
/// to be able to clear an orphan before it can bind the port itself.
pub async fn terminate_and_wait(pid: u32, timeout: Duration) -> bool {
    if !is_alive(pid) {
        return true;
    }
    if send_term(pid).is_ok() {
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            if !is_alive(pid) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    send_kill(pid).ok();
    // Brief grace for the OS to reap before we report.
    tokio::time::sleep(Duration::from_millis(200)).await;
    !is_alive(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_read_pid_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("nest/review.pid");
        write_pid_file(&p, 4321).unwrap();
        assert_eq!(read_pid_file(&p).unwrap(), Some(4321));
    }

    #[test]
    fn read_pid_missing_returns_none() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("none.pid");
        assert_eq!(read_pid_file(&p).unwrap(), None);
    }

    #[test]
    fn read_pid_garbage_returns_none() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("bad.pid");
        std::fs::write(&p, "not-a-pid").unwrap();
        assert_eq!(read_pid_file(&p).unwrap(), None);
    }

    #[test]
    fn remove_pid_file_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.pid");
        remove_pid_file(&p).unwrap();
        std::fs::write(&p, "1").unwrap();
        remove_pid_file(&p).unwrap();
        assert!(!p.exists());
    }

    /// Ends a real process on every platform, so a no-op kill can't pass.
    #[tokio::test]
    async fn terminate_and_wait_ends_a_live_process() {
        #[cfg(unix)]
        let mut cmd = std::process::Command::new("sleep");
        #[cfg(unix)]
        cmd.arg("30");
        #[cfg(windows)]
        let mut cmd = std::process::Command::new("ping");
        #[cfg(windows)]
        cmd.args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null());

        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        assert!(is_alive(pid));
        // Reap in the background: on Unix a zombie still reads as alive.
        let reaper = std::thread::spawn(move || child.wait());
        assert!(terminate_and_wait(pid, Duration::from_secs(5)).await);
        reaper.join().unwrap().unwrap();
        assert!(!is_alive(pid));
    }

    #[test]
    fn self_pid_is_alive() {
        let me = std::process::id();
        assert!(is_alive(me));
    }

    #[test]
    fn nonexistent_pid_is_dead() {
        // PID 0 / very high values won't exist as a real process.
        // On Unix kill(pid=0) targets the process group, so use a high pid
        // we know is unallocated (the `pid_max` upper bound rules out this
        // 32-bit value on every mainstream OS).
        assert!(!is_alive(0x7fff_fff0));
    }
}
