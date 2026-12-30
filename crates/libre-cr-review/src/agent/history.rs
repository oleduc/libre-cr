//! The conversation so far, as the model sees it.
//!
//! Earlier exchanges are replayed as the messages they were made of: what the
//! reviewer wrote together with what they had selected, then the answer with
//! its tool calls and results as real tool messages. Stopped and failed
//! answers are part of the conversation too, and say how they ended.

use libre_cr_common::{Selection, Side};

use crate::config::Limits;
use crate::error::Result;
use crate::provider::{ContentBlock, Message, Role};
use crate::storage::{answer_steps, Store, ToolTrace, Turn, TurnKind, TurnStatus};

use super::loop_::clip_tool_result;

/// What is left of a tool result shortened to make room. Enough to recognise
/// what it was about.
const SHORTENED_RESULT_CHARS: usize = 500;

/// One turn as provider messages: the reviewer's, then the answer's.
struct Exchange {
    messages: Vec<Message>,
}

pub(super) async fn build(
    store: &Store,
    session_id: &str,
    limits: &Limits,
) -> Result<Vec<Message>> {
    let turns = store.list_turns(session_id).await?;
    let traces = store.traces_by_turn(session_id).await?;
    let mut exchanges: Vec<Exchange> = turns
        .iter()
        .filter(|t| t.kind == TurnKind::Question)
        .map(|t| {
            let traces = traces.get(&t.turn_id).map_or(&[][..], Vec::as_slice);
            exchange(t, traces, limits)
        })
        .collect();
    make_room(&mut exchanges, limits.max_history_chars);
    Ok(exchanges.into_iter().flat_map(|e| e.messages).collect())
}

fn exchange(turn: &Turn, traces: &[ToolTrace], limits: &Limits) -> Exchange {
    let (answer, error) = turn.answer_and_error();
    let mut messages = vec![user_message(
        turn.question.as_deref().unwrap_or_default(),
        turn.selection.as_ref(),
    )];
    // The store keeps whole results. Going through the same caps with the same
    // budget gives the model exactly what it was given the first time.
    let mut spent = 0usize;
    for step in answer_steps(answer, traces) {
        let mut blocks = Vec::new();
        if !step.text.trim().is_empty() {
            blocks.push(ContentBlock::Text {
                text: step.text.to_string(),
            });
        }
        if step.calls.is_empty() {
            // The end of the answer.
            let ending = match turn.status {
                TurnStatus::Cancelled => Some("[The reviewer stopped this answer here.]".into()),
                TurnStatus::Error => Some(format!(
                    "[This answer failed here: {}]",
                    error.unwrap_or("unknown error")
                )),
                // An assistant message cannot be empty.
                TurnStatus::Ok if blocks.is_empty() => Some("[No answer was written.]".into()),
                TurnStatus::Ok => None,
            };
            blocks.extend(ending.map(|text| ContentBlock::Text { text }));
            messages.push(Message {
                role: Role::Assistant,
                content: blocks,
            });
            continue;
        }
        blocks.extend(step.calls.iter().map(|t| ContentBlock::ToolUse {
            id: t.trace_id.clone(),
            name: t.tool_name.clone(),
            input: t.input_json.clone(),
        }));
        messages.push(Message {
            role: Role::Assistant,
            content: blocks,
        });
        messages.push(Message {
            role: Role::User,
            content: step
                .calls
                .iter()
                .map(|t| ContentBlock::ToolResult {
                    tool_use_id: t.trace_id.clone(),
                    content: clip_tool_result(&t.output_json.to_string(), limits, &mut spent).0,
                    is_error: !t.ok,
                })
                .collect(),
        });
    }
    Exchange { messages }
}

/// Get the conversation under `max_chars`: shorten tool results from the
/// oldest on, and if the words alone are still too much, leave out the oldest
/// exchanges. The newest one always stays.
fn make_room(exchanges: &mut Vec<Exchange>, max_chars: usize) {
    let mut total: usize = exchanges.iter().map(exchange_chars).sum();
    let results = exchanges
        .iter_mut()
        .flat_map(|e| &mut e.messages)
        .flat_map(|m| &mut m.content);
    for block in results {
        if total <= max_chars {
            return;
        }
        if let ContentBlock::ToolResult { content, .. } = block {
            let before = content.chars().count();
            if let Some(short) = shorten(content, before) {
                total = total - before + short.chars().count();
                *content = short;
            }
        }
    }
    let mut left_out = 0;
    while total > max_chars && left_out + 1 < exchanges.len() {
        total -= exchange_chars(&exchanges[left_out]);
        left_out += 1;
    }
    if left_out > 0 {
        exchanges.drain(..left_out);
        exchanges[0].messages[0].content.insert(
            0,
            ContentBlock::Text {
                text: "[Earlier messages of this conversation were left out to make room.]".into(),
            },
        );
    }
}

