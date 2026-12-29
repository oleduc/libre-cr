//! The conversation as it crosses the wire: a list of messages, each a list of
//! parts. The same [`ChatMessage`] describes the history in
//! `GET /v1/sessions/:id` and the finished answer in the `message_done` frame,
//! so a client renders both with one piece of code.
//!
//! Mirrored by `extension/utils/daemon/frames.ts`.

use serde::{Deserialize, Serialize};

use crate::selection::Selection;
use crate::ws_frames::UsageTally;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChatRole {
    User,
    Assistant,
    /// Something the reviewer wrote down for themselves. Part of the timeline,
    /// never sent to the model.
    Note,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MessageStatus {
    Complete,
    /// The reviewer stopped the answer, or the connection went away.
    Stopped,
    Error,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Ok,
    Error,
}

/// One tool call together with what it returned.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ToolPart {
    pub call_id: String,
    pub name: String,
    pub input: serde_json::Value,
    pub status: ToolStatus,
    /// The head of the serialized result, for display. See [`tool_preview`].
    pub preview: String,
    /// Size of the whole result in chars.
    pub result_chars: u64,
    /// Original size in chars when the model received a shortened result;
    /// absent when it received all of it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated_from: Option<u64>,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MessagePart {
    Text {
        text: String,
    },
    /// What the reviewer was pointing at. It belongs to the message it was
    /// sent with, and stays with it in the history.
    Context {
        selection: Selection,
    },
    Tool(ToolPart),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChatMessage {
    pub id: String,
    pub role: ChatRole,
    pub status: MessageStatus,
    /// In the order they happened: an answer's text and its tool calls
    /// interleave.
    pub parts: Vec<MessagePart>,
    pub created_at: i64,
    /// The quick action a user message was sent with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// Why an assistant message has status `error`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageTally>,
    /// Notes only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    /// Notes only: the answer the note was saved from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_message_id: Option<String>,
}

/// Chars of a tool result a client receives. The model's copy and the stored
/// copy are bounded separately; this one is only ever looked at.
pub const TOOL_PREVIEW_CHARS: usize = 2_000;

/// The head of a tool result, and the size of the whole.
pub fn tool_preview(result: &serde_json::Value) -> (String, u64) {
    let serialized = result.to_string();
    let total = serialized.chars().count();
    if total <= TOOL_PREVIEW_CHARS {
        return (serialized, total as u64);
    }
    (
        serialized.chars().take(TOOL_PREVIEW_CHARS).collect(),
        total as u64,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_has_the_shape_the_extension_reads() {
        let m = ChatMessage {
            id: "t_1".into(),
            role: ChatRole::Assistant,
            status: MessageStatus::Stopped,
            parts: vec![
                MessagePart::Text { text: "hi".into() },
                MessagePart::Tool(ToolPart {
                    call_id: "c".into(),
                    name: "grep".into(),
                    input: serde_json::json!({"pattern": "x"}),
                    status: ToolStatus::Ok,
                    preview: "{}".into(),
                    result_chars: 2,
                    truncated_from: None,
                    duration_ms: 3,
                }),
            ],
            created_at: 7,
            action: None,
            error: None,
            usage: None,
            severity: None,
            source_message_id: None,
        };
        assert_eq!(
            serde_json::to_value(&m).unwrap(),
            serde_json::json!({
                "id": "t_1",
                "role": "assistant",
                "status": "stopped",
                "parts": [
                    {"type": "text", "text": "hi"},
                    {"type": "tool", "call_id": "c", "name": "grep",
                     "input": {"pattern": "x"}, "status": "ok", "preview": "{}",
                     "result_chars": 2, "duration_ms": 3},
                ],
                "created_at": 7,
            })
        );
    }

    #[test]
    fn preview_is_cut_on_chars_and_reports_the_whole_size() {
        let (short, n) = tool_preview(&serde_json::json!({"a": 1}));
        assert_eq!((short.as_str(), n), ("{\"a\":1}", 7));
        let (long, n) = tool_preview(&serde_json::json!("é".repeat(5_000)));
        assert_eq!(long.chars().count(), TOOL_PREVIEW_CHARS);
        assert_eq!(n, 5_002, "the quotes count too");
    }
}
