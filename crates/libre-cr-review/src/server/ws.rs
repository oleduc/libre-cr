//! `WS /v1/sessions/:id/chat` handler.

use std::sync::Arc;

use async_trait::async_trait;
use axum::{
    extract::{
        ws::{Message as WsMessage, WebSocket},
        Path, State, WebSocketUpgrade,
    },
    response::Response,
    Extension,
};
use futures::{
    stream::{SplitSink, SplitStream},
    SinkExt, StreamExt,
};
use libre_cr_common::chat::MessagePart;
use libre_cr_common::ws_frames::{ClientFrame, ServerFrame};
use tokio::sync::{oneshot, Mutex};

use crate::agent::{run_turn, FrameSink, TurnContext, TurnInput};
use crate::error::{Error, Result};
use crate::tools::code_daemon::CodeDaemonClient;
use crate::tools::internal::InternalContext;
use crate::tools::presentation::{
    FrameOut, PendingCalls, PresentationCallFrame, PresentationDispatcher, PresentationOutcome,
};
use crate::tools::ToolRouter;

use super::auth::Caller;
use super::state::{AppState, BusySessions};

/// RAII claim on a session's single-flight answer slot (N4). The claim is a
/// single check-and-insert under one lock acquisition (no TOCTOU), and the
/// release runs in `Drop`, so failed upgrades, early handler errors, and
/// panics all free the slot instead of 409-ing the session forever.
pub(crate) struct BusyGuard {
    set: BusySessions,
    session_id: String,
}

impl BusyGuard {
    /// Atomically claim `session_id`. `None` when an answer is already
    /// being written for it.
    pub(crate) fn try_claim(set: &BusySessions, session_id: &str) -> Option<Self> {
        let mut g = set.lock().expect("busy_sessions lock poisoned");
        if !g.insert(session_id.to_string()) {
            return None;
        }
        Some(Self {
            set: set.clone(),
            session_id: session_id.to_string(),
        })
    }
}

impl Drop for BusyGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = self.set.lock() {
            g.remove(&self.session_id);
        }
    }
}

pub async fn ws_chat_handler(
    State(state): State<AppState>,
    Path(session_id): Path<String>,
    Extension(caller): Extension<Caller>,
    ws: WebSocketUpgrade,
) -> std::result::Result<Response, Error> {
    let Some(guard) = BusyGuard::try_claim(&state.busy_sessions, &session_id) else {
        return Err(Error::Conflict(
            "this conversation is already being answered".into(),
        ));
    };
    // The guard moves into the upgrade future: if the upgrade never
    // completes, axum drops the future (and the guard) instead of running
    // it — the slot is still released.
    Ok(ws.on_upgrade(move |socket| handle_ws(state, session_id, caller, socket, guard)))
}

type WsReader = SplitStream<WebSocket>;
type WsSink = Arc<Mutex<SplitSink<WebSocket, WsMessage>>>;

struct WebSocketFrameSink {
    sink: WsSink,
    /// The session's slot, given up just before the client hears the answer
    /// is over: its next message may arrive before this connection is gone.
    slot: std::sync::Mutex<Option<BusyGuard>>,
}

#[async_trait]
impl FrameSink for WebSocketFrameSink {
    /// Never fails: a client that went away is noticed by the reader, which
    /// stops the turn. Failing here too would race it and record a stopped
    /// answer as a broken one.
    async fn send(&self, frame: ServerFrame) -> Result<()> {
        if matches!(frame, ServerFrame::MessageDone { .. }) {
            self.slot.lock().expect("slot lock poisoned").take();
        }
        let s = serde_json::to_string(&frame)?;
        if let Err(e) = self.sink.lock().await.send(WsMessage::Text(s.into())).await {
            tracing::debug!(error = %e, "client is gone");
        }
        Ok(())
    }
}

struct WsPresentationOut {
    sink: WsSink,
}

