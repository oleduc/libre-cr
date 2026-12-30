//! Routes wiring.

use std::net::SocketAddr;

use axum::{
    extract::{ConnectInfo, Path, Query, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post},
    Extension, Json, Router,
};
use libre_cr_common::http_api::{
    BrowsersResponse, ChatGptLoginResponse, ChatGptStatus, CodeDaemonHealth,
    CodeDaemonHealthResponse, CreateSessionResponse, DerivedLimits, DetectedCredentials,
    ExportResponse, HealthResponse, ListSessionsResponse, ModelsResponse, PairIssueResponse,
    PairRedeemResponse, SearchHit, SearchResponse, SessionDetailResponse, SessionSummary,
    VerbDescriptor,
};
use libre_cr_common::{Selection, PROTOCOL_VERSION};
use serde::Deserialize;
use serde_json::json;
use tokio::net::TcpListener;
use tower_http::cors::{Any, CorsLayer};

use crate::chat;
use crate::config::DEFAULT_PORT;
use crate::error::{Error, Result};
use crate::storage::Severity;
use crate::verbs::catalog_descriptors;
use crate::worktree::{pr_inputs_from_pr_data, spawn_prepare, PrepareInputs, SessionStatus};

/// Sanitize a user query for an FTS5 MATCH. We strip control characters and
/// internal double quotes, then wrap the whole expression in double quotes so
/// the FTS engine treats it as a single phrase. This sidesteps the FTS5 mini-
/// grammar (NEAR, OR, parens, etc.) entirely; a proper lexer is out of scope
/// for Phase 6 per the plan.
fn sanitize_fts_query(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if c == '"' { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    format!("\"{trimmed}\"")
}

use super::auth::{auth_middleware, new_token, token_hash, user_agent, Caller};

use super::export::{build_export, ExportRequest};
use super::state::AppState;
use super::ws::{ws_chat_handler, BusyGuard};

pub struct ListenInfo {
    pub addr: SocketAddr,
    pub task: tokio::task::JoinHandle<std::io::Result<()>>,
}

pub fn build_router(state: AppState) -> Router {
    // CORS is wide open on purpose. The bearer token is the security boundary;
    // an origin allowlist buys nothing here and broke the content script, whose
    // fetches carry the *page* origin (https://github.com) under MV3, not the
    // extension's. The unauthenticated routes (/v1/health, rate-limited
    // /v1/pair) are reachable by anything on the machine via curl anyway.
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE]);

    Router::new()
        .route("/v1/sessions", post(create_session).get(list_sessions))
        .route("/v1/sessions/{id}", get(get_session).delete(delete_session))
        .route("/v1/sessions/{id}/chat", get(ws_chat_handler))
        .route("/v1/sessions/{id}/messages", delete(clear_conversation))
        .route("/v1/sessions/{id}/notes", post(create_note))
        .route(
            "/v1/sessions/{id}/notes/{note_id}",
            patch(update_note).delete(delete_note),
        )
        .route("/v1/sessions/{id}/export", post(export_session))
        .route("/v1/search", get(search_global))
        .route("/v1/config", get(get_config).post(post_config))
        .route("/v1/config/validate", post(validate_config))
        .route("/v1/provider/models", post(provider_models))
        .route("/v1/provider/detected", get(provider_detected))
        .route("/v1/provider/chatgpt/login", post(chatgpt_login))
        .route("/v1/provider/chatgpt/status", get(chatgpt_status))
        .route("/v1/limits/derive", get(limits_derive))
        .route("/v1/provider/capabilities", get(provider_capabilities))
        .route("/v1/health", get(health))
        .route("/v1/health/code-daemon", get(health_code_daemon))
        .route("/v1/pair", post(pair))
        .route("/v1/pair/issue", post(pair_issue))
        .route("/v1/browsers", get(list_browsers))
        .route("/v1/browsers/self", delete(unpair_self))
        .route("/v1/browsers/{id}", delete(unpair_browser))
        .route("/v1/verbs", get(verbs))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ))
        .layer(cors)
        .with_state(state)
}

