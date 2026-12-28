//! Git operations via gitoxide + git CLI fallback for diff/blame.

pub mod blame;
pub mod diff;
pub mod log;
pub mod read;
pub mod show;

/// `git -C <repo>`, with stdin closed.
///
/// Every git call on a repo goes through here. Tokio's `output()` lets the child inherit
/// stdin, which for `mcp-stdio` is the JSON-RPC pipe: git could consume a
/// request, and on Windows it blocks at startup while we have a read pending.
pub(crate) fn command(repo: &std::path::Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new("git");
    cmd.arg("-C").arg(repo).stdin(std::process::Stdio::null());
    cmd
}
