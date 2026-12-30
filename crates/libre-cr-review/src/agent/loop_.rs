//! The agent loop. Pseudo-code in `04-review-daemon.md` § Agent Loop is the
//! contract.

use std::sync::Arc;
use std::time::Instant;

use chrono::Utc;
use futures::StreamExt;
use libre_cr_common::ws_frames::UsageTally;
use libre_cr_common::Selection;
use uuid::Uuid;

use crate::chat;
use crate::config::Limits;
use crate::error::{Error, Result};
use crate::provider::{ContentBlock, Message, Provider, Role, StreamEvent};
use crate::storage::{Severity, Store, ToolTrace, Turn, TurnKind, TurnStatus};
use crate::tools::{ToolCall, ToolOutcome, ToolRouter};

use super::history;
use super::sink::FrameSink;

/// The reviewer's message a turn answers.
pub struct TurnInput {
    pub text: String,
    pub selection: Option<Selection>,
    pub action: Option<String>,
}

/// Context the loop needs from the caller. Built fresh per turn.
pub struct TurnContext {
    pub session_id: String,
    pub provider: Arc<dyn Provider>,
    pub router: ToolRouter,
    pub store: Store,
    /// Every tunable that shapes the turn, straight from `[limits]` in
    /// review.toml (editable from the extension's settings page).
    pub limits: Limits,
    pub global_instructions: String,
}

/// Outcome of a turn.
#[derive(Debug, Clone)]
pub struct TurnResult {
    pub turn_id: String,
    pub answer: String,
    pub status: TurnStatus,
    /// Set when `status` is `Error`.
    pub error: Option<String>,
    pub usage: UsageTally,
    pub tool_call_count: usize,
    pub wall_ms: u64,
}

fn build_system_prompt(
    global: &str,
    verb: Option<&str>,
    has_presentation: bool,
    worktree: Option<&str>,
    base_ref: Option<&str>,
) -> Message {
    let mut s = String::new();
    s.push_str(
        "You are libre-cr's review assistant. The reviewer asks questions about \
         a specific pull request; you answer with grounded references to the \
         code. Prefer concise, structured answers. Earlier answers in this \
         conversation may rest on tool results that were wrong or incomplete at \
         the time; when a fresh tool result disagrees with something said \
         before, the tool result wins — re-derive from it rather than repeating \
         the earlier claim. Ground every statement about the code in what you \
         actually read: before describing, naming or proposing changes to \
         functions, classes or files, read them (get_pr_diff, read_file, \
         grep). Never invent identifiers — if you have not read it, say so \
         instead of guessing. Tool results from earlier in this conversation \
         are still above, so use them instead of asking again; when room runs \
         short the oldest are shortened or left out, and say so. Every \
         identifier and file:line you state must appear verbatim in a tool \
         result you can currently see — if it no longer does, re-read it. \
         The reviewer may point at different code with each message: a \
         selection belongs to the message it came with.",
    );
    if let Some(path) = worktree {
        s.push_str(&format!(
            "\n\nThe PR head is already checked out at `{path}`{}. All code tools \
             (read_file, grep, git_diff, git_log, list_symbols, …) operate on that \
             checkout automatically — you never need to clone, discover or prepare \
             a repository. Use get_pr_diff for the PR's changes (pass `paths` to \
             narrow it) and read_file/grep for surrounding context. Line numbers \
             in the diff are the PR head's.",
            base_ref
                .map(|b| format!(" (base branch: `{b}`)"))
                .unwrap_or_default()
        ));
    }
    if has_presentation {
        s.push_str(
            "\n\nYou have presentation tools that affect what the reviewer sees \
             in the browser: highlight_lines, annotate_line, scroll_to, \
             open_link, clear_presentation. When the reviewer asks you to walk \
             through, point out, show or highlight parts of the PR, highlight \
             each part you describe (highlight_lines with `label` = the heading \
             you use in the answer and `detail` = your explanation of that part, \
             in the order you present them) — that is the expected deliverable, \
             not an extra; the reviewer steps through these highlights in a tour \
             widget that shows label and detail beside the code. Finish a \
             walkthrough with scroll_to on the first highlighted part so the \
             reviewer starts where you started. For plain questions, use them only when they help. The \
             answer text remains primary. If a presentation call fails for one \
             file (e.g. file_not_in_view), say so briefly and continue with the \
             others — never abandon the rest of the walkthrough over it.",
        );
    }
    if let Some(v) = verb {
        // Append the verb's addendum verbatim. Per spec § Tool Composition
        // Per Verb, tools are *suggested* not enforced — the addendum text
        // names them and the LLM decides what to call.
        if let Some(vdef) = crate::verbs::find(v) {
            s.push_str("\n\n");
            s.push_str(vdef.system_prompt);
            if !vdef.suggested_tools.is_empty() {
                s.push_str("\n\nSuggested tools for this verb: ");
                s.push_str(&vdef.suggested_tools.join(", "));
                s.push('.');
            }
        } else {
            s.push_str(&format!("\n\nVerb in use: {v}."));
        }
    }
    if !global.trim().is_empty() {
        s.push_str("\n\n");
        s.push_str(global.trim());
    }
    Message {
        role: Role::System,
        content: vec![ContentBlock::Text { text: s }],
    }
}

