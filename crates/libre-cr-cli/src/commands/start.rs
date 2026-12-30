//! `libre-cr start` — bring up the review daemon under supervision.
//!
//! The wrapper supervises `libre-cr-review`; the review daemon supervises
//! `libre-cr-code` itself (Phase 3 work). See `specs/08-distribution.md`
//! § Supervision Model.
//!
//! In the production layout this command spawns the supervisor in the
//! foreground — `brew services` / `systemd --user` / Task Scheduler is what
//! turns it into a background service. Detaching ourselves (double-fork,
//! `setsid`, …) is out of scope for this phase.
//!
//! In a terminal, the supervisor runs behind a full-screen view; see
//! [`crate::interactive`]. Under a service manager or in a pipe it prints a
//! summary and holds the foreground.

use std::time::Duration;

use anyhow::{Context, Result};

use crate::{interactive, logs, paths, proc, supervisor};

const AUTOSTART_NOTICE: &str = "--autostart noted; OS-level autostart hook lands in Phase 7.5.\n\
     For now use `brew services start libre-cr` (macOS), `systemctl --user enable\n\
     --now libre-cr` (Linux), or a Task Scheduler entry (Windows).";

pub async fn run(autostart: bool) -> Result<()> {
    paths::ensure_dirs().context("ensure libre-cr directories")?;
    if interactive::has_terminal() {
        return interactive::run(autostart.then_some(AUTOSTART_NOTICE)).await;
    }

    let existing = resolve_existing(&paths::supervisor_pid_file(), &paths::pid_file(), |note| {
        println!("libre-cr: {note}")
    })
    .await?;
    if let Some(pid) = existing {
        println!("libre-cr: already running (supervisor PID {pid}).");
        return Ok(());
    }

    if autostart {
        println!("libre-cr: {AUTOSTART_NOTICE}");
    }

    if let Err(e) = announce_start().await {
        eprintln!("libre-cr: warning: {e:#}");
    }

    // First-run summary, printed *before* we hand the foreground to the
    // supervisor. We can't know the daemon's chosen port until it writes
    // the endpoint file, so we poll for that with a 5 s budget on a side
    // task while the supervisor runs.
    print_first_run_banner();

    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel();

    // Cancellation: SIGINT/SIGTERM trigger the supervisor's graceful path.
    spawn_signal_handler(cancel_tx);

    // Endpoint-watcher: announce the URL once the daemon writes it. Only a
    // file written after this start counts — if the stale-file removal above
    // failed, announcing its contents would print a dead port.
    let started_at = std::time::SystemTime::now();
    let watcher = tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            let fresh = std::fs::metadata(paths::endpoint_file())
                .and_then(|m| m.modified())
                .map(|t| t >= started_at)
                .unwrap_or(false);
            if !fresh {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
            if let Ok(Some(endpoint)) = crate::config::read_endpoint() {
                println!("  endpoint: {endpoint}");
                println!("  token:    {}", paths::token_file().display());
                println!();
                println!("Run `libre-cr pair` to pair the browser extension.");
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        eprintln!(
            "libre-cr: daemon didn't write an endpoint file within 5s. \
             Check `libre-cr logs`."
        );
    });

    let result = supervise(cancel_rx).await;
    watcher.abort();
    let outcome = result?;
    match outcome {
        supervisor::SupervisorOutcome::Clean | supervisor::SupervisorOutcome::ShutdownRequested => {
            Ok(())
        }
        supervisor::SupervisorOutcome::BudgetExhausted { restarts } => {
            anyhow::bail!(
                "libre-cr-review crashed {restarts} times within 60s. \
                 See `libre-cr logs` for details."
            )
        }
    }
}

/// Log the start and drop the endpoint file of the previous run.
///
/// That has to happen *before* spawning, so whoever waits for the file sees
/// the fresh daemon's port rather than a stale one (they differ when the usual
/// port is taken, or set to 0). Found by manual testing: the banner printed a
/// dead endpoint from the prior session.
pub(crate) async fn announce_start() -> Result<()> {
    logs::supervisor_event("start-requested").await.ok();
    let file = paths::endpoint_file();
    match std::fs::remove_file(&file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e)
            .with_context(|| format!("could not remove stale endpoint file {}", file.display())),
        _ => Ok(()),
    }
}

/// Supervise the review daemon from this process until it ends or `cancel`
/// fires.
///
/// Records this process as the supervisor, so `stop`, `status` and a later
/// `start` all have something truthful to act on, and clears the record on
/// every way out, including the error one.
pub(crate) async fn supervise(
    cancel: tokio::sync::oneshot::Receiver<()>,
) -> Result<supervisor::SupervisorOutcome> {
    let pid_file = paths::supervisor_pid_file();
    proc::write_pid_file(&pid_file, std::process::id()).ok();
    let result = supervisor::Supervisor::new(supervisor::SpawnSpec::review_daemon())
        .run(cancel)
        .await;
    proc::remove_pid_file(&pid_file).ok();
    result
}

/// Reconcile the pid files before a start, returning the PID of a supervisor
/// that is already running (in which case the caller must do nothing).
///
/// "Already running" is a question about the *supervisor*, not the daemon it
/// spawns: the daemon's PID changes on every restart, and one that outlived
/// its supervisor is not a running install — it is an orphan still holding
/// the configured port, so the daemon we are about to spawn could not bind.
/// This used to read `review.pid` and report that orphan as healthy.
///
/// Takes the paths so tests need no ambient `$HOME`. What it cleans up goes to
/// `say`, because the interactive view can't have it printed.
pub async fn resolve_existing(
    supervisor_pid_file: &std::path::Path,
    review_pid_file: &std::path::Path,
    say: impl Fn(String),
) -> Result<Option<u32>> {
    if let Some(pid) = proc::read_pid_file(supervisor_pid_file)? {
        if proc::is_alive(pid) {
            return Ok(Some(pid));
        }
        say(format!(
            "clearing stale supervisor PID file (PID {pid} is dead)."
        ));
        proc::remove_pid_file(supervisor_pid_file).ok();
    }
    if let Some(pid) = proc::read_pid_file(review_pid_file)? {
        if proc::is_alive(pid) {
            say(format!(
                "stopping unsupervised review daemon from an earlier run (PID {pid})."
            ));
            proc::terminate_and_wait(pid, Duration::from_secs(5)).await;
        }
        proc::remove_pid_file(review_pid_file).ok();
    }
    Ok(None)
}

fn print_first_run_banner() {
    println!("libre-cr {}", env!("CARGO_PKG_VERSION"));
    println!("  starting review daemon under supervision…");
    println!("  logs:   {}", paths::log_dir().display());
    println!("  config: {}", paths::config_dir().display());
}

#[cfg(unix)]
fn spawn_signal_handler(cancel: tokio::sync::oneshot::Sender<()>) {
    tokio::spawn(async move {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(_) => return,
        };
        let mut int = match signal(SignalKind::interrupt()) {
            Ok(s) => s,
            Err(_) => return,
        };
        tokio::select! {
            _ = term.recv() => {}
            _ = int.recv() => {}
        }
        let _ = cancel.send(());
    });
}

#[cfg(windows)]
fn spawn_signal_handler(cancel: tokio::sync::oneshot::Sender<()>) {
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = cancel.send(());
    });
}
