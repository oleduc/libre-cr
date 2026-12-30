//! Bearer-token auth: the daemon's own token, or the one a browser got when it
//! paired.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use axum::{
    extract::State,
    http::{HeaderMap, Request},
    middleware::Next,
    response::Response,
};
use base64::Engine;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::error::Error;

use super::state::AppState;

const SKIP_AUTH_PATHS: &[&str] = &["/v1/health", "/v1/pair"];

pub async fn auth_middleware(
    State(state): State<AppState>,
    mut req: Request<axum::body::Body>,
    next: Next,
) -> std::result::Result<Response, Error> {
    let path = req.uri().path().to_string();
    let skip = SKIP_AUTH_PATHS.iter().any(|p| path == *p);
    if skip {
        return Ok(next.run(req).await);
    }
    let headers = req.headers();
    let query = req.uri().query().unwrap_or("");
    let is_ws_upgrade = headers
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let presented = presented_token(headers, query, is_ws_upgrade).ok_or(Error::Unauthorized)?;
    let caller = if tokens_eq(&presented, &state.token.get()) {
        // The CLI uses this token too, and is no browser.
        if user_agent(headers).starts_with("Mozilla/") {
            state.store.shared_token_active().await?;
        }
        Caller::Daemon(presented)
    } else {
        let hash = token_hash(&presented);
        if !state.store.browser_active(&hash).await? {
            return Err(Error::Unauthorized);
        }
        Caller::Browser(hash)
    };
    req.extensions_mut().insert(caller);
    Ok(next.run(req).await)
}

/// Whose token a request came with. Every request that needs one has this.
#[derive(Clone)]
pub enum Caller {
    /// The daemon's own token, itself.
    Daemon(String),
    /// A paired browser's, by its hash.
    Browser(String),
}

impl Caller {
    /// Whether that token still works. For a connection that stays open, as a
    /// browser can be unpaired in the meantime.
    pub async fn still_allowed(&self, state: &AppState) -> Result<bool, Error> {
        match self {
            Self::Daemon(token) => Ok(tokens_eq(token, &state.token.get())),
            Self::Browser(hash) => state.store.browser_active(hash).await,
        }
    }
}

/// The daemon's own token, which the CLI reads from a file.
#[derive(Clone)]
pub struct DaemonToken {
    current: Arc<RwLock<String>>,
    /// `None` in tests that keep it in memory.
    file: Option<PathBuf>,
}

impl DaemonToken {
    pub fn new(token: String, file: Option<PathBuf>) -> Self {
        Self {
            current: Arc::new(RwLock::new(token)),
            file,
        }
    }

    pub fn get(&self) -> String {
        self.current.read().expect("token lock poisoned").clone()
    }

    /// Replace the token, which shuts out everyone who has the old one.
    pub fn replace(&self) -> std::io::Result<()> {
        let token = new_token();
        let mut current = self.current.write().expect("token lock poisoned");
        if let Some(file) = &self.file {
            write_private(file, &token)?;
        }
        *current = token;
        Ok(())
    }
}

/// Replace a file with one that only its owner can read. Leaves it as it was
/// when that fails.
fn write_private(path: &Path, text: &str) -> std::io::Result<()> {
    let mut new = path.as_os_str().to_owned();
    new.push(".tmp");
    let new = PathBuf::from(new);
    // Left by a crash, it could have any mode.
    let _ = std::fs::remove_file(&new);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written = options
        .open(&new)
        .and_then(|mut file| {
            file.write_all(text.as_bytes())?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&new, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&new);
    }
    written
}

/// 32 random bytes, as text that is safe in a URL.
pub fn new_token() -> String {
    let mut buf = [0u8; 32];
    rand::fill(&mut buf);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf)
}

/// What is stored of a browser's token. A plain hash will do: the token is
/// random, so there is nothing to guess.
pub fn token_hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

pub fn user_agent(headers: &HeaderMap) -> &str {
    headers
        .get("user-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

/// The token a request came with. Header `Authorization: Bearer <t>` is the
/// default. For WebSocket upgrades a `?token=<t>` query-string fallback is also
/// accepted, because the browser `WebSocket` constructor doesn't expose request
/// headers — see `specs/05-browser-extension.md` § Transport from a Content
/// Script.
fn presented_token(headers: &HeaderMap, query: &str, is_ws_upgrade: bool) -> Option<String> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = match auth.strip_prefix("Bearer ") {
        Some(token) => Some(token.to_string()),
        None if is_ws_upgrade => token_from_query(query),
        None => None,
    };
    token.filter(|t| !t.is_empty())
}

/// Constant-time bearer-token comparison. Rejects on length mismatch in
/// constant time (length is not secret, but using `ct_eq` keeps the call
/// site uniform). Without this, `==` short-circuits on the first byte and
/// leaks the secret prefix via response timing.
fn tokens_eq(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

fn token_from_query(query: &str) -> Option<String> {
    for pair in query.split('&') {
        if let Some(v) = pair.strip_prefix("token=") {
            // Minimal percent-decode for the few likely-present characters.
            let decoded = v
                .replace("%2B", "+")
                .replace("%2F", "/")
                .replace("%3D", "=");
            return Some(decoded);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn the_token_comes_from_the_header() {
        let mut h = HeaderMap::new();
        assert_eq!(presented_token(&h, "", false), None);
        h.insert("authorization", HeaderValue::from_static("Bearer abc"));
        assert_eq!(presented_token(&h, "", false).as_deref(), Some("abc"));
        h.insert("authorization", HeaderValue::from_static("Bearer "));
        assert_eq!(presented_token(&h, "", false), None, "empty is no token");
    }

    #[test]
    fn only_a_ws_upgrade_may_put_it_in_the_query() {
        let h = HeaderMap::new();
        assert_eq!(
            presented_token(&h, "token=abc", true).as_deref(),
            Some("abc")
        );
        assert_eq!(presented_token(&h, "token=abc", false), None);
        assert_eq!(presented_token(&h, "token=", true), None);
    }

    #[test]
    fn a_replaced_token_is_written_for_the_cli() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("token");
        std::fs::write(&file, "old").unwrap();
        let token = DaemonToken::new("old".into(), Some(file.clone()));
        token.replace().unwrap();
        assert_ne!(token.get(), "old");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), token.get());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn a_token_that_cannot_be_written_is_not_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("token");
        std::fs::write(&file, "old").unwrap();
        // In the way of the new file.
        std::fs::create_dir(dir.path().join("token.tmp")).unwrap();
        let token = DaemonToken::new("old".into(), Some(file.clone()));
        assert!(token.replace().is_err());
        assert_eq!(token.get(), "old");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "old");
    }

    #[test]
    fn token_from_query_picks_token_param() {
        assert_eq!(token_from_query("token=abc").as_deref(), Some("abc"));
        assert_eq!(
            token_from_query("a=1&token=abc&b=2").as_deref(),
            Some("abc")
        );
        assert_eq!(token_from_query("a=1&b=2").as_deref(), None);
        assert_eq!(token_from_query("").as_deref(), None);
    }
}
