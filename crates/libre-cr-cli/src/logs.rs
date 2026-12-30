//! Append-only log writers and a `tail`-equivalent reader.
//!
//! Daily rotation (spec § Supervision Model) is a TODO; the wrapper opens
//! the file in append mode for every write, which keeps the implementation
//! trivial and safe across crashes. A future change can wire in rotation
//! without touching call sites.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::Utc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

use crate::paths;

/// Append a timestamped line to `supervisor.log`.
pub async fn supervisor_event(line: impl AsRef<str>) -> Result<()> {
    append(&paths::supervisor_log_file(), line.as_ref()).await
}

/// Append a single line to a log file. Creates parents as needed.
pub async fn append(path: &Path, line: &str) -> Result<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .with_context(|| format!("create dir {}", parent.display()))?;
    }
    let mut f = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .await
        .with_context(|| format!("open log {}", path.display()))?;
    let stamp = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ");
    let trimmed = line.trim_end_matches('\n');
    f.write_all(format!("{stamp} {trimmed}\n").as_bytes())
        .await?;
    f.flush().await?;
    Ok(())
}

/// Tail one or more files. With `follow = false`, prints the last `lines`
/// lines per file, merged in a stable order (by ISO-8601 prefix when one is
/// present, otherwise file order). With `follow = true`, streams new lines
/// indefinitely; the caller cancels by dropping the future.
pub async fn tail(files: &[PathBuf], lines: usize, follow: bool) -> Result<()> {
    if !follow {
        let mut merged: Vec<(String, String)> = Vec::new();
        for f in files {
            for line in read_last_lines(f, lines).await? {
                let label = f
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("?")
                    .to_string();
                merged.push((line, label));
            }
        }
        // Sort by the (likely-timestamp) line prefix.
        merged.sort_by(|a, b| a.0.cmp(&b.0));
        for (line, label) in merged {
            println!("[{label}] {line}");
        }
        return Ok(());
    }

    let mut follower = Follower::at_end(files);
    loop {
        for (index, line) in follower.poll().await {
            let label = files[index]
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("?");
            println!("[{label}] {line}");
        }
        tokio::time::sleep(FOLLOW_INTERVAL).await;
    }
}

/// How often a followed log is checked for new lines.
pub const FOLLOW_INTERVAL: Duration = Duration::from_millis(200);

/// Reads the lines added to a set of files, whether or not they exist yet.
pub struct Follower {
    files: Vec<Followed>,
}

struct Followed {
    path: PathBuf,
    offset: u64,
    /// The start of a line whose end hasn't been written yet.
    partial: Vec<u8>,
}

impl Follower {
    /// Follow `files` from where they end now.
    pub fn at_end(files: &[PathBuf]) -> Self {
        let files = files
            .iter()
            .map(|path| Followed {
                path: path.clone(),
                offset: std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
                partial: Vec::new(),
            })
            .collect();
        Self { files }
    }

    /// The complete lines added since the last call, each with the index of
    /// its file.
    pub async fn poll(&mut self) -> Vec<(usize, String)> {
        let mut lines = Vec::new();
        for (index, file) in self.files.iter_mut().enumerate() {
            // A file that can't be read now may be readable next time.
            let added = file.read_added().await.unwrap_or_default();
            lines.extend(added.into_iter().map(|line| (index, line)));
        }
        lines
    }
}

impl Followed {
    async fn read_added(&mut self) -> std::io::Result<Vec<String>> {
        let len = match tokio::fs::metadata(&self.path).await {
            Ok(meta) => meta.len(),
            Err(_) => 0,
        };
        if len < self.offset {
            // Emptied or deleted, which is how these logs get cleaned up.
            self.offset = 0;
            self.partial.clear();
        }
        if len == self.offset {
            return Ok(Vec::new());
        }
        let mut file = tokio::fs::File::open(&self.path).await?;
        file.seek(std::io::SeekFrom::Start(self.offset)).await?;
        let read = file.read_to_end(&mut self.partial).await?;
        self.offset += read as u64;
        let Some(end) = self.partial.iter().rposition(|b| *b == b'\n') else {
            return Ok(Vec::new());
        };
        let rest = self.partial.split_off(end + 1);
        let complete = std::mem::replace(&mut self.partial, rest);
        Ok(String::from_utf8_lossy(&complete)
            .lines()
            .map(str::to_string)
            .collect())
    }
}

/// Read the last `n` lines of a file. Cheap, naive implementation: read the
/// whole file. Log files are size-bounded by retention so this is fine.
pub async fn read_last_lines(path: &Path, n: usize) -> Result<Vec<String>> {
    if !path.exists() {
        return Ok(Vec::new());
    }
    let data = tokio::fs::read(path).await?;
    let data = String::from_utf8_lossy(&data);
    let lines: VecDeque<&str> = data.lines().collect();
    let skip = lines.len().saturating_sub(n);
    Ok(lines.iter().skip(skip).map(|s| s.to_string()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn append_then_read_lines() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.log");
        for i in 0..5 {
            append(&f, &format!("line {i}")).await.unwrap();
        }
        let last = read_last_lines(&f, 3).await.unwrap();
        assert_eq!(last.len(), 3);
        assert!(last[0].contains("line 2"));
        assert!(last[2].contains("line 4"));
    }

    #[tokio::test]
    async fn append_creates_parents() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("nested/dir/log.txt");
        append(&f, "hi").await.unwrap();
        assert!(f.exists());
    }

    #[tokio::test]
    pub async fn read_last_lines_on_missing_file() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("nope.log");
        let last = read_last_lines(&f, 10).await.unwrap();
        assert!(last.is_empty());
    }

    #[tokio::test]
    async fn follower_returns_only_complete_new_lines() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("old.log");
        let late = dir.path().join("late.log");
        std::fs::write(&old, "before\n").unwrap();
        let mut follower = Follower::at_end(&[old.clone(), late.clone()]);
        assert!(follower.poll().await.is_empty(), "nothing is new yet");

        std::fs::write(&old, "before\none\ntw").unwrap();
        assert_eq!(follower.poll().await, [(0, "one".to_string())]);

        std::fs::write(&old, "before\none\ntwo\n").unwrap();
        std::fs::write(&late, "created later\n").unwrap();
        assert_eq!(
            follower.poll().await,
            [(0, "two".to_string()), (1, "created later".to_string())]
        );
    }

    #[tokio::test]
    async fn follower_starts_over_when_a_file_is_emptied() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.log");
        std::fs::write(&f, "a long line that is about to go\n").unwrap();
        let mut follower = Follower::at_end(std::slice::from_ref(&f));
        std::fs::write(&f, "fresh\n").unwrap();
        assert_eq!(follower.poll().await, [(0, "fresh".to_string())]);
    }
}