fn make_assistant_message(
    text: String,
    tool_uses: &[(String, String, serde_json::Value)],
) -> Message {
    let mut blocks = Vec::new();
    if !text.is_empty() {
        blocks.push(ContentBlock::Text { text });
    }
    for (id, name, input) in tool_uses {
        blocks.push(ContentBlock::ToolUse {
            id: id.clone(),
            name: name.clone(),
            input: input.clone(),
        });
    }
    Message {
        role: Role::Assistant,
        content: blocks,
    }
}

fn make_user_tool_results(blocks: Vec<ContentBlock>) -> Message {
    Message {
        role: Role::User,
        content: blocks,
    }
}

/// What a turn has accumulated so far. Held by `run_turn` rather than by the
/// loop, so a turn that fails or is stopped half-way still has its evidence.
#[derive(Default)]
struct TurnState {
    answer: String,
    traces: Vec<ToolTrace>,
    usage: UsageTally,
}

/// Run one turn end-to-end: stream frames to `sink`, store the turn, and end
/// with `message_done`. However it ends — answered, failed, or because `stop`
/// resolved — what it had so far is kept: the streamed prose, every finished
/// tool call, and the tokens spent. `Err` means the turn could not be stored.
pub async fn run_turn(
    ctx: &TurnContext,
    input: TurnInput,
    sink: &dyn FrameSink,
    stop: impl std::future::Future<Output = ()>,
) -> Result<TurnResult> {
    let started = Instant::now();
    let turn_id = format!("t_{}", Uuid::new_v4().simple());
    let mut st = TurnState::default();
    let (status, error) = tokio::select! {
        biased;
        _ = stop => (TurnStatus::Cancelled, None),
        r = run_turn_inner(ctx, &input, sink, &turn_id, &mut st) => match r {
            Ok(()) => (TurnStatus::Ok, None),
            Err(e) => {
                tracing::error!(error = %e, session_id = %ctx.session_id, "turn failed");
                (TurnStatus::Error, Some(e.to_string()))
            }
        },
    };
    let turn = Turn {
        turn_id: turn_id.clone(),
        session_id: ctx.session_id.clone(),
        ordinal: 0, // assigned by insert_turn_auto_ordinal (I6)
        kind: TurnKind::Question,
        status,
        verb: input.action,
        question: Some(input.text),
        selection: input.selection,
        answer: Some(st.answer),
        user_content: None,
        severity: None::<Severity>,
        usage_in: st.usage.input_tokens as i64,
        usage_out: st.usage.output_tokens as i64,
        created_at: Utc::now().timestamp_millis(),
        source_turn_id: None,
        error: error.clone(),
    };
    ctx.store
        .insert_turn_auto_ordinal(&turn, &st.traces)
        .await?;
    sink.message_done(chat::assistant_message(&turn, &st.traces))
        .await?;
    Ok(TurnResult {
        turn_id,
        answer: turn.answer.unwrap_or_default(),
        status,
        error,
        usage: st.usage,
        tool_call_count: st.traces.len(),
        wall_ms: started.elapsed().as_millis() as u64,
    })
}