/// Bind, serve, return the addr + task handle. The task ends when the server stops.
/// Serve on `bind`. When another program has the default port, any free one
/// does: nobody asked for that one. A port the user picked fails instead.
pub async fn serve(state: AppState, bind: SocketAddr) -> Result<ListenInfo> {
    let router = build_router(state);
    let listener = match TcpListener::bind(bind).await {
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && bind.port() == DEFAULT_PORT => {
            tracing::warn!(
                "port {DEFAULT_PORT} is taken; using a free one, so browsers must be paired again"
            );
            TcpListener::bind((bind.ip(), 0)).await
        }
        bound => bound,
    }
    .map_err(Error::from)?;
    let addr = listener.local_addr().map_err(Error::from)?;
    // ConnectInfo so the pairing handler can rate-limit per source IP.
    // See `pair` + `PairingStore::record_failure`.
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
    });
    Ok(ListenInfo { addr, task })
}

#[derive(Deserialize)]
struct CreateSessionBody {
    pr_url: String,
    #[serde(default)]
    pr_data: serde_json::Value,
}

/// What the session's checkout waits for: `None` when it is usable, otherwise
/// the `pending_action` that tells the reviewer which wait it is, because
/// "cloning a repo" and "catching up to new commits" set different
/// expectations.
///
/// A worktree that exists but sits on an older commit is **not** ready: the
/// point of the checkout is that `get_pr_diff`, `read_file` and `grep` read the
/// code the page is showing. Answering from a tree known to have moved is the
/// failure the grounding rules exist to prevent, so the session waits for the
/// fetch.
///
/// The comparison is `worktree_sha` (what the checkout is on) against the
/// scraped SHA — **not** the scraped SHA against the last one stored. An
/// event-based check is lost the moment anything records the new SHA without
/// completing the fetch: found in the field, where a page load on an older
/// binary stored the new SHA, did nothing with it, and left every later load
/// comparing that SHA to itself and concluding the four-day-old checkout was
/// current.
///
/// A checkout whose SHA is unknown (prepared before this was recorded, or a
/// prepare that could not report one) counts as stale: one refresh settles it,
/// and assuming it is current is how this failed in the first place.
///
/// The commit says nothing about the base branch the PR is diffed against, so
/// a checkout this daemon run has not prepared yet goes through one prepare
/// even when its commit is right. Found in the field: a base left four months
/// behind turned a 20-file PR into 1,959 files.
fn worktree_wait(
    has_worktree: bool,
    prepared_this_run: bool,
    worktree_sha: Option<&str>,
    page_sha: Option<&str>,
) -> Option<&'static str> {
    if !has_worktree {
        Some("worktree_pending")
    } else if page_sha.is_some() && worktree_sha != page_sha {
        Some("worktree_updating")
    } else if !prepared_this_run {
        Some("worktree_checking")
    } else {
        // A page that states no SHA leaves nothing to compare.
        None
    }
}

async fn create_session(
    State(state): State<AppState>,
    Json(body): Json<CreateSessionBody>,
) -> Result<Json<CreateSessionResponse>> {
    // Pull a head_sha out of the incoming scrape before consuming pr_data.
    let incoming_head_sha = body
        .pr_data
        .get("head_sha")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let sess = state
        .store
        .upsert_session(&body.pr_url, body.pr_data)
        .await?;
    // Diff-change detection: if we have an incoming sha and a stored sha,
    // and they differ, flag the caller. Always update to the latest sha
    // we've observed for this PR.
    let mut pr_diff_changed = false;
    if let Some(new_sha) = incoming_head_sha.as_deref() {
        let prev = state
            .store
            .set_head_sha(&sess.session_id, Some(new_sha))
            .await?;
        if let Some(old) = prev.as_deref() {
            if old != new_sha {
                pr_diff_changed = true;
            }
        }
    }
    let cfg = state.config.snapshot().await;
    let prepared_this_run = state
        .session_status
        .get(&sess.session_id)
        .await
        .is_some_and(|s| s.state == crate::worktree::WorktreeState::Ready);
    let mut pending_action = worktree_wait(
        sess.worktree_path.is_some(),
        prepared_this_run,
        sess.worktree_sha.as_deref(),
        incoming_head_sha.as_deref(),
    );
    let mut repo_local_path = sess.worktree_path.clone();
    if pending_action.is_some() && cfg.mock.code_intel {
        // Fake out a worktree so the WS flow can be exercised in Phase 2.
        let fake = format!("/tmp/libre-cr-mock/{}", sess.session_id);
        state
            .store
            .set_worktree(&sess.session_id, Some("mock"), Some(&fake))
            .await?;
        pending_action = None;
        repo_local_path = Some(fake);
        state
            .session_status
            .set(
                &sess.session_id,
                SessionStatus::ready(
                    format!("/tmp/libre-cr-mock/{}", sess.session_id),
                    Some("mock".into()),
                ),
            )
            .await;
    } else if pending_action.is_some() {
        // Kick off the real worktree orchestration in the background. Also the
        // path for a checkout or a base branch that may have fallen behind: `prepare_worktree` is
        // idempotent, re-fetches, and resets a diverged worktree, so one call
        // both builds and refreshes one.
        let (remote_url, pr_ref) = pr_inputs_from_pr_data(&sess.pr_data, sess.pr_number);
        state
            .session_status
            .set(&sess.session_id, SessionStatus::pending())
            .await;
        spawn_prepare(
            state.store.clone(),
            state.code_daemon.clone(),
            state.session_status.clone(),
            PrepareInputs {
                session_id: sess.session_id.clone(),
                remote_url,
                pr_ref,
                expected_sha: incoming_head_sha.clone(),
            },
        );
    }
    Ok(Json(CreateSessionResponse {
        session_id: sess.session_id,
        worktree_ready: pending_action.is_none(),
        repo_local_path,
        pending_action: pending_action.map(|s| s.to_string()),
        pr_diff_changed,
        head_sha: incoming_head_sha,
    }))
}

