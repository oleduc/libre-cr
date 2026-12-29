//! A stored turn as the chat messages a client sees.

use libre_cr_common::chat::{
    tool_preview, ChatMessage, ChatRole, MessagePart, MessageStatus, ToolPart, ToolStatus,
};
use libre_cr_common::ws_frames::UsageTally;

use crate::storage::{answer_steps, ToolTrace, Turn, TurnKind, TurnStatus};

/// Id of the reviewer's message. The answer keeps the turn's own id: notes
/// refer to answers by it, and it is what a search hit names.
pub fn user_message_id(turn_id: &str) -> String {
    format!("{turn_id}.user")
}

/// One turn is two messages (what was asked, what was answered); a note is one.
pub fn messages(turn: &Turn, traces: &[ToolTrace]) -> Vec<ChatMessage> {
    match turn.kind {
        TurnKind::Note => vec![note(turn)],
        TurnKind::Question => vec![user_message(turn), assistant_message(turn, traces)],
    }
}

fn note(turn: &Turn) -> ChatMessage {
    ChatMessage {
        severity: turn.severity.map(|s| s.as_str().to_string()),
        source_message_id: turn.source_turn_id.clone(),
        parts: written_parts(turn, turn.user_content.as_deref()),
        ..blank(turn, turn.turn_id.clone(), ChatRole::Note)
    }
}

fn user_message(turn: &Turn) -> ChatMessage {
    ChatMessage {
        action: turn.verb.clone(),
        parts: written_parts(turn, turn.question.as_deref()),
        ..blank(turn, user_message_id(&turn.turn_id), ChatRole::User)
    }
}

pub fn assistant_message(turn: &Turn, traces: &[ToolTrace]) -> ChatMessage {
    let (answer, error) = turn.answer_and_error();
    let mut parts = Vec::new();
    for step in answer_steps(answer, traces) {
        if !step.text.is_empty() {
            parts.push(MessagePart::Text {
                text: step.text.to_string(),
            });
        }
        parts.extend(step.calls.iter().map(|t| MessagePart::Tool(tool_part(t))));
    }
    ChatMessage {
        status: match turn.status {
            TurnStatus::Ok => MessageStatus::Complete,
            TurnStatus::Cancelled => MessageStatus::Stopped,
            TurnStatus::Error => MessageStatus::Error,
        },
        parts,
        error: error.map(str::to_string),
        usage: Some(UsageTally {
            input_tokens: turn.usage_in as u64,
            output_tokens: turn.usage_out as u64,
        }),
        ..blank(turn, turn.turn_id.clone(), ChatRole::Assistant)
    }
}

fn tool_part(t: &ToolTrace) -> ToolPart {
    let (preview, result_chars) = tool_preview(&t.output_json);
    ToolPart {
        call_id: t.trace_id.clone(),
        name: t.tool_name.clone(),
        input: t.input_json.clone(),
        status: tool_status(t.ok),
        preview,
        result_chars,
        truncated_from: t.truncated_from.map(|n| n as u64),
        duration_ms: t.duration_ms,
    }
}

pub fn tool_status(ok: bool) -> ToolStatus {
    if ok {
        ToolStatus::Ok
    } else {
        ToolStatus::Error
    }
}

/// What the reviewer pointed at, then what they wrote.
fn written_parts(turn: &Turn, text: Option<&str>) -> Vec<MessagePart> {
    let context = turn
        .selection
        .clone()
        .map(|selection| MessagePart::Context { selection });
    let text = text.map(|t| MessagePart::Text {
        text: t.to_string(),
    });
    context.into_iter().chain(text).collect()
}

fn blank(turn: &Turn, id: String, role: ChatRole) -> ChatMessage {
    ChatMessage {
        id,
        role,
        status: MessageStatus::Complete,
        parts: Vec::new(),
        created_at: turn.created_at,
        action: None,
        error: None,
        usage: None,
        severity: None,
        source_message_id: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(status: TurnStatus, answer: &str) -> Turn {
        Turn {
            turn_id: "t_1".into(),
            session_id: "s".into(),
            ordinal: 1,
            kind: TurnKind::Question,
            status,
            verb: Some("find_callers".into()),
            question: Some("who calls this?".into()),
            selection: Some(libre_cr_common::Selection::Line {
                file: "a.rs".into(),
                line: 3,
                text: None,
            }),
            answer: Some(answer.into()),
            user_content: None,
            severity: None,
            usage_in: 5,
            usage_out: 6,
            created_at: 9,
            source_turn_id: None,
            error: None,
        }
    }

    fn call(n: i64, round: i64, answer_offset: i64) -> ToolTrace {
        ToolTrace {
            trace_id: format!("tr_{n}"),
            turn_id: "t_1".into(),
            ordinal: n,
            tool_name: "grep".into(),
            input_json: serde_json::json!({}),
            output_json: serde_json::json!({"n": n}),
            duration_ms: 1,
            ok: true,
            round,
            answer_offset,
            truncated_from: None,
        }
    }

    fn outline(m: &ChatMessage) -> Vec<String> {
        m.parts
            .iter()
            .map(|p| match p {
                MessagePart::Text { text } => text.clone(),
                MessagePart::Context { selection } => format!("@{}", selection.file()),
                MessagePart::Tool(t) => format!("#{}", t.call_id),
            })
            .collect()
    }

    #[test]
    fn a_turn_is_a_user_message_with_its_context_and_an_answer_with_calls_in_place() {
        let t = turn(TurnStatus::Ok, "Looking. Found it.");
        let m = messages(&t, &[call(1, 1, 8), call(2, 1, 8), call(3, 2, 8)]);
        assert_eq!(m[0].role, ChatRole::User);
        assert_eq!(m[0].id, "t_1.user");
        assert_eq!(m[0].action.as_deref(), Some("find_callers"));
        assert_eq!(outline(&m[0]), ["@a.rs", "who calls this?"]);
        assert_eq!(m[1].role, ChatRole::Assistant);
        assert_eq!(m[1].id, "t_1");
        assert_eq!(
            outline(&m[1]),
            ["Looking.", "#tr_1", "#tr_2", "#tr_3", " Found it."]
        );
    }

    #[test]
    fn a_failed_turn_keeps_its_text_apart_from_its_error() {
        let mut t = turn(TurnStatus::Error, "Half an ans");
        t.error = Some("provider rate limited".into());
        let m = assistant_message(&t, &[]);
        assert_eq!(m.status, MessageStatus::Error);
        assert_eq!(m.error.as_deref(), Some("provider rate limited"));
        assert_eq!(outline(&m), ["Half an ans"]);

        // Rows from before the error had its own column carry it in the text.
        let old = turn(
            TurnStatus::Error,
            "Half an ans\n\n_(turn failed: provider rate limited)_",
        );
        let m = assistant_message(&old, &[]);
        assert_eq!(m.error.as_deref(), Some("provider rate limited"));
        assert_eq!(outline(&m), ["Half an ans"]);
    }
}