async fn run_turn_inner(
    ctx: &TurnContext,
    input: &TurnInput,
    sink: &dyn FrameSink,
    turn_id: &str,
    st: &mut TurnState,
) -> Result<()> {
    sink.message_start(&chat::user_message_id(turn_id), turn_id)
        .await?;

    let has_presentation = ctx
        .router
        .tools_for_verb(input.action.as_deref())
        .iter()
        .any(|t| crate::tools::presentation::PRESENTATION_TOOL_NAMES.contains(&t.name.as_str()));

    let base_ref = ctx.router.base_ref();
    let system = build_system_prompt(
        &ctx.global_instructions,
        input.action.as_deref(),
        has_presentation,
        ctx.router.worktree_path(),
        base_ref.as_deref(),
    );

    let mut messages = vec![system];
    messages.extend(history::build(&ctx.store, &ctx.session_id, &ctx.limits).await?);
    messages.push(history::user_message(&input.text, input.selection.as_ref()));

    let tools = ctx.router.tools_for_verb(input.action.as_deref());

    // Shared across every round of this turn: the per-result cap alone still
    // permits `max_tool_turns` × that cap of tool output in one request.
    let mut tool_chars_spent = 0usize;
    // Every (tool, arguments) pair already dispatched this turn, and the round
    // it ran in. The model's tools are all read-only, so an identical call can
    // only return what it returned the first time.
    let mut seen_calls: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    // Consecutive rounds in which the model asked for nothing new.
    let mut stalled_rounds = 0usize;

    for round in 1..=ctx.limits.max_tool_turns as usize {
        let round_start = st.answer.len();
        let mut tool_uses: Vec<(String, String, serde_json::Value)> = Vec::new();
        let mut stream = ctx.provider.stream(&messages, &tools).await?;
        let mut got_done = false;
        let mut last_usage = UsageTally::default();
        while let Some(ev) = stream.next().await {
            match ev? {
                StreamEvent::TextDelta { text } => {
                    st.answer.push_str(&text);
                    sink.text_delta(&text).await?;
                }
                StreamEvent::ToolUse { id, name, input } => {
                    tool_uses.push((id, name, input));
                }
                StreamEvent::Done {
                    input_tokens,
                    output_tokens,
                    ..
                } => {
                    last_usage = UsageTally {
                        input_tokens: st.usage.input_tokens + input_tokens,
                        output_tokens: st.usage.output_tokens + output_tokens,
                    };
                    got_done = true;
                    break;
                }
                StreamEvent::Error { message } => {
                    return Err(Error::Internal(message));
                }
            }
        }
        if !got_done {
            return Err(Error::Internal("provider stream ended without done".into()));
        }
        st.usage = last_usage;

        if tool_uses.is_empty() {
            return Ok(());
        }

        // Accumulate into transcript for next provider round.
        let answer_offset = st.answer.len() as i64;
        let assistant = make_assistant_message(st.answer[round_start..].to_string(), &tool_uses);
        messages.push(assistant);

        // I2: dispatch every tool call of this LLM turn concurrently.
        // `tool_call` frames go out first (original order), and the result
        // blocks fed back to the model preserve the original call order
        // (`join_all` returns outputs in input order).
        for (id, name, input_json) in &tool_uses {
            sink.tool_call(id, name, input_json.clone()).await?;
        }
        // A call this turn already made returns the same thing again — the
        // model's tools are read-only. Re-running it burns a round and teaches
        // the model nothing, which is how one question spent 27 greps on the
        // same pattern and died at the round limit (manual testing, PR #475).
        let keys: Vec<String> = tool_uses
            .iter()
            .map(|(_, name, input_json)| format!("{name}\u{0}{input_json}"))
            .collect();
        let repeats: Vec<Option<usize>> = keys.iter().map(|k| seen_calls.get(k).copied()).collect();
        for k in &keys {
            seen_calls.entry(k.clone()).or_insert(round);
        }
        if repeats.iter().all(|r| r.is_some()) {
            stalled_rounds += 1;
        } else {
            stalled_rounds = 0;
        }
        let outcomes = futures::future::join_all(tool_uses.iter().zip(&repeats).map(
            |((id, name, input_json), repeat)| {
                let call = ToolCall {
                    id: id.clone(),
                    name: name.clone(),
                    input: input_json.clone(),
                };
                async move {
                    match repeat {
                        Some(first) => ToolOutcome {
                            ok: false,
                            value: serde_json::json!({
                                "error": "duplicate_call",
                                "message": format!(
                                    "Identical call already made this turn (round {first}); \
                                     its result has not changed. Use what it returned, change \
                                     the arguments, or answer from what you have."
                                ),
                            }),
                            duration_ms: 0,
                        },
                        None => ctx.router.dispatch(&call).await,
                    }
                }
            },
        ))
        .await;
        let mut tool_result_blocks = Vec::new();
        for ((id, name, input_json), outcome) in tool_uses.into_iter().zip(outcomes) {
            // Capping happens here, not in the concurrent dispatch above: the
            // turn's budget is shared state, and the frame has to report the
            // same size the model actually received.
            let (content, truncated_from) = clip_tool_result(
                &outcome.value.to_string(),
                &ctx.limits,
                &mut tool_chars_spent,
            );
            st.traces.push(ToolTrace {
                trace_id: format!("tr_{}", Uuid::new_v4().simple()),
                turn_id: turn_id.to_string(),
                ordinal: (st.traces.len() as i64) + 1,
                tool_name: name,
                input_json,
                // The store keeps the whole result: the cap is about what the
                // model can hold, not about what the export may show.
                output_json: outcome.value.clone(),
                duration_ms: outcome.duration_ms,
                ok: outcome.ok,
                round: round as i64,
                answer_offset,
                truncated_from: truncated_from.map(|n| n as i64),
            });
            sink.tool_result(&id, &outcome, truncated_from).await?;
            tool_result_blocks.push(ContentBlock::ToolResult {
                tool_use_id: id,
                content,
                is_error: !outcome.ok,
            });
        }
        messages.push(make_user_tool_results(tool_result_blocks));

        // Two rounds in a row with nothing new asked: the model is going in
        // circles. Stop paying for it and make it answer.
        if stalled_rounds >= 2 {
            tracing::warn!(
                session_id = %ctx.session_id,
                round,
                calls = st.traces.len(),
                "turn stalled on repeated tool calls; forcing an answer"
            );
            break;
        }
    }

    // The rounds are spent (or the model was looping). Ask once more with no
    // tools: the reviewer still needs an answer, and everything gathered is
    // already in the transcript. Failing here instead threw away 31 tool
    // calls' work and reported only "too many tool turns".
    force_answer(ctx, sink, &mut messages, st).await
}