async fn get_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<SessionDetailResponse>> {
    let sess = state.store.get_session(&id).await?.ok_or(Error::NotFound)?;
    let status = state.session_status.get(&id).await;
    let worktree_ready = sess.worktree_path.is_some()
        && status
            .as_ref()
            .map(|s| matches!(s.state, crate::worktree::WorktreeState::Ready))
            .unwrap_or(true);
    let head_sha = sess.head_sha.clone();
    let last_seen_at = sess.last_active_at;
    let turns = state.store.list_turns(&id).await?;
    let traces = state.store.traces_by_turn(&id).await?;
    let messages = turns
        .iter()
        .flat_map(|t| chat::messages(t, traces.get(&t.turn_id).map_or(&[], Vec::as_slice)))
        .collect();
    let status = match status {
        Some(s) => Some(serde_json::to_value(s)?),
        None => None,
    };
    Ok(Json(SessionDetailResponse {
        session: SessionSummary::from(sess),
        messages,
        worktree_ready,
        status,
        head_sha,
        last_seen_at,
    }))
}

#[derive(Deserialize)]
struct ListSessionsQuery {
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    since: Option<i64>,
}

async fn list_sessions(
    State(state): State<AppState>,
    Query(q): Query<ListSessionsQuery>,
) -> Result<Json<ListSessionsResponse>> {
    let limit = q.limit.unwrap_or(50).min(500);
    let sessions = state.store.list_sessions(limit, q.since).await?;
    Ok(Json(ListSessionsResponse {
        sessions: sessions.into_iter().map(SessionSummary::from).collect(),
    }))
}

