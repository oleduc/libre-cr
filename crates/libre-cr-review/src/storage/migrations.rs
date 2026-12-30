//! Inline migration definitions. The daemon refuses to start against a
//! newer schema than it knows.

use rusqlite::Connection;

use crate::error::{Error, Result};

pub const SCHEMA_VERSION: i64 = 7;

const M0001: &str = r#"
CREATE TABLE IF NOT EXISTS _schema_version (
  version INTEGER NOT NULL PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id      TEXT PRIMARY KEY,
  pr_url          TEXT NOT NULL UNIQUE,
  pr_owner        TEXT NOT NULL,
  pr_repo         TEXT NOT NULL,
  pr_number       INTEGER NOT NULL,
  repo_id         TEXT,
  worktree_path   TEXT,
  pr_data         TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  last_active_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
  turn_id      TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  status       TEXT NOT NULL,
  verb         TEXT,
  question     TEXT,
  selection    TEXT,
  answer       TEXT,
  user_content TEXT,
  severity     TEXT,
  usage_in     INTEGER,
  usage_out    INTEGER,
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, ordinal)
);

CREATE TABLE IF NOT EXISTS tool_traces (
  trace_id     TEXT PRIMARY KEY,
  turn_id      TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL,
  tool_name    TEXT NOT NULL,
  input_json   TEXT NOT NULL,
  output_json  TEXT NOT NULL,
  duration_ms  INTEGER NOT NULL,
  ok           INTEGER NOT NULL,
  UNIQUE (turn_id, ordinal)
);

CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  question, answer, user_content,
  content='turns', content_rowid='rowid'
);
"#;

// 0002 — note `source_turn_id` back-reference, additive.
const M0002: &str = r#"
ALTER TABLE turns ADD COLUMN source_turn_id TEXT;
"#;

// 0003 — session `head_sha` tracking for diff-change detection, additive.
const M0003: &str = r#"
ALTER TABLE sessions ADD COLUMN head_sha TEXT;
"#;

/// The commit the session's checkout is actually on.
///
/// Freshness used to be inferred from a *change* — this scrape's SHA differing
/// from the last one stored — which is lost the moment anything records the new
/// SHA without completing the fetch: a crash, a failed prepare, an upgrade
/// mid-review. Storing what the worktree is on makes the check a comparison of
/// state, which cannot go stale behind our back.
const M0004: &str = r#"
ALTER TABLE sessions ADD COLUMN worktree_sha TEXT;
"#;

// 0005 — keep the search index in step with `turns`.
//
// `turns_fts` only stores the index; its text lives in `turns`. FTS5 therefore
// needs the *old* text to drop a row's words, which only a trigger still has.
// Without these, an edited note was still found by its old words and not by its
// new ones, and a deleted row's words could resurface on a later turn that
// reused its rowid. The rebuild repairs databases that already drifted.
const M0005: &str = r#"
CREATE TRIGGER turns_fts_update AFTER UPDATE OF question, answer, user_content ON turns BEGIN
  INSERT INTO turns_fts(turns_fts, rowid, question, answer, user_content)
    VALUES ('delete', old.rowid, old.question, old.answer, old.user_content);
  INSERT INTO turns_fts(rowid, question, answer, user_content)
    VALUES (new.rowid, new.question, new.answer, new.user_content);
END;
CREATE TRIGGER turns_fts_delete AFTER DELETE ON turns BEGIN
  INSERT INTO turns_fts(turns_fts, rowid, question, answer, user_content)
    VALUES ('delete', old.rowid, old.question, old.answer, old.user_content);
END;
INSERT INTO turns_fts(turns_fts) VALUES ('rebuild');
"#;

// 0006 — what it takes to replay a turn as the messages it was made of: where
// in the answer each tool call happened, and the failure apart from the text.
const M0006: &str = r#"
ALTER TABLE tool_traces ADD COLUMN round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tool_traces ADD COLUMN answer_offset INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tool_traces ADD COLUMN truncated_from INTEGER;
ALTER TABLE turns ADD COLUMN error TEXT;
"#;

// 0007 — the paired browsers, each with a token of its own. Only the token's
// hash is kept. `paired_at` is null on the one row that stands for every
// browser still using the daemon's own token, as all of them did before this.
const M0007: &str = r#"
CREATE TABLE browsers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash      TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  origin          TEXT NOT NULL,
  paired_at       INTEGER,
  last_active_at  INTEGER NOT NULL
);
"#;