/// Final round with the tools withheld, so the model must answer in prose.
async fn force_answer(
    ctx: &TurnContext,
    sink: &dyn FrameSink,
    messages: &mut Vec<Message>,
    st: &mut TurnState,
) -> Result<()> {
    messages.push(Message {
        role: Role::User,
        content: vec![ContentBlock::Text {
            text: format!(
                "The tool budget for this question is spent ({} calls). No more tools are \
                 available. Answer now from what you already gathered, and state plainly what \
                 you could not verify.",
                st.traces.len()
            ),
        }],
    });
    let mut stream = ctx.provider.stream(messages, &[]).await?;
    while let Some(ev) = stream.next().await {
        match ev? {
            StreamEvent::TextDelta { text: t } => {
                st.answer.push_str(&t);
                sink.text_delta(&t).await?;
            }
            StreamEvent::Done {
                input_tokens,
                output_tokens,
                ..
            } => {
                st.usage = UsageTally {
                    input_tokens: st.usage.input_tokens + input_tokens,
                    output_tokens: st.usage.output_tokens + output_tokens,
                };
                break;
            }
            StreamEvent::ToolUse { .. } => {}
            StreamEvent::Error { message } => {
                return Err(Error::Internal(message));
            }
        }
    }
    let note = format!(
        "\n\n_(Answered without finishing the investigation: this turn's tool budget — {} rounds, \
         {} calls — was spent.)_",
        ctx.limits.max_tool_turns,
        st.traces.len()
    );
    st.answer.push_str(&note);
    sink.text_delta(&note).await
}