async fn delete_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let ok = state.store.delete_session(&id).await?;
    Ok(if ok {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

/// Delete the messages and keep the notes. Not while an answer is being
/// written: it would be stored into the conversation that was just cleared.
async fn clear_conversation(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let Some(_guard) = BusyGuard::try_claim(&state.busy_sessions, &id) else {
        return Err(Error::Conflict(
            "An answer is still being written. Stop it first.".into(),
        ));
    };
    let ok = state.store.clear_conversation(&id).await?;
    Ok(if ok {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

#[derive(Deserialize)]
struct CreateNoteBody {
    content: String,
    #[serde(default)]
    anchor: Option<Selection>,
    #[serde(default)]
    severity: Option<String>,
    #[serde(default)]
    source_message_id: Option<String>,
}

async fn create_note(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CreateNoteBody>,
) -> Result<Json<serde_json::Value>> {
    let sev = body
        .severity
        .as_deref()
        .and_then(Severity::parse)
        .unwrap_or(Severity::Info);
    let note_id = state
        .store
        .create_note_with_source(
            &id,
            &body.content,
            sev,
            body.anchor,
            body.source_message_id.as_deref(),
        )
        .await?;
    Ok(Json(json!({ "note_id": note_id })))
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn search_global(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<SearchResponse>> {
    let raw = q.q.unwrap_or_default();
    let sanitized = sanitize_fts_query(&raw);
    if sanitized.is_empty() {
        return Ok(Json(SearchResponse { results: vec![] }));
    }
    let limit = q.limit.unwrap_or(20).clamp(1, 100);
    let hits = state.store.search_global(&sanitized, limit).await?;
    let results: Vec<SearchHit> = hits
        .into_iter()
        .map(|(session_id, pr_url, turn_id, snippet, score)| SearchHit {
            session_id,
            pr_url,
            message_id: turn_id,
            snippet,
            score,
        })
        .collect();
    Ok(Json(SearchResponse { results }))
}

#[derive(Deserialize)]
struct PatchNoteBody {
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    severity: Option<String>,
}

async fn update_note(
    State(state): State<AppState>,
    Path((id, note_id)): Path<(String, String)>,
    Json(body): Json<PatchNoteBody>,
) -> Result<StatusCode> {
    let sev = body.severity.as_deref().and_then(Severity::parse);
    let ok = state
        .store
        .update_note(&id, &note_id, body.content.as_deref(), sev)
        .await?;
    Ok(if ok {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

async fn delete_note(
    State(state): State<AppState>,
    Path((id, note_id)): Path<(String, String)>,
) -> Result<StatusCode> {
    let ok = state.store.delete_note(&id, &note_id).await?;
    Ok(if ok {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    })
}

async fn export_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<ExportRequest>,
) -> Result<Json<ExportResponse>> {
    let sess = state.store.get_session(&id).await?.ok_or(Error::NotFound)?;
    let r = build_export(&state.store, &sess, &body).await?;
    Ok(Json(r))
}

async fn get_config(State(state): State<AppState>) -> Result<Json<serde_json::Value>> {
    let cfg = state.config.snapshot().await;
    let provider = json!({
        "kind": cfg.provider.kind,
        "model": cfg.provider.model,
        "max_tokens": cfg.provider.max_tokens,
        "temperature": cfg.provider.temperature,
        "endpoint": cfg.provider.endpoint,
        // Whether there is one, never the key itself.
        "has_api_key": !cfg.provider.api_key_enc.is_empty(),
    });
    Ok(Json(json!({
        "provider": provider,
        "limits": cfg.limits,
        "global_instructions": cfg.global_instructions,
        "mcp_server": cfg.mcp_server,
        // Whether any browser has ever paired. `libre-cr start` shows its
        // setup guide until one has. The origin tells for older versions,
        // which kept no list of browsers.
        "paired": state.store.ever_paired().await? || !cfg.server.extension_origin.is_empty(),
    })))
}

/// Apply the `provider` patch object from a `POST /v1/config` /
/// `POST /v1/config/validate` body onto a config. Plaintext `api_key` is
/// encrypted with the install key before it lands in the config.
fn apply_provider_patch(
    cfg: &mut crate::config::Config,
    body: &serde_json::Value,
    install_key: &crate::storage::InstallKey,
) -> Result<()> {
    let Some(p) = body.get("provider") else {
        return Ok(());
    };
    if let Some(s) = p.get("kind").and_then(|s| s.as_str()) {
        cfg.provider.kind = s.to_string();
    }
    if let Some(s) = p.get("model").and_then(|s| s.as_str()) {
        cfg.provider.model = s.to_string();
    }
    if let Some(n) = p.get("max_tokens").and_then(|n| n.as_u64()) {
        cfg.provider.max_tokens = n as u32;
    }
    if let Some(n) = p.get("temperature").and_then(|n| n.as_f64()) {
        cfg.provider.temperature = n;
    }
    if let Some(s) = p.get("endpoint").and_then(|s| s.as_str()) {
        cfg.provider.endpoint = s.to_string();
    }
    if let Some(s) = p.get("api_key").and_then(|s| s.as_str()) {
        // An explicit empty string clears the saved key (→ env-var fallback).
        cfg.provider.api_key_enc = if s.is_empty() {
            String::new()
        } else {
            crate::storage::encrypt_value(install_key, s)?
        };
    }
    Ok(())
}

/// Apply the `limits` patch object from a `POST /v1/config` body.
///
/// Range-checked rather than taken on faith: a zero char cap would hand the
/// model empty tool results, and zero tool turns would answer every question
/// without reading anything. Absent and null fields are left alone, so the
/// settings page can send only what the user edited.
fn apply_limits_patch(cfg: &mut crate::config::Config, body: &serde_json::Value) -> Result<()> {
    let Some(patch) = body.get("limits") else {
        return Ok(());
    };
    fn field(patch: &serde_json::Value, name: &str, min: u64, max: u64) -> Result<Option<u64>> {
        match patch.get(name) {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(value) => {
                let n = value.as_u64().ok_or_else(|| {
                    Error::Validation(format!("limits.{name} must be a non-negative integer"))
                })?;
                if !(min..=max).contains(&n) {
                    return Err(Error::Validation(format!(
                        "limits.{name} must be between {min} and {max}"
                    )));
                }
                Ok(Some(n))
            }
        }
    }
    if let Some(n) = field(patch, "max_tool_turns", 1, 100)? {
        cfg.limits.max_tool_turns = n as u32;
    }
    if let Some(n) = field(patch, "session_idle_evict_days", 1, 3650)? {
        cfg.limits.session_idle_evict_days = n as u32;
    }
    if let Some(n) = field(patch, "max_tool_result_chars", 1_000, 1_000_000)? {
        cfg.limits.max_tool_result_chars = n as usize;
    }
    if let Some(n) = field(patch, "max_turn_tool_chars", 1_000, 4_000_000)? {
        cfg.limits.max_turn_tool_chars = n as usize;
    }
    if let Some(n) = field(patch, "max_history_chars", 1_000, 10_000_000)? {
        cfg.limits.max_history_chars = n as usize;
    }
    Ok(())
}

/// Goes along with every question, so it shares the model's window with the
/// code and the conversation.
const MAX_INSTRUCTIONS_CHARS: usize = 20_000;

/// Apply the `global_instructions` patch object from a `POST /v1/config` body.
fn apply_instructions_patch(
    cfg: &mut crate::config::Config,
    body: &serde_json::Value,
) -> Result<()> {
    let Some(text) = body.pointer("/global_instructions/text") else {
        return Ok(());
    };
    let text = text
        .as_str()
        .ok_or_else(|| Error::Validation("global_instructions.text must be a string".into()))?;
    if text.chars().count() > MAX_INSTRUCTIONS_CHARS {
        return Err(Error::Validation(format!(
            "global_instructions.text must be at most {MAX_INSTRUCTIONS_CHARS} characters"
        )));
    }
    cfg.global_instructions.text = text.to_string();
    Ok(())
}

async fn post_config(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>> {
    // Build a candidate, prove it constructs a provider, persist it, and
    // only then commit + swap. A typo'd `kind` is rejected with 400 before
    // anything changes (it used to be accepted and brick the next boot),
    // and a failed disk write is a 500 with nothing applied — not a silent
    // `ok: true` that evaporates on restart.
    let provider_changed = body.get("provider").is_some();
    let mut cfg = state.config.0.lock().await;
    let mut candidate = cfg.clone();
    apply_provider_patch(&mut candidate, &body, &state.install_key)?;
    apply_limits_patch(&mut candidate, &body)?;
    apply_instructions_patch(&mut candidate, &body)?;
    let new_provider = if provider_changed {
        Some(crate::provider::build_provider(
            &candidate,
            &state.install_key,
        )?)
    } else {
        None
    };
    if let Some(path) = state.config_path.as_ref() {
        persist_config_atomic(&candidate, path)
            .map_err(|e| Error::Internal(format!("persist review.toml: {e}")))?;
    }
    *cfg = candidate;
    drop(cfg);
    if let Some(p) = new_provider {
        // RC1: the running provider tracks accepted config mutations.
        state.provider.set(p).await;
    }
    Ok(Json(json!({"ok": true})))
}

/// Atomic write: serialize into `<path>.tmp` then rename over the target.
/// Keeps `review.toml` consistent across process crashes mid-write.
fn persist_config_atomic(cfg: &crate::config::Config, path: &std::path::Path) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(Error::from)?;
    }
    let body = toml::to_string_pretty(cfg)
        .map_err(|e| Error::Internal(format!("write review.toml: {e}")))?;
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp_path = std::path::PathBuf::from(tmp);
    std::fs::write(&tmp_path, body).map_err(Error::from)?;
    std::fs::rename(&tmp_path, path).map_err(Error::from)?;
    Ok(())
}

/// Validate a provider built from the *currently-stored* config, or from
/// the candidate config in the request body when one is supplied. Never the
/// startup snapshot (RC1: it used to validate the stale provider, so a
/// freshly-entered Anthropic key got `ok: true` from the mock).
async fn validate_config(
    State(state): State<AppState>,
    body: Option<Json<serde_json::Value>>,
) -> Result<Json<serde_json::Value>> {
    let mut cfg = state.config.snapshot().await;
    if let Some(Json(b)) = body {
        apply_provider_patch(&mut cfg, &b, &state.install_key)?;
    }
    let provider = crate::provider::build_provider(&cfg, &state.install_key)?;
    provider.validate().await?;
    Ok(Json(json!({"ok": true})))
}

/// List the models offered by a *candidate* provider. The body is a provider
/// patch (`{ provider: { kind, api_key?, endpoint? } }`, same shape as
/// `POST /v1/config`). We apply it to a clone of the current config and build
/// an ephemeral provider so the user can fetch a model list for a new
/// provider+key *before* saving. Nothing is persisted.
async fn provider_models(
    State(state): State<AppState>,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<ModelsResponse>> {
    let mut cfg = state.config.snapshot().await;
    let saved_endpoint = cfg.provider.endpoint.clone();
    apply_provider_patch(&mut cfg, &body, &state.install_key)?;
    // The stored key is only ever sent to the endpoint it was saved with. A
    // candidate pointing anywhere else must bring its own key (env-var keys,
    // which the user controls, still apply) — otherwise a paired caller
    // could steer the saved key to an arbitrary host and read it there.
    let explicit_key = body
        .get("provider")
        .and_then(|p| p.get("api_key"))
        .and_then(|k| k.as_str())
        .is_some();
    if cfg.provider.endpoint != saved_endpoint && !explicit_key {
        cfg.provider.api_key_enc = String::new();
    }
    let provider = crate::provider::build_provider(&cfg, &state.install_key)?;
    let models = provider.list_models().await?;
    Ok(Json(ModelsResponse { models }))
}

/// Report which credentials are detectable in the daemon's environment, so the
/// settings page can offer a one-click "no key needed" option.
///
/// Reflects ambient env vars only (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`).
async fn provider_detected() -> Json<DetectedCredentials> {
    fn present(var: &str) -> bool {
        std::env::var(var).map(|v| !v.is_empty()).unwrap_or(false)
    }
    Json(DetectedCredentials {
        anthropic: present("ANTHROPIC_API_KEY"),
        openai: present("OPENAI_API_KEY"),
    })
}

/// Start a ChatGPT sign-in: generate PKCE, bind OpenAI's registered callback
/// port, and hand back the authorize URL. The callback is awaited in the
/// background so the request returns immediately — the UI polls
/// `/v1/provider/chatgpt/status` to see it land.
///
/// Only ever reached when the user picks this provider kind: nothing falls
/// back to a subscription (`04-review-daemon.md` § ChatGPT subscription
/// provider).
async fn chatgpt_login(State(state): State<AppState>) -> Result<Json<ChatGptLoginResponse>> {
    use crate::provider::chatgpt_auth as auth;
    let token_path =
        crate::config::expand_path(&state.config.snapshot().await.provider.chatgpt_token_file);
    let pkce = auth::Pkce::generate();
    let state_param = uuid::Uuid::new_v4().simple().to_string();
    let url = auth::authorize_url(&pkce.challenge, &state_param);
    // Bind before returning the URL: if the port is taken, the user must hear
    // it now, not after signing in to a page whose redirect goes nowhere.
    let pending = auth::begin_callback(&state_param).await?;
    let verifier = pkce.verifier;
    tokio::spawn(async move {
        let client = reqwest::Client::new();
        match auth::finish_callback(pending, &client, &verifier).await {
            Ok(tokens) => {
                if let Err(e) = auth::save_tokens(&token_path, &tokens) {
                    tracing::error!(error = %e, "chatgpt sign-in: could not store tokens");
                }
            }
            Err(e) => tracing::warn!(error = %e, "chatgpt sign-in did not complete"),
        }
        auth::clear_pending();
    });
    Ok(Json(ChatGptLoginResponse { authorize_url: url }))
}

async fn chatgpt_status(State(state): State<AppState>) -> Json<ChatGptStatus> {
    use crate::provider::chatgpt_auth as auth;
    let path =
        crate::config::expand_path(&state.config.snapshot().await.provider.chatgpt_token_file);
    let tokens = auth::load_tokens(&path).ok().flatten();
    Json(ChatGptStatus {
        signed_in: tokens.is_some(),
        account_id: tokens.map(|t| t.account_id).filter(|a| !a.is_empty()),
        pending: auth::sign_in_pending(),
    })
}

/// What each provider kind reads from its config, so the UI can disable the
/// fields a kind ignores. Declared by the providers themselves
/// (`Provider::capabilities`), never guessed here from the kind string.
async fn provider_capabilities() -> Json<serde_json::Value> {
    let map: serde_json::Map<String, serde_json::Value> = crate::provider::PROVIDER_KINDS
        .iter()
        .filter_map(|k| {
            let caps = crate::provider::capabilities_for_kind(k)?;
            Some(((*k).to_string(), serde_json::to_value(caps).ok()?))
        })
        .collect();
    Json(serde_json::Value::Object(map))
}

/// Caps that suit a given context window. Read-only: the settings page fills the
/// form with these and the user saves them, so a model switch never rewrites
/// `review.toml` behind their back.
async fn limits_derive(
    axum::extract::Query(q): axum::extract::Query<DeriveQuery>,
) -> Result<Json<DerivedLimits>> {
    if q.context_tokens == 0 {
        return Err(Error::Validation("context_tokens must be positive".into()));
    }
    Ok(Json(crate::config::derive_limits(
        q.context_tokens,
        q.max_output_tokens,
    )))
}

#[derive(Deserialize)]
struct DeriveQuery {
    context_tokens: u64,
    /// The model's stated output ceiling, when it has one. Bounds the
    /// suggested `max_tokens`.
    #[serde(default)]
    max_output_tokens: Option<u64>,
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    // I1: report the real code-daemon state when the CLI wired in the
    // health hook; the mock fallback only exists for in-process tests.
    let code_daemon = if let Some(hook) = &state.health_hook {
        let snap = (hook)().await;
        CodeDaemonHealth {
            connected: snap.connected,
            version: snap.version,
        }
    } else {
        CodeDaemonHealth {
            connected: true,
            version: Some("mock".into()),
        }
    };
    Json(HealthResponse {
        ok: true,
        version: state.version.clone(),
        protocol_version: PROTOCOL_VERSION,
        code_daemon,
    })
}

async fn health_code_daemon(State(state): State<AppState>) -> Json<CodeDaemonHealthResponse> {
    if let Some(hook) = &state.health_hook {
        let snap = (hook)().await;
        return Json(CodeDaemonHealthResponse {
            connected: snap.connected,
            version: snap.version,
            last_error: snap.last_error,
            restart_count: snap.restart_count,
        });
    }
    Json(CodeDaemonHealthResponse {
        connected: true,
        version: Some("mock".into()),
        last_error: None,
        restart_count: 0,
    })
}

#[derive(Deserialize)]
struct PairBody {
    code: String,
    #[serde(default)]
    extension_origin: Option<String>,
}

async fn pair(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<PairBody>,
) -> Result<Response<axum::body::Body>> {
    match state.pairing.redeem_from(&body.code, peer.ip()).await {
        crate::pairing::RedeemOutcome::Ok => {}
        crate::pairing::RedeemOutcome::Invalid => {
            return Ok((StatusCode::UNAUTHORIZED, "unauthorized").into_response());
        }
        crate::pairing::RedeemOutcome::RateLimited => {
            // 429 with Retry-After in seconds, matching the failure-window
            // length. The extension surfaces this to the user.
            let mut resp = (StatusCode::TOO_MANY_REQUESTS, "rate limited").into_response();
            resp.headers_mut()
                .insert("retry-after", HeaderValue::from_static("60"));
            return Ok(resp);
        }
    }
    let token = new_token();
    state
        .store
        .add_browser(
            &token_hash(&token),
            &crate::browsers::name(user_agent(&headers)),
            body.extension_origin.as_deref().unwrap_or(""),
        )
        .await?;
    if let Some(origin) = body.extension_origin.clone() {
        // Persisted for bookkeeping / diagnostics only; CORS no longer keys on it.
        let snapshot = {
            let mut cfg = state.config.0.lock().await;
            cfg.server.extension_origin = origin;
            cfg.clone()
        };
        if let Some(path) = state.config_path.as_ref() {
            // Best-effort: the pairing itself succeeded; a failed write only
            // costs persistence across restarts.
            if let Err(e) = persist_config_atomic(&snapshot, path) {
                tracing::warn!(path = %path.display(), error = %e, "persist review.toml after pair");
            }
        }
    }
    Ok(Json(PairRedeemResponse {
        token,
        extension_origin: body
            .extension_origin
            .unwrap_or(state.extension_origin.clone()),
    })
    .into_response())
}

async fn list_browsers(State(state): State<AppState>) -> Result<Json<BrowsersResponse>> {
    Ok(Json(BrowsersResponse {
        browsers: state.store.list_browsers().await?,
    }))
}

/// Shut a browser out. The browsers that paired before each got its own token
/// share the daemon's, so that one is replaced: it can only end for all of them.
async fn unpair_browser(State(state): State<AppState>, Path(id): Path<i64>) -> Result<StatusCode> {
    if state.store.browser_is_shared(id).await? {
        state.token.replace()?;
    }
    state.store.remove_browser(id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The extension's own Unpair. Does nothing for a browser on the shared token,
/// which others may still be using.
async fn unpair_self(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
) -> Result<StatusCode> {
    if let Caller::Browser(hash) = caller {
        state.store.remove_browser_with(&hash).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Default)]
struct PairIssueBody {
    #[serde(default)]
    ttl_seconds: Option<u64>,
}

/// Token-authenticated issuer for one-time pairing codes. The CLIs
/// (`libre-cr pair` / `libre-cr-review pair`) call this so codes land in
/// the *running* daemon's `PairingStore` — issuing locally in either CLI
/// is meaningless, since the extension redeems against the daemon.
async fn pair_issue(
    State(state): State<AppState>,
    body: Option<Json<PairIssueBody>>,
) -> Result<Json<PairIssueResponse>> {
    // N2: the requested TTL is actually applied to the issued code, not
    // just echoed back. Clamped to 30 s ..= 15 min.
    let ttl = body
        .and_then(|Json(b)| b.ttl_seconds)
        .unwrap_or(300)
        .clamp(30, 900);
    let code = state
        .pairing
        .issue_with_ttl(std::time::Duration::from_secs(ttl))
        .await;
    let expires_at_epoch_ms =
        (chrono::Utc::now() + chrono::Duration::seconds(ttl as i64)).timestamp_millis();
    Ok(Json(PairIssueResponse {
        code,
        expires_at_epoch_ms,
    }))
}

async fn verbs() -> Json<Vec<VerbDescriptor>> {
    Json(catalog_descriptors())
}

#[cfg(test)]
mod patch_tests {
    use super::*;

    /// A checkout that exists but is behind the PR head must not be treated as
    /// ready: the session waits for the fetch instead of answering from code
    /// the page no longer shows.
    #[test]
    fn a_worktree_behind_the_pr_head_is_not_ready() {
        let (old, new) = (Some("aaa"), Some("bbb"));
        // Never prepared: wait, and it is a first clone.
        let pending = Some("worktree_pending");
        assert_eq!(worktree_wait(false, false, None, new), pending);
        // Prepared and on the commit the page shows: go.
        assert_eq!(worktree_wait(true, true, new, new), None);
        // Prepared, but on an older commit: wait, and call it an update.
        let updating = Some("worktree_updating");
        assert_eq!(worktree_wait(true, true, old, new), updating);
        assert_eq!(worktree_wait(true, false, old, new), updating);
        // Prepared at an unknown commit — an older daemon, or a prepare that
        // could not report one. Refreshed rather than trusted.
        assert_eq!(worktree_wait(true, true, None, new), updating);
        // The page states no SHA: nothing to compare, so nothing to redo.
        assert_eq!(worktree_wait(true, true, old, None), None);
    }

    /// The right commit says nothing about the base branch, which only a
    /// prepare refreshes.
    #[test]
    fn a_worktree_from_an_earlier_run_is_checked_once() {
        let sha = Some("aaa");
        let checking = Some("worktree_checking");
        assert_eq!(worktree_wait(true, false, sha, sha), checking);
        assert_eq!(worktree_wait(true, false, sha, None), checking);
        assert_eq!(worktree_wait(true, true, sha, sha), None);
    }

    /// The failure this replaced: the same SHA arriving twice used to read as
    /// "nothing changed" even when the checkout had never been moved to it.
    #[test]
    fn a_recorded_sha_does_not_make_an_unfetched_checkout_look_current() {
        // Page and stored head agree — the old check's "no change" case — but
        // the worktree is still on the previous commit.
        assert_eq!(
            worktree_wait(true, true, Some("old"), Some("new")),
            Some("worktree_updating")
        );
    }

    /// `save_tokens` creates or truncates whatever path this names, so a
    /// caller holding the bearer token must not be able to choose it over
    /// HTTP — it is `review.toml` only. (CodeRabbit, PR #6: path traversal.)
    #[test]
    fn provider_patch_cannot_move_the_chatgpt_token_file() {
        let mut cfg = crate::config::Config::default();
        let before = cfg.provider.chatgpt_token_file.clone();
        let key = crate::storage::InstallKey::from_bytes([0u8; 32]);
        apply_provider_patch(
            &mut cfg,
            &json!({"provider": {
                "model": "gpt-5.6-sol",
                "chatgpt_token_file": "/etc/cron.d/anything",
            }}),
            &key,
        )
        .unwrap();
        assert_eq!(
            cfg.provider.model, "gpt-5.6-sol",
            "other fields still apply"
        );
        assert_eq!(cfg.provider.chatgpt_token_file, before);
    }
}
