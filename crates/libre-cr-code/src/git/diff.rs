//! `git_diff` between two refs.

use crate::error::{ErrorCode, ToolError};
use crate::util::validate_ref;
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize)]
pub struct DiffFile {
    pub path: String,
    pub status: String,
    pub hunks: Vec<Hunk>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Hunk {
    pub header: String,
    pub lines: Vec<String>,
}

/// `merge_base = true` diffs from `merge-base(from, to)` to `to` (git's
/// three-dot form) — what a PR page shows. Two-dot compares the tips, so any
/// commit the base branch gained after the PR forked appears as a bogus
/// "deletion" in the PR.
///
/// Once a PR is merged with a merge commit, `from` contains `to` and the
/// three-dot diff is empty. The diff is then taken from what `from` was just
/// before that merge.
pub async fn git_diff(
    repo_path: &Path,
    from_ref: &str,
    to_ref: &str,
    paths: Option<&[String]>,
    merge_base: bool,
) -> Result<Vec<DiffFile>, ToolError> {
    validate_ref(from_ref)?;
    validate_ref(to_ref)?;
    let dots = if merge_base { "..." } else { ".." };
    // Name both ends by commit: a checkout refreshed between the commands below
    // would otherwise mix two versions of the PR.
    let from = commit_of(repo_path, from_ref).await;
    let to = commit_of(repo_path, to_ref).await;
    let from_ref = from.as_deref().unwrap_or(from_ref);
    let to_ref = to.as_deref().unwrap_or(to_ref);
    let before_merge = if merge_base {
        base_before_merge(repo_path, from_ref, to_ref).await
    } else {
        None
    };
    let from_ref = before_merge.as_deref().unwrap_or(from_ref);
    let mut cmd = crate::git::command(repo_path);
    cmd.args(["diff", "--unified=3"])
        .arg(format!("{from_ref}{dots}{to_ref}"));
    // `--` separator is always emitted, even with no paths, so any subsequent
    // accidentally-added arg won't be interpreted as a ref.
    cmd.arg("--");
    if let Some(p) = paths {
        for path in p {
            cmd.arg(path);
        }
    }
    let out = cmd
        .output()
        .await
        .map_err(|e| ToolError::internal(format!("git diff: {e}")))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
        return Err(ToolError::new(
            ErrorCode::UnknownRef,
            format!("git diff failed: {stderr}"),
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    Ok(parse_unified(&text))
}

/// The commit a ref names now. `None` leaves an unknown ref for `git diff` to
/// report.
async fn commit_of(repo_path: &Path, name: &str) -> Option<String> {
    let out = crate::git::command(repo_path)
        .args(["rev-parse", "--verify", "--quiet"])
        .arg(format!("{name}^{{commit}}"))
        .output()
        .await
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The commit `base` pointed at just before `head` was merged into it, or
/// `None` when `head` isn't in `base` or got there without a merge commit.
async fn base_before_merge(repo_path: &Path, base: &str, head: &str) -> Option<String> {
    let git = |args: Vec<String>| async move {
        let out = crate::git::command(repo_path)
            .args(args)
            .output()
            .await
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    };
    let arg = |s: &str| s.to_string();
    git(vec![
        arg("merge-base"),
        arg("--is-ancestor"),
        arg(head),
        arg(base),
    ])
    .await?;
    // The merge is the oldest commit on the base branch's own line that has
    // `head` behind it.
    let range = format!("{head}..{base}");
    let after_head = git(vec![
        arg("rev-list"),
        arg("--ancestry-path"),
        range.clone(),
        arg("--"),
    ])
    .await?;
    let after_head: std::collections::HashSet<&str> = after_head.lines().collect();
    let own_line = git(vec![
        arg("rev-list"),
        arg("--first-parent"),
        arg("--parents"),
        range,
        arg("--"),
    ])
    .await?;
    let merge = own_line
        .lines()
        .rfind(|l| l.split(' ').next().is_some_and(|c| after_head.contains(c)))?;
    let commits: Vec<&str> = merge.split(' ').collect();
    // commit, first parent, second parent
    (commits.len() > 2).then(|| commits[1].to_string())
}

fn parse_unified(text: &str) -> Vec<DiffFile> {
    let mut files: Vec<DiffFile> = Vec::new();
    let mut current_file: Option<DiffFile> = None;
    let mut current_hunk: Option<Hunk> = None;

    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some(mut f) = current_file.take() {
                if let Some(h) = current_hunk.take() {
                    f.hunks.push(h);
                }
                files.push(f);
            }
            let path = rest
                .split_whitespace()
                .last()
                .map(|s| s.trim_start_matches("b/").to_string())
                .unwrap_or_default();
            current_file = Some(DiffFile {
                path,
                status: "modified".to_string(),
                hunks: Vec::new(),
            });
        } else if line.starts_with("new file") {
            if let Some(f) = current_file.as_mut() {
                f.status = "added".to_string();
            }
        } else if line.starts_with("deleted file") {
            if let Some(f) = current_file.as_mut() {
                f.status = "deleted".to_string();
            }
        } else if line.starts_with("@@") {
            if let Some(f) = current_file.as_mut() {
                if let Some(h) = current_hunk.take() {
                    f.hunks.push(h);
                }
            }
            current_hunk = Some(Hunk {
                header: line.to_string(),
                lines: Vec::new(),
            });
        } else if let Some(h) = current_hunk.as_mut() {
            h.lines.push(line.to_string());
        }
    }

    if let Some(mut f) = current_file.take() {
        if let Some(h) = current_hunk.take() {
            f.hunks.push(h);
        }
        files.push(f);
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_simple_diff() {
        let text = r#"diff --git a/foo b/foo
index 1..2 100644
--- a/foo
+++ b/foo
@@ -1,2 +1,2 @@
-old
+new
 same
"#;
        let parsed = parse_unified(text);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].path, "foo");
        assert_eq!(parsed[0].hunks.len(), 1);
        assert!(parsed[0].hunks[0].header.starts_with("@@"));
    }

    #[test]
    fn parses_added_file() {
        let text = r#"diff --git a/new b/new
new file mode 100644
index 0..1 100644
--- /dev/null
+++ b/new
@@ -0,0 +1,1 @@
+content
"#;
        let parsed = parse_unified(text);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].status, "added");
    }

    /// A repo where `pr` changed one file while `main` changed another.
    fn repo_with_pr() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str| std::fs::write(dir.path().join(name), "x\n").unwrap();
        git(dir.path(), &["init", "-q", "-b", "main"]);
        write("start");
        commit_all(dir.path());
        git(dir.path(), &["switch", "-q", "-c", "pr"]);
        write("from-pr");
        commit_all(dir.path());
        git(dir.path(), &["switch", "-q", "main"]);
        write("from-main");
        commit_all(dir.path());
        dir
    }

    fn git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(["-c", "commit.gpgsign=false"])
            .args(args)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    }

    fn commit_all(dir: &Path) {
        git(dir, &["add", "."]);
        git(dir, &["commit", "-q", "-m", "c"]);
    }

    async fn changed(dir: &Path) -> Vec<String> {
        let files = git_diff(dir, "main", "pr", None, true).await.unwrap();
        files.into_iter().map(|f| f.path).collect()
    }

    #[tokio::test]
    async fn pr_diff_is_the_same_before_and_after_a_merge_commit() {
        let dir = repo_with_pr();
        assert_eq!(changed(dir.path()).await, ["from-pr"]);

        git(dir.path(), &["merge", "-q", "--no-ff", "-m", "m", "pr"]);
        assert_eq!(changed(dir.path()).await, ["from-pr"]);

        // Later work on the base branch doesn't change what was merged.
        std::fs::write(dir.path().join("later"), "x\n").unwrap();
        commit_all(dir.path());
        assert_eq!(changed(dir.path()).await, ["from-pr"]);
    }

    #[tokio::test]
    async fn pr_diff_uses_the_prs_own_merge_among_several() {
        let dir = repo_with_pr();
        let d = dir.path();
        let add = |name: &str| {
            std::fs::write(d.join(name), "x\n").unwrap();
            commit_all(d);
        };
        // The PR goes into another branch, and that one into main.
        git(d, &["switch", "-q", "-c", "staging"]);
        add("from-staging");
        git(d, &["merge", "-q", "--no-ff", "-m", "m", "pr"]);
        git(d, &["switch", "-q", "main"]);
        add("while-staging");
        git(d, &["merge", "-q", "--no-ff", "-m", "m", "staging"]);
        assert_eq!(changed(d).await, ["from-pr"]);

        // A later PR is merged the same way.
        git(d, &["switch", "-q", "-c", "next"]);
        add("from-next");
        git(d, &["switch", "-q", "main"]);
        add("while-next");
        git(d, &["merge", "-q", "--no-ff", "-m", "m", "next"]);
        assert_eq!(changed(d).await, ["from-pr"]);
    }

    #[tokio::test]
    async fn a_plain_comparison_ignores_merges() {
        let dir = repo_with_pr();
        git(dir.path(), &["merge", "-q", "--no-ff", "-m", "m", "pr"]);
        let files = git_diff(dir.path(), "main", "pr", None, false).await;
        let paths: Vec<_> = files.unwrap().into_iter().map(|f| f.path).collect();
        // Tip to tip, the PR branch lacks what main gained.
        assert_eq!(paths, ["from-main"]);
    }

    #[tokio::test]
    async fn a_fast_forwarded_pr_has_no_merge_to_diff_against() {
        let dir = repo_with_pr();
        git(dir.path(), &["switch", "-q", "pr"]);
        git(dir.path(), &["rebase", "-q", "main"]);
        git(dir.path(), &["switch", "-q", "main"]);
        git(dir.path(), &["merge", "-q", "--ff-only", "pr"]);
        assert!(changed(dir.path()).await.is_empty());
    }

    #[test]
    fn _suppress_unused() {
        let _ = ErrorCode::Internal;
    }
}