/// Bound one live tool result: the per-result cap first, then whatever is left
/// of the turn's shared budget. Returns what the model receives and, when
/// shortened, the original char count for the panel.
///
/// Truncating rather than dropping the result or failing the turn is the whole
/// point: the answer still goes through, and the note tells the model how to
/// fetch the rest on its next call — which fixes the overflow instead of
/// merely surviving it.
pub(super) fn clip_tool_result(
    serialized: &str,
    limits: &Limits,
    spent: &mut usize,
) -> (String, Option<u64>) {
    let total = serialized.chars().count();
    let remaining = limits.max_turn_tool_chars.saturating_sub(*spent);
    let allowance = limits
        .max_tool_result_chars
        .min(remaining.max(TOOL_RESULT_FLOOR_CHARS));
    if total <= allowance {
        *spent += total;
        return (serialized.to_string(), None);
    }
    let mut content: String = serialized.chars().take(allowance).collect();
    *spent += allowance;
    if remaining <= allowance {
        content.push_str(&format!(
            "\n…[truncated: {total} chars. This turn's tool-output budget ({} chars) is spent — \
             answer from what you already have, or narrow your requests.]",
            limits.max_turn_tool_chars
        ));
    } else {
        content.push_str(&format!(
            "\n…[truncated: {total} → {allowance} chars. Narrow the request to see more: `paths` \
             on get_pr_diff, `start_line`/`end_line` on read_file.]"
        ));
    }
    (content, Some(total as u64))
}

/// The smallest head of a tool result the model still receives once a turn's
/// tool-output budget is spent. Not configurable: it exists so the loop can
/// always make progress instead of handing the model nothing, and it bounds
/// the overrun at `max_tool_turns` × this.
const TOOL_RESULT_FLOOR_CHARS: usize = 2_000;

#[cfg(test)]
mod tests {
    #[test]
    fn tool_result_under_the_cap_passes_through_whole() {
        let limits = Limits::default();
        let mut spent = 0usize;
        let result = "{\"ok\":true}";
        let (content, truncated) = clip_tool_result(result, &limits, &mut spent);
        assert_eq!(content, result);
        assert_eq!(truncated, None);
        assert_eq!(spent, result.len(), "a small result still costs its budget");
    }

    #[test]
    fn an_oversized_tool_result_is_truncated_and_says_how_to_narrow() {
        // The shape that overflowed a 262k-token context: one `get_pr_diff`
        // without `paths` measured 589,499 chars on a real PR.
        let limits = Limits {
            max_tool_result_chars: 100,
            ..Limits::default()
        };
        let huge = "x".repeat(589_499);
        let mut spent = 0usize;
        let (content, truncated) = clip_tool_result(&huge, &limits, &mut spent);
        assert_eq!(
            truncated,
            Some(589_499),
            "the panel needs the original size"
        );
        assert!(content.starts_with(&"x".repeat(100)));
        assert!(content.contains("truncated: 589499 → 100 chars"));
        // The note has to be actionable, or the model just calls it again.
        assert!(content.contains("`paths` on get_pr_diff"));
        assert_eq!(spent, 100);
    }

