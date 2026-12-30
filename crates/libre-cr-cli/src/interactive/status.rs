//! What the view shows about the daemon, collected in the background.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use libre_cr_common::http_api::{HealthResponse, ListSessionsResponse, PairedBrowser};
use serde::Deserialize;

use crate::commands::browsers;
use crate::daemon::Daemon;
use crate::{config, paths, proc};

#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    /// PIDs of processes that are alive.
    pub supervisor: Option<u32>,
    pub review: Option<u32>,
    pub endpoint: Option<String>,
    pub health: Option<HealthResponse>,
    pub run: Option<Run>,
    /// `None` when the daemon can't say.
    pub browsers: Option<Vec<PairedBrowser>>,
    /// `None` until the daemon has said.
    pub setup: Option<Setup>,
}

/// How far the setup has got.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Setup {
    /// A browser has paired at some point.
    pub paired: bool,
    /// The model that answers, unless it is still the built-in stand-in.
    pub model: Option<String>,
    pub opened_pr: bool,
}

/// The daemon process that is running, according to the supervisor's log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Run {
    pub pid: u32,
    pub since: DateTime<Utc>,
    /// How often the supervisor has replaced it since `start`.
    pub restarts: usize,
}

pub struct Collector {
    client: reqwest::Client,
    run: Option<Run>,
    /// Whether the view needs [`Snapshot::setup`].
    watch_setup: Arc<AtomicBool>,
}

impl Collector {
    pub fn new(watch_setup: Arc<AtomicBool>) -> Self {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap_or_default();
        Self {
            client,
            run: None,
            watch_setup,
        }
    }

    pub async fn collect(&mut self) -> Snapshot {
        let review = live_pid(paths::pid_file());
        if self.run.as_ref().map(|r| r.pid) != review {
            let log = std::fs::read(paths::supervisor_log_file()).unwrap_or_default();
            self.run = review.and_then(|pid| find_run(&String::from_utf8_lossy(&log), pid));
        }
        let mut snapshot = Snapshot {
            supervisor: live_pid(paths::supervisor_pid_file()),
            review,
            endpoint: config::read_endpoint().ok().flatten(),
            run: self.run.clone(),
            ..Snapshot::default()
        };
        if let Some(endpoint) = &snapshot.endpoint {
            snapshot.health = self.health(endpoint).await;
        }
        if snapshot.health.is_some() {
            snapshot.browsers = browsers::fetch().await.ok();
            if self.watch_setup.load(Ordering::Relaxed) {
                snapshot.setup = setup().await.ok();
            }
        }
        snapshot
    }

    async fn health(&self, endpoint: &str) -> Option<HealthResponse> {
        let url = format!("{}/v1/health", endpoint.trim_end_matches('/'));
        let resp = self.client.get(url).send().await.ok()?;
        resp.error_for_status().ok()?.json().await.ok()
    }
}

async fn setup() -> anyhow::Result<Setup> {
    #[derive(Deserialize)]
    struct Config {
        provider: Provider,
        /// Missing from an older daemon, which can't tell.
        #[serde(default = "yes")]
        paired: bool,
    }
    #[derive(Deserialize)]
    struct Provider {
        kind: String,
        model: String,
    }
    fn yes() -> bool {
        true
    }
    let daemon = Daemon::find()?;
    let config: Config = daemon.get("/v1/config").await?;
    let sessions: ListSessionsResponse = daemon.get("/v1/sessions?limit=1").await?;
    Ok(Setup {
        paired: config.paired,
        model: (config.provider.kind != "mock").then_some(config.provider.model),
        opened_pr: !sessions.sessions.is_empty(),
    })
}

fn live_pid(file: PathBuf) -> Option<u32> {
    let pid = proc::read_pid_file(&file).ok().flatten()?;
    proc::is_alive(pid).then_some(pid)
}

/// Find the daemon with this PID among the starts in the supervisor's log.
fn find_run(log: &str, pid: u32) -> Option<Run> {
    let mut found = None;
    let mut spawns = 0;
    for line in log.lines() {
        let Some((stamp, event)) = line.split_once(' ') else {
            continue;
        };
        if event == "start-requested" {
            spawns = 0;
        } else if event.starts_with("spawned ") {
            spawns += 1;
            // PIDs get reused, so the last one counts.
            if event.ends_with(&format!(" pid={pid}")) {
                found = DateTime::parse_from_rfc3339(stamp).ok().map(|since| Run {
                    pid,
                    since: since.to_utc(),
                    restarts: spawns - 1,
                });
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restarts_are_counted_from_the_last_start() {
        let log = "\
2026-12-30T10:00:00.000Z start-requested
2026-12-30T10:00:00.100Z spawned program=libre-cr-review pid=16
2026-12-30T10:05:00.000Z unclean-exit pid=16 code=None
2026-12-30T10:05:00.300Z spawned program=libre-cr-review pid=17
2026-12-30T11:00:00.000Z start-requested
2026-12-30T11:00:00.100Z spawned program=libre-cr-review pid=161
2026-12-30T11:20:00.000Z unclean-exit pid=161 code=Some(1)
2026-12-30T11:20:00.300Z spawned program=libre-cr-review pid=16
";
        let run = find_run(log, 16).unwrap();
        assert_eq!(run.since.to_rfc3339(), "2026-12-30T11:20:00.300+00:00");
        assert_eq!(run.restarts, 1);
        assert_eq!(find_run(log, 161).unwrap().restarts, 0);
        assert_eq!(find_run(log, 6), None);
    }
}
