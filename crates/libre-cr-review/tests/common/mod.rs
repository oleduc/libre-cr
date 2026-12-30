//! Shared test harness: spin up the server **in-process** on an ephemeral
//! port. This is fine for integration coverage of the axum router.
//!
//! Real-binary E2E suites live in the `libre-cr-e2e` crate, not here.

#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::Arc;

use libre_cr_review::config::{Config, ScriptedEvent};
use libre_cr_review::pairing::PairingStore;
use libre_cr_review::provider::{MockProvider, Provider, StreamEvent};
use libre_cr_review::server::{serve, AppState, AppStateBuilder, ConfigStore, ListenInfo};
use libre_cr_review::storage::{InstallKey, Store, ToolTrace, Turn, TurnKind, TurnStatus};
use libre_cr_review::tools::code_daemon::{CodeDaemonClient, MockCodeDaemonClient};

pub struct Harness {
    pub addr: SocketAddr,
    pub token: String,
    pub pairing: PairingStore,
    pub store: Store,
    pub _task: tokio::task::JoinHandle<std::io::Result<()>>,
}

/// A minimal question turn, for tests that seed history directly.
pub fn question_turn(session_id: &str, turn_id: &str, question: &str) -> Turn {
    Turn {
        turn_id: turn_id.into(),
        session_id: session_id.into(),
        ordinal: 0,
        kind: TurnKind::Question,
        status: TurnStatus::Ok,
        verb: None,
        question: Some(question.into()),
        selection: None,
        answer: Some("because".into()),
        user_content: None,
        severity: None,
        usage_in: 0,
        usage_out: 0,
        created_at: chrono::Utc::now().timestamp_millis(),
        source_turn_id: None,
        error: None,
    }
}

pub fn trace(
    turn_id: &str,
    ordinal: i64,
    tool: &str,
    input: serde_json::Value,
    ok: bool,
) -> ToolTrace {
    ToolTrace {
        trace_id: format!("tr_{turn_id}_{ordinal}"),
        turn_id: turn_id.into(),
        ordinal,
        tool_name: tool.into(),
        input_json: input,
        output_json: serde_json::json!({}),
        duration_ms: 1,
        ok,
        round: 1,
        answer_offset: 0,
        truncated_from: None,
    }
}

pub async fn start_server_with_script(script: Vec<ScriptedEvent>) -> Harness {
    start_server_with_provider(Arc::new(MockProvider::new(script))).await
}

pub async fn start_server_default() -> Harness {
    start_server_with_provider(Arc::new(MockProvider::new(vec![]))).await
}

/// A server whose `chatgpt` token file points somewhere disposable. The path
/// is config-file-only (it is not in the HTTP patch, by design — `save_tokens`
/// truncates whatever it names), so a test that must not touch the developer's
/// real sign-in sets it here.
pub async fn start_server_with_chatgpt_token_file(path: &std::path::Path) -> Harness {
    let mut cfg = Config::default();
    cfg.mock.code_intel = true;
    cfg.provider.chatgpt_token_file = path.to_string_lossy().into_owned();
    start_server_with(cfg, Arc::new(MockProvider::new(vec![])), None).await
}

pub async fn start_server_with_provider(provider: Arc<dyn Provider>) -> Harness {
    let mut cfg = Config::default();
    cfg.mock.code_intel = true;
    start_server_with(cfg, provider, None).await
}

/// Fully-parameterized harness: custom config (e.g. a scripted
/// `mock.provider_script` the daemon rebuilds from on `POST /v1/config`)
/// and an optional on-disk `review.toml` path for persistence assertions.
pub async fn start_server_with(
    cfg: Config,
    provider: Arc<dyn Provider>,
    config_path: Option<std::path::PathBuf>,
) -> Harness {
    serve_with(cfg, provider, config_path, Arc::new(MockCodeDaemonClient)).await
}

pub async fn start_server_with_code_daemon(code_daemon: Arc<dyn CodeDaemonClient>) -> Harness {
    let provider = Arc::new(MockProvider::new(vec![]));
    serve_with(Config::default(), provider, None, code_daemon).await
}

/// Start a server on `bind`, for tests about the port itself.
pub async fn serve_on(bind: SocketAddr) -> libre_cr_review::error::Result<ListenInfo> {
    let state = build_state(
        Store::open_in_memory().unwrap(),
        Config::default(),
        Arc::new(MockProvider::new(vec![])),
        None,
        Arc::new(MockCodeDaemonClient),
    );
    serve(state, bind).await
}

fn build_state(
    store: Store,
    cfg: Config,
    provider: Arc<dyn Provider>,
    config_path: Option<std::path::PathBuf>,
    code_daemon: Arc<dyn CodeDaemonClient>,
) -> AppState {
    AppStateBuilder {
        store,
        config: ConfigStore::new(cfg),
        provider,
        code_daemon,
        token: "test-token".into(),
        token_file: None,
        extension_origin: String::new(),
        install_key: Arc::new(InstallKey::from_bytes([0u8; 32])),
        health_hook: None,
        config_path,
    }
    .build()
}

async fn serve_with(
    cfg: Config,
    provider: Arc<dyn Provider>,
    config_path: Option<std::path::PathBuf>,
    code_daemon: Arc<dyn CodeDaemonClient>,
) -> Harness {
    let store = Store::open_in_memory().unwrap();
    let state = build_state(store.clone(), cfg, provider, config_path, code_daemon);
    let pairing = state.pairing.clone();
    let bind: SocketAddr = "127.0.0.1:0".parse().unwrap();
    let ListenInfo { addr, task } = serve(state, bind).await.unwrap();
    Harness {
        addr,
        token: "test-token".into(),
        pairing,
        store,
        _task: task,
    }
}

pub fn happy_two_round_script() -> Vec<ScriptedEvent> {
    vec![
        ScriptedEvent {
            delay_ms: 0,
            event: StreamEvent::TextDelta {
                text: "Looking…".into(),
            },
        },
        ScriptedEvent {
            delay_ms: 0,
            event: StreamEvent::ToolUse {
                id: "t1".into(),
                name: "grep".into(),
                input: serde_json::json!({"query":"bcryptHash"}),
            },
        },
        ScriptedEvent {
            delay_ms: 0,
            event: StreamEvent::Done {
                input_tokens: 1,
                output_tokens: 2,
                stop_reason: "tool_use".into(),
            },
        },
        ScriptedEvent {
            delay_ms: 0,
            event: StreamEvent::TextDelta {
                text: "Found 1 match.".into(),
            },
        },
        ScriptedEvent {
            delay_ms: 0,
            event: StreamEvent::Done {
                input_tokens: 3,
                output_tokens: 4,
                stop_reason: "end_turn".into(),
            },
        },
    ]
}