    #[test]
    fn a_spent_turn_budget_still_yields_a_readable_head() {
        // Answers must go through: a turn that has used its whole budget gets
        // the floor plus a note, never an empty result and never an error.
        let limits = Limits {
            max_tool_result_chars: 20_000,
            max_turn_tool_chars: 1_000,
            ..Limits::default()
        };
        let mut spent = limits.max_turn_tool_chars; // budget already gone
        let huge = "y".repeat(50_000);
        let (content, truncated) = clip_tool_result(&huge, &limits, &mut spent);
        assert_eq!(truncated, Some(50_000));
        assert!(
            content.starts_with(&"y".repeat(TOOL_RESULT_FLOOR_CHARS)),
            "the model still gets the floor"
        );
        assert!(content.contains("tool-output budget (1000 chars) is spent"));
    }

    #[test]
    fn the_turn_budget_shrinks_the_allowance_across_rounds() {
        let limits = Limits {
            max_tool_result_chars: 10_000,
            max_turn_tool_chars: 12_000,
            ..Limits::default()
        };
        let mut spent = 0usize;
        let big = "z".repeat(30_000);
        let (first, _) = clip_tool_result(&big, &limits, &mut spent);
        assert!(first.starts_with(&"z".repeat(10_000)));
        assert_eq!(spent, 10_000);
        // 2,000 chars of budget remain, so the next result is cut to that.
        let (second, truncated) = clip_tool_result(&big, &limits, &mut spent);
        assert_eq!(truncated, Some(30_000));
        assert!(second.starts_with(&"z".repeat(2_000)));
        assert!(!second.starts_with(&"z".repeat(2_001)));
    }

    use super::*;
    use crate::agent::RecordingSink;
    use crate::config::ScriptedEvent;
    use crate::provider::MockProvider;
    use crate::tools::code_daemon::{CodeDaemonClient, MockCodeDaemonClient};
    use crate::tools::internal::InternalContext;

    async fn ctx_with_script(script: Vec<ScriptedEvent>) -> (TurnContext, RecordingSink) {
        let store = Store::open_in_memory().unwrap();
        let sess = store
            .upsert_session("https://github.com/a/b/pull/9", serde_json::json!({}))
            .await
            .unwrap();
        let mc = std::sync::Arc::new(MockCodeDaemonClient);
        let schemas = mc.list_tools().await.unwrap();
        let internal = InternalContext {
            session_id: sess.session_id.clone(),
            pr_data: serde_json::json!({"metadata":{"title":"t"}}),
            selection: None,
            store: store.clone(),
        };
        let router = ToolRouter::new(mc, schemas, internal, Some("/tmp/w".into()));
        let provider = std::sync::Arc::new(MockProvider::new(script));
        (
            TurnContext {
                session_id: sess.session_id,
                provider,
                router,
                store,
                limits: Limits {
                    max_tool_turns: 5,
                    ..Limits::default()
                },
                global_instructions: String::new(),
            },
            RecordingSink::new(),
        )
    }

