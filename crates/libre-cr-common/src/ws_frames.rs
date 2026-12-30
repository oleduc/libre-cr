// review daemon
//! WebSocket frame types exchanged on `/v1/sessions/:id/chat`.
//!
//! One connection carries one exchange: the client sends a `message`, the
//! daemon streams the answer and ends it with exactly one `message_done` (or
//! an `error` when no answer could be started). The daemon holds the
//! conversation, so the client never sends earlier messages back.
//!
//! Per `04-review-daemon.md` § HTTP / WebSocket API and
//! `09-presentation-tools.md` § Protocol.

use serde::{Deserialize, Serialize};

use crate::chat::{ChatMessage, MessagePart, ToolStatus};

/// Tokens one answer used.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct UsageTally {
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
}

/// Server → client frame.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerFrame {
    /// The message was accepted and an answer is on its way. Carries the ids
    /// both will have in the history.
    MessageStart {
        user_message_id: String,
        message_id: String,
    },
    TextDelta {
        text: String,
    },
    ToolCall {
        call_id: String,
        name: String,
        input: serde_json::Value,
    },
    ToolResult {
        call_id: String,
        status: ToolStatus,
        /// The head of the serialized result.
        preview: String,
        result_chars: u64,
        /// Original size in chars when the result handed to the model was
        /// truncated by the context caps; absent when it went through whole.
        /// The panel surfaces this so a shortened answer is never silent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        truncated_from: Option<u64>,
        duration_ms: i64,
    },
    PresentationCall {
        call_id: String,
        tool: String,
        input: serde_json::Value,
    },
    /// The answer as stored, whatever way it ended (`message.status`). It
    /// replaces what the client put together from the deltas.
    MessageDone {
        message: ChatMessage,
    },
    /// The message was refused, or the answer could not be stored.
    Error {
        message: String,
        recoverable: bool,
    },
}

/// Client → server frame. The first one must be `message`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientFrame {
    Message {
        /// One text part, and at most one context part.
        parts: Vec<MessagePart>,
        /// Id of a quick action (`GET /v1/verbs`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        action: Option<String>,
        /// When `true`, the daemon excludes presentation tools from this
        /// answer, so the model can't emit `presentation_call` frames.
        #[serde(default)]
        mute_presentations: bool,
    },
    PresentationResult {
        call_id: String,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    /// End the answer here. What was written so far is kept and comes back in
    /// `message_done` with status `stopped`.
    Stop,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_frame_text_delta_serializes() {
        let f = ServerFrame::TextDelta {
            text: "hello".into(),
        };
        let s = serde_json::to_string(&f).unwrap();
        assert!(s.contains("\"type\":\"text_delta\""));
        assert!(s.contains("\"text\":\"hello\""));
    }

    #[test]
    fn a_message_frame_carries_its_context() {
        let f: ClientFrame = serde_json::from_value(serde_json::json!({
            "type": "message",
            "parts": [
                {"type": "context", "selection": {"kind": "line", "file": "a.rs", "line": 3}},
                {"type": "text", "text": "why?"},
            ],
        }))
        .unwrap();
        let ClientFrame::Message {
            parts,
            action,
            mute_presentations,
        } = f
        else {
            panic!("expected a message");
        };
        assert_eq!(parts.len(), 2);
        assert!(
            matches!(&parts[0], MessagePart::Context { selection } if selection.file() == "a.rs")
        );
        assert_eq!(action, None);
        assert!(!mute_presentations, "omitting the flag means not muted");
    }

    #[test]
    fn stop_is_a_bare_frame() {
        let f: ClientFrame = serde_json::from_str(r#"{"type":"stop"}"#).unwrap();
        assert!(matches!(f, ClientFrame::Stop));
    }

    #[test]
    fn presentation_result_round_trip() {
        let f = ClientFrame::PresentationResult {
            call_id: "p_1".into(),
            ok: true,
            result: Some(serde_json::json!({"effect_id":"h_1"})),
            error: None,
            message: None,
        };
        let s = serde_json::to_string(&f).unwrap();
        let b: ClientFrame = serde_json::from_str(&s).unwrap();
        assert!(matches!(
            b,
            ClientFrame::PresentationResult { call_id, ok: true, .. } if call_id == "p_1"
        ));
    }
}