#[async_trait]
impl FrameOut for WsPresentationOut {
    async fn send_presentation_call(&self, frame: PresentationCallFrame) -> Result<()> {
        let f = ServerFrame::PresentationCall {
            call_id: frame.call_id,
            tool: frame.tool,
            input: frame.input,
        };
        let s = serde_json::to_string(&f)?;
        self.sink
            .lock()
            .await
            .send(WsMessage::Text(s.into()))
            .await
            .map_err(|e| Error::Internal(format!("ws send: {e}")))?;
        Ok(())
    }
}

async fn handle_ws(
    state: AppState,
    session_id: String,
    caller: Caller,
    ws: WebSocket,
    guard: BusyGuard,
) {
    let (writer, reader) = ws.split();
    let writer: WsSink = Arc::new(Mutex::new(writer));
    let sink = WebSocketFrameSink {
        sink: writer.clone(),
        slot: std::sync::Mutex::new(Some(guard)),
    };
    if let Err(e) = answer(state, session_id, caller, reader, writer.clone(), &sink).await {
        tracing::warn!(error = %e, "no answer");
        let _ = sink.error(&e.to_string(), false).await;
    }
    let _ = writer.lock().await.send(WsMessage::Close(None)).await;
}

/// The next frame as text. `None` once the client is gone.
async fn next_text(reader: &mut WsReader) -> Option<String> {
    loop {
        match reader.next().await? {
            Ok(WsMessage::Text(s)) => return Some(s.to_string()),
            Ok(WsMessage::Binary(b)) => return Some(String::from_utf8_lossy(&b).to_string()),
            Ok(WsMessage::Close(_)) | Err(_) => return None,
            Ok(_) => {}
        }
    }
}

/// The turn a `message` frame asks for.
fn turn_input(parts: Vec<MessagePart>, action: Option<String>) -> Result<TurnInput> {
    let mut texts = Vec::new();
    let mut selections = Vec::new();
    for part in parts {
        match part {
            MessagePart::Text { text } => texts.push(text),
            MessagePart::Context { selection } => selections.push(selection),
            MessagePart::Tool(_) => {
                return Err(Error::Validation(
                    "a message cannot carry tool calls".into(),
                ))
            }
        }
    }
    let text = texts.join("\n\n");
    if text.trim().is_empty() {
        return Err(Error::Validation("the message is empty".into()));
    }
    if selections.len() > 1 {
        return Err(Error::Validation(
            "a message can carry one selection at most".into(),
        ));
    }
    let selection = selections.pop();
    // Defensive: the extension grays out actions its selection does not fit.
    if let Some(action) = &action {
        crate::verbs::validate_selection(action, selection.as_ref())?;
    }
    Ok(TurnInput {
        text,
        selection,
        action,
    })
}

