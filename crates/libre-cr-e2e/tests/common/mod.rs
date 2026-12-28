//! Shared helpers for the E2E test crate.
//!
//! Each test file in `tests/*.rs` declares `mod common;` to pull these in.
//! See:
//!   - [`build`] for building and locating the daemon binaries
//!   - [`mcp_client`] for spawning + framing JSON-RPC against `libre-cr-code`
//!   - [`spawned_daemon`] for spawning `libre-cr-review` against a temp `HOME`
//!   - [`git_fixture`] for building a small on-disk git repo

#![allow(dead_code)]

pub mod build;
pub mod git_fixture;
pub mod mcp_client;
pub mod spawned_daemon;

use std::time::{Duration, Instant};

/// How long to wait for something that should happen at once. It only guards
/// against a hang: a busy Windows runner can stall one step for over 10 s, and
/// a shorter limit fails tests that would have passed.
pub const PATIENCE: Duration = Duration::from_secs(60);

/// When a polling loop that starts now should give up.
pub fn give_up_at() -> Instant {
    Instant::now() + PATIENCE
}