/// `None` when shortening would not make it any smaller.
fn shorten(content: &str, chars: usize) -> Option<String> {
    let head: String = content.chars().take(SHORTENED_RESULT_CHARS).collect();
    let short = format!(
        "{head}\n…[shortened from {chars} chars to make room. Call the tool again to see the rest.]"
    );
    (short.chars().count() < chars).then_some(short)
}

fn exchange_chars(e: &Exchange) -> usize {
    e.messages
        .iter()
        .flat_map(|m| &m.content)
        .map(|b| match b {
            ContentBlock::Text { text } => text.chars().count(),
            ContentBlock::ToolUse { name, input, .. } => {
                name.chars().count() + input.to_string().chars().count()
            }
            ContentBlock::ToolResult { content, .. } => content.chars().count(),
        })
        .sum()
}

/// A reviewer's message: what they were pointing at, then what they wrote.
pub(super) fn user_message(question: &str, selection: Option<&Selection>) -> Message {
    let mut text = String::new();
    if let Some(s) = selection {
        text.push_str(&format!(
            "[Selection: {} in {}]\n",
            match s {
                Selection::Line { line, .. } => format!("line {line}"),
                Selection::Range {
                    start_line,
                    end_line,
                    ..
                } => format!("lines {start_line}-{end_line}"),
                Selection::Symbol {
                    identifier, line, ..
                } => format!("symbol `{identifier}` (line {line})"),
                Selection::Comment { line, side, .. } => format!(
                    "review comment on line {line} ({} side)",
                    match side {
                        Side::Left => "old",
                        Side::Right => "new",
                    }
                ),
            },
            s.file()
        ));
        // The exact selected text, so "this line" can never mean another line.
        // A comment selection quotes the thread instead — the concern itself
        // is the evidence, and the anchor above says where it points.
        let snippet = match s {
            Selection::Line { text, .. }
            | Selection::Range { text, .. }
            | Selection::Symbol { text, .. } => text.clone(),
            Selection::Comment { comments, .. } => Some(
                comments
                    .iter()
                    .map(|c| format!("@{}: {}", c.author, c.body))
                    .collect::<Vec<_>>()
                    .join("\n\n"),
            ),
        };
        let label = match s {
            Selection::Comment { .. } => "The selected review thread is",
            _ => "The selected text is",
        };
        if let Some(snippet) = snippet.filter(|t| !t.trim().is_empty()) {
            let mut clipped: String = snippet.chars().take(2000).collect();
            if snippet.chars().count() > 2000 {
                clipped.push('…');
            }
            text.push_str(&format!("{label}:\n```\n{clipped}\n```\n"));
        }
    }
    text.push_str(question);
    Message {
        role: Role::User,
        content: vec![ContentBlock::Text { text }],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_message_quotes_the_selected_text() {
        let sel = libre_cr_common::Selection::Line {
            file: "src/a.rs".into(),
            line: 38,
            text: Some("_CONDITIONAL_CHECK_FAILED = \"ConditionalCheckFailedException\"".into()),
        };
        let msg = user_message("What is this for?", Some(&sel));
        let ContentBlock::Text { text } = &msg.content[0] else {
            panic!("expected text");
        };
        assert!(text.contains("[Selection: line 38 in src/a.rs]"));
        assert!(text.contains("ConditionalCheckFailedException"));
        assert!(text.contains("What is this for?"));
    }

    #[test]
    fn user_message_quotes_the_whole_review_thread() {
        let sel = libre_cr_common::Selection::Comment {
            comment_id: "3872880867".into(),
            file: "src/a.rs".into(),
            line: 36,
            side: libre_cr_common::Side::Left,
            comments: vec![
                libre_cr_common::ThreadComment {
                    author: "coderabbitai[bot]".into(),
                    body: "This retries forever.".into(),
                },
                libre_cr_common::ThreadComment {
                    author: "oleduc".into(),
                    body: "Intentional — the caller bounds it.".into(),
                },
            ],
        };
        let msg = user_message("Is this concern valid?", Some(&sel));
        let ContentBlock::Text { text } = &msg.content[0] else {
            panic!("expected text");
        };
        // The old side must say so: resolving line 36 against the new file
        // would read a different line.
        assert!(text.contains("[Selection: review comment on line 36 (old side) in src/a.rs]"));
        // The reply is where the answer usually lives — it must survive.
        assert!(text.contains("@coderabbitai[bot]: This retries forever."));
        assert!(text.contains("@oleduc: Intentional — the caller bounds it."));
        assert!(text.contains("Is this concern valid?"));
    }

    fn exchange_with_result(n: usize, result_chars: usize) -> Exchange {
        let turn = Turn {
            turn_id: format!("t{n}"),
            session_id: "s".into(),
            ordinal: n as i64,
            kind: TurnKind::Question,
            status: TurnStatus::Ok,
            verb: None,
            question: Some(format!("question {n}")),
            selection: None,
            answer: Some(format!("answer {n}")),
            user_content: None,
            severity: None,
            usage_in: 0,
            usage_out: 0,
            created_at: 0,
            source_turn_id: None,
            error: None,
        };
        let trace = ToolTrace {
            trace_id: format!("tr{n}"),
            turn_id: turn.turn_id.clone(),
            ordinal: 1,
            tool_name: "read_file".into(),
            input_json: serde_json::json!({"file": "a.rs"}),
            output_json: serde_json::json!("z".repeat(result_chars)),
            duration_ms: 1,
            ok: true,
            round: 1,
            answer_offset: 0,
            truncated_from: None,
        };
        exchange(&turn, &[trace], &Limits::default())
    }

    fn flat(exchanges: &[Exchange]) -> String {
        exchanges
            .iter()
            .flat_map(|e| &e.messages)
            .flat_map(|m| &m.content)
            .map(|b| match b {
                ContentBlock::Text { text } => format!("{text}\n"),
                ContentBlock::ToolUse { name, .. } => format!("<{name}>\n"),
                ContentBlock::ToolResult { content, .. } => {
                    let short = content.contains("shortened from");
                    format!("<{}>\n", if short { "short" } else { "whole" })
                }
            })
            .collect()
    }

    #[test]
    fn a_conversation_that_fits_is_sent_whole() {
        let mut e = vec![
            exchange_with_result(1, 5_000),
            exchange_with_result(2, 5_000),
        ];
        make_room(&mut e, 20_000);
        assert_eq!(
            flat(&e),
            "question 1\n<read_file>\n<whole>\nanswer 1\n\
             question 2\n<read_file>\n<whole>\nanswer 2\n"
        );
    }

    #[test]
    fn the_oldest_results_are_shortened_first_and_the_words_kept() {
        let mut e: Vec<_> = (1..=3).map(|n| exchange_with_result(n, 5_000)).collect();
        make_room(&mut e, 12_000);
        assert_eq!(
            flat(&e),
            "question 1\n<read_file>\n<short>\nanswer 1\n\
             question 2\n<read_file>\n<whole>\nanswer 2\n\
             question 3\n<read_file>\n<whole>\nanswer 3\n"
        );
    }

    #[test]
    fn old_exchanges_go_only_when_shortening_is_not_enough() {
        let mut e: Vec<_> = (1..=3).map(|n| exchange_with_result(n, 5_000)).collect();
        make_room(&mut e, 1_500);
        assert_eq!(
            flat(&e),
            "[Earlier messages of this conversation were left out to make room.]\n\
             question 2\n<read_file>\n<short>\nanswer 2\n\
             question 3\n<read_file>\n<short>\nanswer 3\n"
        );
        // Whatever the limit, the last exchange stays.
        make_room(&mut e, 0);
        assert_eq!(e.len(), 1);
        assert!(flat(&e).contains("question 3"));
    }

    /// The store keeps a 589,499-char diff whole; the model never got it whole
    /// and must not get it whole later.
    #[test]
    fn a_replayed_result_is_capped_like_the_live_one() {
        let e = exchange_with_result(1, 589_499);
        assert!(exchange_chars(&e) < Limits::default().max_tool_result_chars + 1_000);
    }
}