/// Read the message and answer it. `Err` when there is no answer to show for
/// it; a failed answer is still an answer.
async fn answer(
    state: AppState,
    session_id: String,
    caller: Caller,
    mut reader: WsReader,
    writer: WsSink,
    sink: &WebSocketFrameSink,
) -> Result<()> {
    let first = next_text(&mut reader)
        .await
        .ok_or_else(|| Error::Validation("closed before a message was sent".into()))?;
    // The browser may have been unpaired since it connected.
    if !caller.still_allowed(&state).await? {
        return Err(Error::Unauthorized);
    }
    let ClientFrame::Message {
        parts,
        action,
        mute_presentations,
    } = serde_json::from_str(&first)?
    else {
        return Err(Error::Validation(
            "the first frame must be a message".into(),
        ));
    };
    let input = turn_input(parts, action)?;

    let sess = state
        .store
        .get_session(&session_id)
        .await?
        .ok_or(Error::NotFound)?;

    // Presentation dispatcher with WS sink.
    let pending = PendingCalls::new();
    let presentation = Arc::new(PresentationDispatcher::new(
        Arc::new(WsPresentationOut {
            sink: writer.clone(),
        }),
        pending.clone(),
    ));

    let code_schemas = state.code_daemon.list_tools().await?;
    let internal = InternalContext {
        session_id: session_id.clone(),
        pr_data: sess.pr_data.clone(),
        selection: input.selection.clone(),
        store: state.store.clone(),
    };
    let mut router: ToolRouter = ToolRouter::new(
        Arc::clone(&state.code_daemon as &Arc<dyn CodeDaemonClient>),
        code_schemas,
        internal,
        sess.worktree_path.clone(),
    )
    .with_repo_id(sess.repo_id.clone());
    // E1: a muted turn never registers the presentation tools, so the model
    // cannot emit presentation_call frames at all (same mechanism as the
    // config-level disable: no dispatcher attached → tools not offered).
    if !mute_presentations {
        router = router.with_presentation(presentation.clone());
    }

    let cfg = state.config.snapshot().await;
    let ctx = TurnContext {
        session_id,
        // RC1: pick up the provider as of this turn, not the startup one.
        provider: state.provider.get().await,
        router,
        store: state.store.clone(),
        limits: cfg.limits.clone(),
        global_instructions: cfg.global_instructions.text.clone(),
    };

    // Everything else the client sends. `stop_rx` resolves on a `stop` frame,
    // and also when the task ends because the client went away. The task reads
    // on after a stop, so that late frames cannot upset the closing handshake.
    let (stop_tx, stop_rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let mut stop_tx = Some(stop_tx);
        while let Some(text) = next_text(&mut reader).await {
            match serde_json::from_str::<ClientFrame>(&text) {
                Ok(ClientFrame::Stop) => {
                    stop_tx.take();
                }
                Ok(ClientFrame::PresentationResult {
                    call_id,
                    ok,
                    result,
                    error,
                    message,
                }) => {
                    let value = if ok {
                        result.unwrap_or(serde_json::json!({}))
                    } else {
                        serde_json::json!({
                            "error": error.unwrap_or_default(),
                            "message": message.unwrap_or_default(),
                        })
                    };
                    pending
                        .deliver(&call_id, PresentationOutcome { ok, value })
                        .await;
                }
                Ok(ClientFrame::Message { .. }) => {
                    tracing::warn!("ignored a second message on one connection");
                }
                Err(e) => tracing::warn!(error = %e, "ignored an unreadable frame"),
            }
        }
        drop(stop_tx);
        pending.cancel_all().await;
    });

    run_turn(&ctx, input, sink, async {
        let _ = stop_rx.await;
    })
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn a_message_needs_words_and_carries_one_selection_at_most() {
        let text = |t: &str| MessagePart::Text { text: t.into() };
        let line = |n| MessagePart::Context {
            selection: libre_cr_common::Selection::Line {
                file: "a.rs".into(),
                line: n,
                text: None,
            },
        };
        let ok = turn_input(vec![line(3), text("why?")], None).unwrap();
        assert_eq!(ok.text, "why?");
        assert!(ok.selection.is_some());
        assert!(turn_input(vec![line(3), text("  ")], None).is_err());
        assert!(turn_input(vec![line(3), line(4), text("why?")], None).is_err());
        // `find_callers` needs a symbol.
        assert!(turn_input(vec![text("who?")], Some("find_callers".into())).is_err());
    }

    fn set() -> BusySessions {
        Arc::new(std::sync::Mutex::new(HashSet::new()))
    }

    #[test]
    fn busy_guard_claims_once_and_releases_on_drop() {
        let s = set();
        let g = BusyGuard::try_claim(&s, "s_1").expect("first claim");
        assert!(
            BusyGuard::try_claim(&s, "s_1").is_none(),
            "second claim must fail while the first is live"
        );
        // Different session unaffected.
        assert!(BusyGuard::try_claim(&s, "s_2").is_some());
        drop(g);
        assert!(
            BusyGuard::try_claim(&s, "s_1").is_some(),
            "slot must be free after drop"
        );
    }

    #[test]
    fn busy_guard_releases_on_panic() {
        let s = set();
        let s2 = s.clone();
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _g = BusyGuard::try_claim(&s2, "s_1").unwrap();
            panic!("handler blew up after claiming");
        }));
        assert!(r.is_err());
        assert!(
            BusyGuard::try_claim(&s, "s_1").is_some(),
            "slot must be free after a panic released the guard"
        );
    }
}