    #[tokio::test]
    async fn single_text_turn() {
        let script = vec![
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::TextDelta {
                    text: "hello".into(),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 1,
                    output_tokens: 2,
                    stop_reason: "end_turn".into(),
                },
            },
        ];
        let (ctx, sink) = ctx_with_script(script).await;
        let r = run_turn(
            &ctx,
            TurnInput {
                text: "hi?".into(),
                selection: None,
                action: None,
            },
            &sink,
            std::future::pending(),
        )
        .await
        .unwrap();
        assert_eq!(r.answer, "hello");
        assert_eq!(r.status, TurnStatus::Ok);
        let frames = sink.snapshot().await;
        assert!(frames.iter().any(|f| matches!(
            f,
            libre_cr_common::ws_frames::ServerFrame::MessageDone { .. }
        )));
    }

    #[tokio::test]
    async fn two_round_with_tool() {
        let script = vec![
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::ToolUse {
                    id: "t1".into(),
                    name: "grep".into(),
                    input: serde_json::json!({"query":"x"}),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 0,
                    output_tokens: 0,
                    stop_reason: "tool_use".into(),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::TextDelta {
                    text: "done.".into(),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 5,
                    output_tokens: 6,
                    stop_reason: "end_turn".into(),
                },
            },
        ];
        let (ctx, sink) = ctx_with_script(script).await;
        let r = run_turn(
            &ctx,
            TurnInput {
                text: "where?".into(),
                selection: None,
                action: None,
            },
            &sink,
            std::future::pending(),
        )
        .await
        .unwrap();
        assert_eq!(r.answer, "done.");
        assert_eq!(r.tool_call_count, 1);
        let frames = sink.snapshot().await;
        assert!(frames
            .iter()
            .any(|f| matches!(f, libre_cr_common::ws_frames::ServerFrame::ToolCall { .. })));
        assert!(frames.iter().any(|f| matches!(
            f,
            libre_cr_common::ws_frames::ServerFrame::ToolResult { .. }
        )));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn tool_calls_in_one_turn_dispatch_concurrently() {
        // I2: two tool calls in a single LLM turn must overlap in time, not
        // run back-to-back.
        use crate::provider::ToolSchema;
        use std::time::{Duration, Instant};

        struct SlowClient {
            windows: std::sync::Arc<tokio::sync::Mutex<Vec<(Instant, Instant)>>>,
        }
        #[async_trait::async_trait]
        impl CodeDaemonClient for SlowClient {
            async fn list_tools(&self) -> crate::error::Result<Vec<ToolSchema>> {
                Ok(vec![ToolSchema {
                    name: "slow".into(),
                    description: "".into(),
                    input_schema: serde_json::json!({"type":"object","properties":{}}),
                }])
            }
            async fn call(
                &self,
                _name: &str,
                _input: serde_json::Value,
            ) -> crate::error::Result<serde_json::Value> {
                let start = Instant::now();
                tokio::time::sleep(Duration::from_millis(80)).await;
                self.windows.lock().await.push((start, Instant::now()));
                Ok(serde_json::json!({"ok":true}))
            }
        }

        let windows = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let client = std::sync::Arc::new(SlowClient {
            windows: windows.clone(),
        });
        let store = Store::open_in_memory().unwrap();
        let sess = store
            .upsert_session("https://github.com/a/b/pull/77", serde_json::json!({}))
            .await
            .unwrap();
        let schemas = client.list_tools().await.unwrap();
        let internal = InternalContext {
            session_id: sess.session_id.clone(),
            pr_data: serde_json::json!({}),
            selection: None,
            store: store.clone(),
        };
        let router = ToolRouter::new(client, schemas, internal, Some("/tmp/w".into()));
        let script = vec![
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::ToolUse {
                    id: "t1".into(),
                    name: "slow".into(),
                    input: serde_json::json!({}),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::ToolUse {
                    id: "t2".into(),
                    name: "slow".into(),
                    input: serde_json::json!({}),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 0,
                    output_tokens: 0,
                    stop_reason: "tool_use".into(),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::TextDelta { text: "ok".into() },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 0,
                    output_tokens: 0,
                    stop_reason: "end_turn".into(),
                },
            },
        ];
        let ctx = TurnContext {
            session_id: sess.session_id,
            provider: std::sync::Arc::new(MockProvider::new(script)),
            router,
            store,
            limits: Limits {
                max_tool_turns: 5,
                ..Limits::default()
            },
            global_instructions: String::new(),
        };
        let sink = RecordingSink::new();
        let r = run_turn(
            &ctx,
            TurnInput {
                text: "go".into(),
                selection: None,
                action: None,
            },
            &sink,
            std::future::pending(),
        )
        .await
        .unwrap();
        assert_eq!(r.tool_call_count, 2);
        let w = windows.lock().await.clone();
        assert_eq!(w.len(), 2);
        let latest_start = w.iter().map(|(s, _)| *s).max().unwrap();
        let earliest_end = w.iter().map(|(_, e)| *e).min().unwrap();
        assert!(
            latest_start < earliest_end,
            "tool dispatch windows must overlap (serial dispatch detected)"
        );
    }

    /// A turn that fails must leave its evidence behind. It used to store an
    /// empty answer, no traces and `usage 0/0`, so the export showed
    /// "(turn failed)" over nothing (manual testing, PR #475).
    #[tokio::test]
    async fn a_failed_turn_keeps_its_traces_and_usage() {
        let script = vec![
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::ToolUse {
                    id: "x".into(),
                    name: "grep".into(),
                    input: serde_json::json!({"pattern": "a"}),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 100,
                    output_tokens: 7,
                    stop_reason: "tool_use".into(),
                },
            },
            ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Error {
                    message: "provider exploded".into(),
                },
            },
        ];
        let (ctx, sink) = ctx_with_script(script).await;
        let r = run_turn(
            &ctx,
            TurnInput {
                text: "why?".into(),
                selection: None,
                action: None,
            },
            &sink,
            std::future::pending(),
        )
        .await
        .unwrap();
        assert_eq!(r.status, TurnStatus::Error);
        let turns = ctx.store.list_turns(&ctx.session_id).await.unwrap();
        let failed = turns
            .iter()
            .find(|t| t.status == TurnStatus::Error)
            .unwrap();
        assert_eq!(
            ctx.store.list_traces(&failed.turn_id).await.unwrap().len(),
            1
        );
        assert_eq!(failed.usage_in, 100);
        assert!(failed
            .error
            .as_deref()
            .unwrap()
            .contains("provider exploded"));
    }

    /// The model repeating one call cannot burn the whole budget, and the
    /// reviewer still gets an answer — 27 identical greps ended a turn with
    /// "too many tool turns" and no answer at all (manual testing, PR #475).
    #[tokio::test]
    async fn repeated_calls_stop_the_loop_and_still_answer() {
        let mut script = Vec::new();
        for _ in 0..30 {
            script.push(ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::ToolUse {
                    id: "x".into(),
                    name: "grep".into(),
                    input: serde_json::json!({"pattern": "same"}),
                },
            });
            script.push(ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 0,
                    output_tokens: 0,
                    stop_reason: "tool_use".into(),
                },
            });
        }
        let (ctx, sink) = ctx_with_script(script).await;
        let r = run_turn(
            &ctx,
            TurnInput {
                text: "loop".into(),
                selection: None,
                action: None,
            },
            &sink,
            std::future::pending(),
        )
        .await
        .unwrap();
        // Round 1 dispatches; rounds 2 and 3 are the same call again, so the
        // loop stops there instead of running all 25.
        assert_eq!(r.tool_call_count, 3);
        assert!(r.answer.contains("tool budget"));
        let traces = ctx.store.list_traces(&r.turn_id).await.unwrap();
        assert_eq!(traces.len(), 3);
        // The repeats were answered, not re-run.
        assert_eq!(traces.iter().filter(|t| !t.ok).count(), 2);
        assert!(traces[1].output_json.to_string().contains("duplicate_call"));
    }

    #[tokio::test]
    async fn exhausts_budget() {
        // Each round: a *different* tool call + done, so nothing is a repeat
        // and the budget runs out honestly. The turn still answers.
        let mut script = Vec::new();
        for i in 0..30 {
            script.push(ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::ToolUse {
                    id: "x".into(),
                    name: "grep".into(),
                    input: serde_json::json!({ "pattern": format!("p{i}") }),
                },
            });
            script.push(ScriptedEvent {
                delay_ms: 0,
                event: StreamEvent::Done {
                    input_tokens: 0,
                    output_tokens: 0,
                    stop_reason: "tool_use".into(),
                },
            });
        }
        let (ctx, sink) = ctx_with_script(script).await;
        let r = run_turn(
            &ctx,
            TurnInput {
                text: "loop".into(),
                selection: None,
                action: None,
            },
            &sink,
            std::future::pending(),
        )
        .await
        .unwrap();
        assert_eq!(r.tool_call_count, ctx.limits.max_tool_turns as usize);
        // Spending the budget is not a failure: the reviewer gets what the
        // model has, with the shortfall stated.
        assert!(r.answer.contains("tool budget"));
        assert_eq!(r.status, TurnStatus::Ok);
    }
}