pub fn run_migrations(conn: &mut Connection) -> Result<()> {
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    // Read current version (0 if none)
    let current: i64 = {
        // Ensure _schema_version exists first (idempotent)
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS _schema_version (version INTEGER NOT NULL PRIMARY KEY);",
        )?;
        conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM _schema_version",
            [],
            |r| r.get(0),
        )?
    };
    if current > SCHEMA_VERSION {
        return Err(Error::Internal(format!(
            "database schema {current} is newer than this binary supports ({SCHEMA_VERSION})"
        )));
    }
    if current < 1 {
        let tx = conn.transaction()?;
        tx.execute_batch(M0001)?;
        tx.execute("INSERT INTO _schema_version (version) VALUES (?1)", [1])?;
        tx.commit()?;
    }
    if current < 2 {
        let tx = conn.transaction()?;
        tx.execute_batch(M0002)?;
        tx.execute("INSERT INTO _schema_version (version) VALUES (?1)", [2])?;
        tx.commit()?;
    }
    if current < 3 {
        let tx = conn.transaction()?;
        tx.execute_batch(M0003)?;
        tx.execute("INSERT INTO _schema_version (version) VALUES (?1)", [3])?;
        tx.commit()?;
    }
    if current < 4 {
        let tx = conn.transaction()?;
        tx.execute_batch(M0004)?;
        tx.execute("INSERT INTO _schema_version (version) VALUES (?1)", [4])?;
        tx.commit()?;
    }
    if current < 5 {
        let tx = conn.transaction()?;
        tx.execute_batch(M0005)?;
        tx.execute("INSERT INTO _schema_version (version) VALUES (?1)", [5])?;
        tx.commit()?;
    }
    if current < 6 {
        let tx = conn.transaction()?;
        tx.execute_batch(M0006)?;
        tx.execute("INSERT INTO _schema_version (version) VALUES (?1)", [6])?;
        tx.commit()?;
    }
    if current < 7 {
        let tx = conn.transaction()?;
        tx.execute_batch(M0007)?;
        tx.execute("INSERT INTO _schema_version (version) VALUES (?1)", [7])?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_from_empty() {
        let mut c = Connection::open_in_memory().unwrap();
        run_migrations(&mut c).unwrap();
        let v: i64 = c
            .query_row("SELECT MAX(version) FROM _schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        // Idempotent
        run_migrations(&mut c).unwrap();
    }

    #[test]
    fn upgrade_repairs_a_drifted_search_index() {
        let mut c = Connection::open_in_memory().unwrap();
        run_migrations(&mut c).unwrap();
        // Back to version 4, holding a note edited before the triggers existed.
        c.execute_batch(
            "DROP TRIGGER turns_fts_update; DROP TRIGGER turns_fts_delete;
             ALTER TABLE tool_traces DROP COLUMN round;
             ALTER TABLE tool_traces DROP COLUMN answer_offset;
             ALTER TABLE tool_traces DROP COLUMN truncated_from;
             ALTER TABLE turns DROP COLUMN error;
             DROP TABLE browsers;
             DELETE FROM _schema_version WHERE version >= 5;
             INSERT INTO sessions (session_id, pr_url, pr_owner, pr_repo, pr_number, pr_data,
                                   created_at, last_active_at)
               VALUES ('s', 'u', 'o', 'r', 1, '{}', 0, 0);
             INSERT INTO turns (turn_id, session_id, ordinal, kind, status, user_content, created_at)
               VALUES ('t', 's', 0, 'note', 'complete', 'before', 0);
             INSERT INTO turns_fts(rowid, user_content) SELECT rowid, user_content FROM turns;
             UPDATE turns SET user_content = 'after';",
        )
        .unwrap();
        run_migrations(&mut c).unwrap();
        let hits = |q: &str| -> i64 {
            c.query_row(
                "SELECT COUNT(*) FROM turns_fts WHERE turns_fts MATCH ?1",
                [q],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!((hits("before"), hits("after")), (0, 1));
    }

    #[test]
    fn refuses_newer_schema() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE _schema_version (version INTEGER NOT NULL PRIMARY KEY);")
            .unwrap();
        c.execute("INSERT INTO _schema_version (version) VALUES (?1)", [999])
            .unwrap();
        let r = run_migrations(&mut c);
        assert!(r.is_err());
    }
}
