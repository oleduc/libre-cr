# Review Daemon (`libre-cr-review`)

## Purpose

The product-specific brain. The review daemon hosts the LLM client, runs the agent loop, holds per-PR conversation state, and orchestrates the code daemon as an MCP client. It serves the browser extension over HTTP/WebSocket and exposes a smaller MCP surface for external AI clients.

If `libre-cr-code` is "an MCP server for any repo," `libre-cr-review` is "the assistant that knows about PRs and conversations."

## Process Model

- A single Rust binary: `libre-cr-review`.
- One mode: long-running server. Started on demand or as a login item.
- On startup:
  1. Read config; ensure data dir exists.
  2. Generate bearer token if missing; write to `~/.config/libre-cr/token` (mode 0600).
  3. Open SQLite DB; run migrations.
  4. Spawn child `libre-cr-code` as MCP-over-stdio (or connect to configured external instance).
  5. Bind HTTP listener on configured `127.0.0.1:<port>`. Default: 8765, so that paired browsers keep working across restarts, or a free port if another program has it. The resolved port is written to `~/.config/libre-cr/endpoint` for the extension to read.
  6. If MCP server is enabled, set up stdio/SSE MCP handlers.
- On shutdown: drain in-flight requests, gracefully close MCP child, flush SQLite. **Not built** — the daemon installs no signal handler, so `run_serve` simply awaits the server task and a `SIGTERM` ends the process abruptly. Per-connection cancellation *is* implemented (a client disconnect persists the partial turn); what is missing is process-level draining. Future work — the supervisor's graceful stop gives the daemon 5 s before `SIGKILL`, which it currently spends doing nothing.

## HTTP / WebSocket API (Extension Transport)

All endpoints except `POST /v1/pair` (code redemption — how the extension obtains a token; rate-limited) and `GET /v1/health` require `Authorization: Bearer <token>`. That is either the daemon's own token, which the CLI reads from its file, or the one a browser got when it paired. CORS is permissive (`*`): the bearer token is the security boundary, and a content script's requests carry the page origin (`https://github.com`), not the extension's, so an origin allowlist cannot work. All responses are JSON unless noted.

### Sessions

A **session** corresponds 1:1 with a PR (identified by `pr_url`). It holds the conversation history and a pointer to the worktree the code daemon prepared for it.

- **`POST /v1/sessions`**
  Body: `{ pr_url: string, pr_data: ScrapedPRData }`
  Creates or updates a session for this PR. The extension calls this on PR page load with everything it could scrape. Response includes the session id and worktree readiness state.
  Returns: `{ session_id, worktree_ready: bool, repo_local_path: string | null, pending_action: string | null, pr_diff_changed: bool, head_sha: string | null }`. `pending_action` is `"worktree_pending"` while the worktree is being prepared in the background, `"worktree_updating"` when it is behind the page, and `"worktree_checking"` when it only has to be checked for this daemon run (§ Worktree freshness); `pr_diff_changed` is `true` when the incoming `head_sha` differs from the one previously recorded for this PR (drives the "PR diff changed" banner).

- **`GET /v1/sessions/:id`**
  Full session state: PR metadata, `messages` (the whole conversation, oldest first; see below), current worktree path.

- **`GET /v1/sessions`**
  List sessions (recent first). Supports `?limit=`, `?since=`.

- **`DELETE /v1/sessions/:id`**
  Drop conversation and any user notes for this PR. Does not remove the worktree (that's the code daemon's eviction job).

- **`DELETE /v1/sessions/:id/messages`**
  Clear the conversation: drop its messages and their tool calls, keep the notes. `409` while an answer is being written.

### Conversation

The API is a chat API. A conversation is a list of **messages**; the daemon holds it, and a client only ever sends the new one.

```
ChatMessage {
  id, role: "user" | "assistant" | "note", status: "complete" | "stopped" | "error",
  parts: [ { type: "text", text }
         | { type: "context", selection }        ← what a user message is about
         | { type: "tool", call_id, name, input, status: "ok" | "error",
             preview, result_chars, truncated_from?, duration_ms } ],
  created_at, action?, error?, usage?, severity?, source_message_id?
}
```

Parts are in the order they happened, so an answer's text and its tool calls interleave. Context belongs to the message it was sent with and stays there: a later message about other code does not change what an earlier one was about. Notes are part of the timeline and never reach the model. `preview` is the first 2,000 characters of a tool result; the daemon stores all of it.

- **`WS /v1/sessions/:id/chat`**
  One connection carries one message and its answer. A session answers one message at a time; a second connection meanwhile gets a `409`. The token is checked again when the message arrives, because the browser may have been unpaired since it connected.

  Client → server:
  ```
  { type: "message", parts, action?, mute_presentations? }           ← first frame
  { type: "presentation_result", call_id, ok, result?, error?, message? }
  { type: "stop" }
  ```

  `parts` is text plus at most one context. A `Selection` carries the selected code's `text` alongside its coordinates, so the model never has to count lines to find what the reviewer pointed at; the `kind: "comment"` variant carries a GitHub review thread (see `05-browser-extension.md` § Review-comment selection). `action` is the id of a verb.

  When `mute_presentations` is `true` the daemon does not register the presentation tools for that answer at all, so the model cannot emit `presentation_call` frames. The extension also gates locally as defense in depth: while muted it answers any stray `presentation_call` with `{ ok: false, error: "presentation_muted" }`.

  Server → client:
  ```
  { type: "message_start",      user_message_id, message_id }
  { type: "text_delta",         text }
  { type: "tool_call",          call_id, name, input }
  { type: "tool_result",        call_id, status, preview, result_chars, truncated_from?, duration_ms }
  { type: "presentation_call",  call_id, tool, input }     ← needs client reply
  { type: "message_done",       message: ChatMessage }
  { type: "error",              message, recoverable: bool }
  ```

  An accepted message ends in exactly one `message_done`, whichever way the answer ended. Its `message` is what `GET /v1/sessions/:id` will return for it, and replaces what the client put together from the deltas. An `error` frame means there is no answer: the message was refused, or the answer could not be stored.

  `presentation_call` frames carry tool calls the LLM made that target the extension (highlight, annotate, scroll, open_link, clear). The extension executes them locally and replies with `presentation_result`. See `09-presentation-tools.md`.

  `truncated_from` is present only when a tool result was too large to hand the model whole; it carries the original size in characters so the panel can say so rather than presenting a shortened answer as complete. The answer always completes — see `10-grounding-and-context.md` § The context budget.

  Stopping: on `stop`, or when the client goes away, the server aborts the LLM call and any pending tool dispatches. The text so far, the finished tool calls and the tokens spent are stored with status `stopped`, and stay part of the conversation.

### Notes

- **`POST /v1/sessions/:id/notes`**
  Body: `{ content: string, anchor?: Selection, severity?: string, source_message_id?: string }`
  Adds a user note to the conversation timeline. Used by the "I want to remember this" button.

- **`PATCH /v1/sessions/:id/notes/:note_id`**
- **`DELETE /v1/sessions/:id/notes/:note_id`**

### Export

- **`POST /v1/sessions/:id/export`**
  Body: `{ format: "markdown" | "github_review", filter?: { include_thinking: bool, severity_min?: string } }`
  Returns the assembled review draft. Markdown is for clipboard paste; `github_review` is structured for the (future) direct-post path.
  Returns: `{ content, structure?: GithubReviewStructure }`

### Config

- **`GET /v1/config`** — non-sensitive config (provider kind, model, max_tokens, temperature, endpoint, limits, global instructions, mcp_server flags). The API key is never returned; `provider.has_api_key` says whether one is stored.
- **`POST /v1/config`** — update the config from the extension's settings page (see § Settings below). The body is a partial `{ provider: { kind?, model?, max_tokens?, temperature?, endpoint?, api_key? }, limits: { … }, global_instructions: { text } }` patch; what it doesn't mention stays. Instructions are at most 20,000 characters. An empty `api_key` clears the stored one; a plaintext `api_key` is encrypted before it lands in the config. The route is transactional: it builds a candidate config, *proves a provider constructs from it* (so a typo'd `kind` is rejected with `400` before anything changes), atomically persists `review.toml`, then commits and hot-swaps the running provider. A failed disk write is a `500` with nothing applied — never a silent `{ok:true}` that evaporates on restart. **Provider changes take effect immediately, with no daemon restart** (the running provider is held behind a swappable cell that this route updates).
- **`POST /v1/config/validate`** — validate a provider. With no body it validates the *currently-stored* provider; with a provider patch body it validates that candidate. Either way it builds the provider fresh and calls `validate()` — never the stale startup snapshot.
- **`POST /v1/provider/models`** — list the models offered by a *candidate* provider. The body is a provider patch (same shape as `POST /v1/config`); the daemon applies it to a clone of the current config, builds an ephemeral provider, and returns `{ models: [{ id, display_name? }] }`. Nothing is persisted. Lets the settings page list the models for a new provider+key before saving, which is also its check that they work. The stored key is only used for the endpoint it was saved with. Providers opt in; ones that don't support listing return a validation error.
- **`GET /v1/provider/detected`** → `{ anthropic, openai }`. Reports which ambient env vars (`ANTHROPIC_API_KEY` / `OPENAI_API_KEY`) are set in the daemon's environment so the settings page can say that no key is needed.

### Health

- **`GET /v1/health`** → `{ ok, version, protocol_version, code_daemon: { connected, version } }`. `protocol_version` is `libre_cr_common::PROTOCOL_VERSION`; the extension only talks to a daemon that speaks its own version. The `code_daemon` block reflects the real child state via the wrapper's health hook (the `{connected:true, version:"mock"}` fallback exists only for in-process tests).
- **`GET /v1/health/code-daemon`** → detailed code-daemon health (`connected`, `version`, `last_error`, `restart_count`).

### Pairing

- **`POST /v1/pair/issue`** — token-authenticated issuer for one-time pairing codes. Body: `{ ttl_seconds?: number }` (clamped to 30 s … 15 min, default 300 s). Returns `{ code, expires_at_epoch_ms }`. The wrapper's `libre-cr pair` (and `libre-cr-review pair`) call this so codes land in the *running* daemon's pairing store — issuing a code locally in a CLI is meaningless, since the extension redeems against the daemon. The requested TTL is actually applied to the stored code, not merely echoed.
- **`POST /v1/pair`** — redeem a pairing code (no bearer token; this is how the extension obtains one). Body: `{ code, extension_origin? }`. Per-code TTL is enforced and failed attempts are rate-limited per source IP (a `429` with `Retry-After` after too many failures in a window). On success returns `{ token, extension_origin }`. The token is new, and this browser's only; the daemon keeps its hash. A supplied `extension_origin` is persisted to `review.toml`, for diagnostics.
- **`GET /v1/browsers`** → `{ browsers: [{ id, name, paired_at, last_active_at }] }`, most recently active first. `name` comes from the `User-Agent` of the pairing request ("Firefox on macOS"). `last_active_at` is kept to the minute. Pairing again from the same `moz-extension://` origin replaces the old entry, since that origin belongs to one Firefox profile; Chrome's is the same everywhere, so there every pairing is an entry.
- **`DELETE /v1/browsers/:id`** — makes that browser's token invalid.
- **`DELETE /v1/browsers/self`** — the same for the browser that asks. The extension's *Unpair* calls it, without waiting for the answer.

Browsers that paired before each got its own token still use the daemon's. They show as one entry with `paired_at: null`, created when one of them makes a request (told from the CLI by its `User-Agent`). Deleting that entry replaces the daemon's token, in memory and in its file, which shuts all of them out and leaves the others alone. `self` does nothing for them.

### Search and verbs

- **`GET /v1/search?q=&limit=`** — cross-session full-text search over the conversation history (SQLite FTS5). Returns `{ results: [{ session_id, pr_url, message_id, snippet, score }] }`.
- **`GET /v1/verbs`** — the investigation-verb catalog as `[{ id, label, required_selection, description, suggested_tools }]`. See `06-investigation-verbs.md`.

## MCP Server Surface (External Clients)

> **Status: not built.** `libre-cr-review mcp-stdio` prints "not implemented
> (Phase 4)" and exits; there is no `/mcp` route on the HTTP listener, and none
> of the four tools below exists. `[mcp_server]` in `review.toml` is accepted
> and echoed back by `GET /v1/config` but read by nothing — accepted-but-ignored
> config, which is its own footgun. Kept as intended behaviour: this surface is
> the stated reason the agent loop is worth having outside the extension, and
> it is where a local-CLI-as-agent integration would attach.

Exposed on stdio (`libre-cr-review mcp-stdio`) or SSE (`/mcp` on the same HTTP listener, token-auth required for SSE).

Tools:

- **`ask_about_pr`** `{ pr_url, question, selection? }` → `{ answer, turn_id }`
  Runs the same agent loop the extension uses. Creates a session if none exists.
- **`list_sessions`** `{ limit?: number }` → `{ sessions: [...] }`
- **`get_session_history`** `{ pr_url }` → `{ turns: [...] }`
- **`export_session`** `{ pr_url, format }` → `{ content }`

We deliberately do **not** expose the lower-level tools (`grep`, `find_references`, etc.) at this layer. External clients that want raw tools should connect to the code daemon directly. The review daemon's MCP value is "ask the assistant," not "use my tools."

## Internal Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│                          libre-cr-review                            │
│                                                                     │
│  ┌────────────────────────┐  ┌──────────────────────────┐           │
│  │  HTTP/WS server        │  │  MCP server (stdio/SSE)  │           │
│  │  (axum)                │  │                          │           │
│  │  • Auth middleware     │  │  • ask_about_pr, …       │           │
│  │  • CORS                │  │                          │           │
│  └────────┬───────────────┘  └─────────────┬────────────┘           │
│           │                                │                        │
│           └────────────┬───────────────────┘                        │
│                        │                                            │
│                        ▼                                            │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │  Session manager                                              │   │
│  │  • Get/create session for pr_url                              │   │
│  │  • Load history, append turns, update notes                   │   │
│  │  • Coordinate worktree readiness with code daemon             │   │
│  └────────────────┬─────────────────────────────────────────────┘   │
│                   │                                                  │
│                   ▼                                                  │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │  Agent loop                                                   │   │
│  │  • Build messages from history + selection + verb prompt     │   │
│  │  • Compose tool set: code-daemon tools + internal PR tools   │   │
│  │  • Stream provider response, dispatch tool calls, loop       │   │
│  │  • Emit frames to caller (WS or MCP)                         │   │
│  │  • Persist turn at end                                       │   │
│  └────┬──────────────────────┬─────────────────────┬────────────┘   │
│       │                      │                     │                │
│       ▼                      ▼                     ▼                │
│  ┌──────────┐         ┌─────────────┐       ┌───────────────────┐   │
│  │ Provider │         │ Tool router │       │ Verb registry     │   │
│  │ client   │         │             │       │ • prompt template │   │
│  │ (Anthr,  │         │ • code-d    │       │ • required tools  │   │
│  │  OpenAI) │         │ • internal  │       │ • output schema   │   │
│  └──────────┘         └──────┬──────┘       └───────────────────┘   │
│                              │                                       │
│                  ┌───────────┴────────────┐                          │
│                  ▼                        ▼                          │
│          ┌───────────────┐         ┌──────────────────┐              │
│          │ MCP client    │         │ Internal tools   │              │
│          │ (to code      │         │ • get_pr_diff    │              │
│          │  daemon)      │         │ • get_pr_comments│              │
│          │               │         │ • get_selection  │              │
│          └───────────────┘         │ • add_note       │              │
│                                    └──────────────────┘              │
│                                                                     │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │  SQLite store                                                 │   │
│  │  sessions, turns, tool_traces, turns_fts                     │   │
│  └──────────────────────────────────────────────────────────────┘   │
└────────────────────────────────────────────────────────────────────┘
```

## Agent Loop

What the loop *hands the model* — the grounding rules in the system prompt, the evidence contracts (`Selection.text`, numbered reads, the three-dot PR diff), which tools are hidden from it, how prior turns are replayed, and the caps that bound all of it — is specified in `10-grounding-and-context.md`. Two field failures came out of that surface rather than out of the loop's control flow, so it is contracted separately.

Two consequences are visible in the loop itself. Worktree-management tools (`clone_repo`, `discover_repo`, `scan_for_repos`, `prepare_worktree`, `list_worktrees`, `remove_worktree`) are never offered to the model and are refused if called; `get_pr_diff` is computed by the router as a three-dot `git_diff` against `origin/<base>...HEAD` rather than read from scraped page data.

Pseudo-Rust for the core loop. The real implementation is ~300 lines including streaming + cancellation + error handling.

```rust
async fn run_turn(
    ctx: &TurnContext,
    user_question: &str,
    selection: Option<Selection>,
    verb: Option<&str>,
    sink: &mut FrameSink,         // sends WS / MCP frames
) -> Result<Turn> {
    let system = build_system_prompt(ctx, verb);
    let history = ctx.session.recent_messages(MAX_HISTORY);
    let user_msg = build_user_message(user_question, selection.as_ref());

    let mut messages = vec![system, ...history, user_msg];
    let tools = ctx.tool_router.tools_for_verb(verb);

    let mut tool_traces = Vec::new();

    for _turn in 0..MAX_TOOL_TURNS {
        let mut text_buf = String::new();
        let mut tool_uses = Vec::new();

        let stream = ctx.provider.stream(&messages, &tools).await?;
        tokio::pin!(stream);
        while let Some(event) = stream.next().await {
            match event? {
                StreamEvent::TextDelta(t) => {
                    sink.text_delta(&t).await?;
                    text_buf.push_str(&t);
                }
                StreamEvent::ToolUse(use_) => tool_uses.push(use_),
                StreamEvent::Done { usage, stop_reason } => {
                    if tool_uses.is_empty() {
                        // Final answer.
                        sink.done(usage).await?;
                        return persist_turn(ctx, text_buf, tool_traces, usage).await;
                    }
                    break;
                }
                StreamEvent::Error(e) => {
                    sink.error(&e, /*recoverable*/ false).await?;
                    return Err(e.into());
                }
            }
        }

        // Dispatch every tool call in this turn concurrently, preserving the
        // model's order for the result blocks (join_all returns outputs in
        // input order).
        let assistant_msg = make_assistant_message(text_buf, &tool_uses);
        messages.push(assistant_msg);

        for tu in &tool_uses { sink.tool_call(tu).await?; }
        let outcomes = join_all(tool_uses.iter().map(|tu| ctx.tool_router.dispatch(tu))).await;

        let mut tool_result_blocks = Vec::new();
        for (tu, result) in tool_uses.iter().zip(outcomes) {
            sink.tool_result(&tu.id, &result).await?;
            tool_traces.push(ToolTrace { call: tu.clone(), result: result.clone() });
            tool_result_blocks.push(make_tool_result_block(&tu.id, &result));
        }
        messages.push(make_user_message_with_tool_results(tool_result_blocks));
    }

    Err(Error::TooManyToolTurns)
}
```

Key properties:

- **Streaming text** flows to the UI as it arrives. Tool calls also stream so the panel can show what's happening.
- **Tool calls within a single LLM turn run in parallel** via `join_all`. A typical "find callers and history" question results in 2-3 concurrent tool dispatches; their result blocks are reassembled in the model's original order.
- **Bounded** by `[limits] max_tool_turns` (default 25) — a config field, not a constant; the pseudo-code above uses `MAX_TOOL_TURNS` as shorthand for `ctx.limits.max_tool_turns`. Past the bound, the agent has clearly gone off the rails — return an error. (Verbs that legitimately need many turns should chain explicitly, not blow this budget.)
- **Stopping** is via `tokio::select!` on the client's `stop` or its disconnect. Every ending — answered, stopped, failed — goes through the one place that stores the turn, with whatever it had by then.
- **Token usage is real.** The Anthropic stream parser reads `input_tokens` from `message_start` (`message.usage`) and `output_tokens` + `stop_reason` from `message_delta` (the API does not put them on `message_stop`); the OpenAI-compatible parser requests `stream_options: { include_usage: true }`. The final message and the per-turn `usage_in`/`usage_out` columns carry the actual tallies.
- **Turn ordinals are assigned inside the insert transaction** (`insert_turn_auto_ordinal`) so concurrent note/turn writes on a session can't collide on the `UNIQUE(session_id, ordinal)` constraint.

## Tool Router

The router presents a unified tool surface to the agent, drawing from three categories:

- **Code daemon tools** — discovered at startup by calling `tools/list` over MCP. The router caches the list and the schemas. If the code daemon restarts, the router re-discovers.
- **Internal review-daemon tools** — Rust functions registered at startup. These are PR-aware and session-aware: `get_pr_diff(session_id)`, `get_pr_comments(session_id)`, `get_selection(session_id)`, `add_note(session_id, content)`.
- **Presentation tools** — bounded set that affect what the user sees in the browser. Registered statically in the daemon. Routed *back* over the active WebSocket to the extension; see `09-presentation-tools.md`.

When the agent invokes a tool, the router dispatches by category:

- Code-daemon tools → MCP `tools/call` over stdio to the child process.
- Internal tools → direct Rust call.
- Presentation tools → send a `presentation_call` frame on the current turn's WebSocket, await a `presentation_result` reply (5 s timeout).

The tool's `repo_path` argument is set automatically for tools that take one — the router knows the current session's worktree path and injects it. The agent never has to know the local filesystem layout.

The presentation-tool category is only registered for turns that have an active WebSocket (i.e., reached via the extension's `/v1/sessions/:id/chat`). When the same agent loop is reached via the daemon's external MCP server (`ask_about_pr`), there is no extension to talk to and presentation tools are not registered. The agent simply doesn't see them in that mode.

## Internal Tools (Detailed)

- **`get_pr_diff`** `{ paths?: string[] }` → `{ files: [{ path, status, hunks }] }`, or a manifest
  Computed by the router as a three-dot `git_diff` (`merge_base: true`) against `origin/<base>...HEAD` on the session's worktree; the scraped payload is only the fallback when no worktree or base branch is known. No `additions` / `deletions` counts. `paths` narrows it, and narrowing matters — see `10-grounding-and-context.md` § The context budget.

  **It never answers an empty file list for a diff it could not compute.** A missing checkout, or a page that did not state the base branch, yields `unavailable: true` with the reason — `{files: []}` reads as "this PR changes nothing", and was reviewed as such when a GitHub markup change left `base_branch` unscraped. When the base is unstated but the repository is known, the diff is computed against the repository's **default branch** and carries `base_ref` plus `base_ref_assumed: true`: most PRs target it, and a guessed base that reads as a stated one is how a wrong diff becomes a confident answer.

  **Called without `paths` on a large PR, it answers with a file manifest instead of content**: `{ files_only: true, total_chars, files: [{ path, status, hunks, chars }], note }`. The threshold is 60,000 chars of serialized diff.

  Measured on a real PR: 73 files, 643,463 chars, of which the model received the first 20,000 — three percent, cut mid-JSON, and mostly `uv.lock` and CI workflow churn because files arrive in path order. The model recovered by issuing scoped `git_diff` calls, but nothing had told it what it was choosing between. A manifest of that PR is a few thousand chars and answers exactly that question. This is truncate-and-tell one level up: when a result is too big, the useful answer is a smaller *complete* thing, not the first slice of a large one.

- **`get_pr_comments`** `{}` → `{ comments: [{ thread_id, comment_id, author, body, anchor, file?, line?, start_line?, side?, resolved, resolved_by?, created_at? }], total, truncated }`
  Existing **review** comments — the threads on the diff. Top-level
  conversation comments are not included. Replies are flattened: one row per
  comment, sharing `thread_id`. `comment_id` is `databaseId`, the same id the
  REST API uses. Each comment carries its thread's `resolved` state so the
  model does not re-raise a settled point.

  `anchor` says what the thread is attached to, and which of the location
  fields are therefore present:

  | `anchor` | Fields | What it is |
  |---|---|---|
  | `line` | `file`, `line`, `side`, `start_line?` | A diff line. The model can read that location and judge the concern against it. |
  | `file` | `file` | A file-level review comment (`markersMap` key `FILE`). |
  | `none` | — | GitHub's payload gives no anchor. Typically a thread on a line later commits rewrote. |

  `anchor: "none"` is common, not exceptional — 17 of 29 threads on the
  measured PR, one of them unresolved. Such a thread is still a real concern,
  so it is reported rather than dropped; the model locates it from the body.

  Captured by the extension from the page's embedded JSON payload, not the DOM.
  The DOM shows only *unresolved* threads whose file is rendered — on one PR
  with 13 resolved reply threads, zero were in the DOM with the annotated file
  on screen — so a DOM scrape reports almost nothing. Bounded at capture — 100
  comments, 1,200 chars per body — and `truncated` is true when that bit, or
  GitHub's own thread pagination, dropped anything.

  Session `pr_data` **carries comments forward**: a scrape that says nothing
  about them (the Conversation tab, whose payload has none) leaves the stored
  ones in place rather than replacing the row with a version that has none.
  Absent is not empty here either — a page that cannot see something must not
  erase it.

  When the extension could not read the payload at all, the result carries
  `unavailable: true` instead of an empty list. An empty `comments` with no
  such flag means the PR genuinely has no line comments. The tool previously
  always returned `{ comments: [] }` — see `CHANGELOG-TESTING.md`.

- **`get_pr_metadata`** `{}` → `{ title, description, author, base_branch, head_branch }`
  Copied from the scraped `pr_data`; no `files_changed`.

- **`get_selection`** `{}` → `{ file, start_line, end_line, content } | null`
  The user's selection at question time. Set by the WS handshake.

- **`add_note`** `{ content: string, severity?: string }` → `{ note_id }`
  Lets the agent itself jot down something to surface in the export. The user can also do this manually via the UI. Severity is one of `info`, `suggestion`, `warning`, `critical` — drives sorting and styling in the export draft.

- **`session_history_search`** `{ query: string }` → `{ matches: [{ turn_id, snippet }] }`
  Lets the agent reference past turns ("you said earlier that…"). Hits the SQLite FTS index.

## LLM Provider Layer

Mirrors the POC's shape: a trait with implementations per provider.

```rust
trait Provider: Send + Sync {
    fn id(&self) -> &str;
    async fn stream(&self, messages: &[Message], tools: &[ToolSchema])
        -> Result<impl Stream<Item = Result<StreamEvent>> + Send>;
    async fn validate(&self) -> Result<()>;
    // Providers opt in; the default returns "not supported".
    async fn list_models(&self) -> Result<Vec<ModelInfo>>;
}

struct ModelInfo {
    id: String,
    display_name: Option<String>,
    /// The model's context window, when this provider can state one.
    context_tokens: Option<u64>,
    /// The most it will emit in one answer, when stated. Bounds the suggested
    /// `max_tokens`; see § Models.
    max_output_tokens: Option<u64>,
}
```

**Config capabilities are the provider's to declare.** `Provider::capabilities`
returns a `ProviderCapabilities` saying which of the provider block's fields it
actually reads; the default supports everything, so a provider opts *out* of
what it ignores and forgetting to declare leaves fields editable rather than
silently greying them out. `GET /v1/provider/capabilities` returns the map for
every kind, and the settings page **hides** the rest rather than greying it out: a
disabled input still reads as a setting that exists and is merely unavailable,
while these simply do not apply.

| Provider | Ignores |
|---|---|
| `chatgpt` | API key (it signs in), temperature, max tokens |
| `mock` | API key, endpoint, temperature, max tokens, model |
| `anthropic`, `openai_compat` | nothing |

**Model capabilities are the provider's to report.** `list_models` is the only
place that knows how a given API describes its models, and `ModelInfo` is the
shape every provider answers in — so a new provider implements one method and
everything downstream (the settings page's picker, cap sizing) works without
knowing which provider it is talking to. `context_tokens` is `None` where an
API does not state a window; it is never inferred from a model id.

| Provider | `context_tokens` | `max_output_tokens` |
|---|---|---|
| `chatgpt` | `context_window` on the Codex model list | not stated |
| `openai_compat` | `context_length` — OpenRouter states it, api.openai.com does not | `top_provider.max_completion_tokens` (OpenRouter) |
| `anthropic` | not stated by its model list | not stated |
| `mock` | none | none |

**Three numbers, easily confused.** `provider.max_tokens` caps what the model
may *emit in one answer* and is sent to the API as such. `context_tokens` is
the window holding input and output together — sending it as `max_tokens` is
rejected by most APIs. The `[limits]` character caps bound what *we* feed in.
The settings page calls the field "Longest answer" for that reason, and
names a model's stated output ceiling next to it.

Picking a model fills in a **derived suggestion**, not that ceiling —
`config::suggested_max_tokens(context_tokens, max_output_tokens)`, returned by
the same `/v1/limits/derive` route as the character caps, because the answer's
headroom comes out of the same window:

    8% of the context, floored at 8,192, ceilinged at 32,768,
    never more than half the window, then bounded by the model's
    stated output ceiling.

| Context | Suggested |
|---|---|
| 16,000 | 8,000 (half the window) |
| 64,000 | 8,192 (the floor) |
| 128,000 | 10,240 |
| 272,000 | 21,760 |
| 1,048,576 | 32,768 |

A fraction, because on Anthropic — and most OpenAI-compatible providers —
`input + max_tokens` must fit the window, so reserving the full output ceiling
starves the conversation of input room: 943,718 on a 1,048,576-token model
leaves ~105k for everything else. Floored at 8,192, because reasoning models spend
thinking tokens against this: 4,096 can go entirely on thinking, truncating the
answer before it writes a visible word. Capped at half the window besides, so
the floor cannot outgrow a small context. Ceilinged, because past a point more headroom buys
nothing — an answer to a review question is not 200k tokens long. The model's
own ceiling overrides all three: asking for more than it will emit is an error,
not a preference.

The hint states that ceiling and the input room the current value leaves.
Anything lower is the reviewer's call, and a deliberate setting survives a
reload.

Provider kinds for v2 (`provider.kind` in config):

- **`mock`** — no network; canned responses for development and tests.
- **`anthropic`** — official Messages API. Streaming SSE. Tool-use loop. 120 s timeout. Implements `list_models` via `GET /v1/models`.
- **`openai_compat`** — chat completions with tool calls. Works against api.openai.com, OpenRouter, Ollama, and any compatible endpoint.
- **`chatgpt`** — a ChatGPT Plus/Pro subscription via OpenAI's Codex OAuth. Responses API, not chat completions. See § ChatGPT subscription provider.

Both streaming parsers are symmetric on failure: an `event: error` frame becomes a `StreamEvent::Error` carrying the API's message (rather than a generic "ended without done"), and buffered tool-call state is flushed into a `ToolUse` on early EOF instead of being silently dropped. Streamed tool inputs are accumulated per block/call id and emitted as a single well-formed `ToolUse`, never per-fragment.

Credential resolution (`anthropic` / `openai_compat`): the stored (decrypted) key always wins; when it is empty the daemon falls back to the standard ambient environment variable for the kind — `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`. This lets a user with the env var set never paste a key. Env vars only — the daemon never reads Claude Code / Claude CLI credentials, keychains, or `~/.claude/*` (Anthropic's terms restrict subscription OAuth tokens to Claude Code itself).

The `chatgpt` kind is the deliberate exception to that last sentence, and the
asymmetry is the provider's doing, not ours: OpenAI publishes the Codex OAuth
client id and flow, and third-party clients (opencode and its auth plugins)
use it. Anthropic publishes no equivalent. We follow what each vendor
documents rather than a blanket rule.

Configuration includes:
- Model
- Endpoint override
- Max tokens
- Temperature (defaults to **0.2**). Not zero: greedy decoding makes a repeated tool call an absorbing state — identical context produces the identical call, whose result is identical again, so nothing moves. A live question spent 27 identical greps that way before the round limit stopped it. The loop guards catch the repetition regardless (`10-grounding-and-context.md`), but the default should not invite it. Raise it further for free-form explanation verbs; keep it low for tool routing.
- Optional system prompt prepended to every turn ("global instructions")

## ChatGPT subscription provider

> **Status: built.** Specified first, then implemented; the two deviations the
> implementation forced are marked below.

A reviewer with a ChatGPT Plus/Pro subscription can sign in and spend that
subscription instead of API credit. This is the same flow OpenAI's own Codex
CLI performs, with the same public client id.

**Personal use, and gated as such.** Every client that implements this flow
states it is for personal development use, not for hosted or multi-user
services, and libre-cr is a tool other people install. So: the kind is never a
default, it is selected explicitly in the settings page, and the UI says in one
line that it spends the user's own subscription and is intended for personal
use. No fallback ever selects it, and nothing about it is enabled by
installing libre-cr.

### Sign-in

PKCE authorization-code flow, driven from the settings page:

| Step | What happens |
|---|---|
| 1 | The UI posts `POST /v1/provider/chatgpt/login`. The daemon generates a PKCE verifier/challenge, binds a loopback listener on `127.0.0.1:1455`, and returns the authorize URL. |
| 2 | The user opens it and signs in to ChatGPT. |
| 3 | OpenAI redirects to `http://localhost:1455/auth/callback?code=…`. The daemon's listener takes the code, closes the listener, and exchanges it at `https://auth.openai.com/oauth/token`. |
| 4 | Tokens are stored; the UI polls `GET /v1/provider/chatgpt/status` and shows the signed-in account. |

Authorization parameters, as the Codex CLI sends them: `client_id=app_EMoamEEZ73f0CkXaXp7hrann`, `response_type=code`, `redirect_uri=http://localhost:1455/auth/callback`, `code_challenge_method=S256`, `id_token_add_organizations=true`, `codex_cli_simplified_flow=true`, and an `originator` naming this client.

The fixed port is OpenAI's, not ours — the redirect URI is registered against
that client id, so port 1455 must be free for the duration of the sign-in. A
port already in use fails the login with that reason rather than silently
falling back.

### Tokens

Stored as `~/.config/libre-cr/chatgpt-auth.json`, mode `0600`, holding
`{ access, refresh, expires_ms, account_id }`. `account_id` is read from the
id-token claims at exchange time.

**Deviation:** the tokens are *not* encrypted with the install key, as first
specified. The install key lives in the same directory on the same disk, so
encrypting there buys obfuscation, not protection. `api_key_enc` is encrypted
for a different reason — it sits inside `review.toml`, a file users open, paste
and share — which does not apply to a dedicated `0600` file. This also matches
what Codex CLI does with the same tokens.

If the user already runs Codex CLI, `~/.codex/auth.json` holds the same shape.
The daemon does **not** read it: an interactive sign-in makes the daemon's
access explicit and revocable on its own terms, and a shared file makes two
programs' refresh cycles race. (Reading it is the obvious convenience request;
it is declined for those two reasons, not for a technical one.)

Refresh happens when fewer than 30 seconds remain before expiry, and once
more on a 401 before the turn is failed. A refresh that fails clears the
stored tokens and surfaces "signed out" rather than retrying.

### Requests

The subscription backend speaks the **Responses API**, so this provider is a
separate implementation, not a variant of `openai_compat`:

- Base URL `https://chatgpt.com/backend-api/wham`, path `/responses`. Overridable by the endpoint field, since OpenAI has renamed this path before (it was `.../codex`).
- Headers: `Authorization: Bearer <access>`, `ChatGPT-Account-Id: <account_id>`, and `originator: libre_cr` — this client's own name, not a borrowed one.
- The token file is `provider.chatgpt_token_file` in config (default `~/.config/libre-cr/chatgpt-auth.json`), not a fixed path: two daemons — or a test run — must not share one sign-in by accident.
- The system prompt goes in `instructions`, not as a message; message content parts are typed `input_text` / `output_text`, not `text`; `store: false` is mandatory.
- Tool calls are `function_call` items addressed by `call_id`, and results are `function_call_output` items carrying the same id. The streaming item id is *not* the call id; conflating them silently breaks the tool loop.
- Tool schemas are flat (`{ type: "function", name, description, parameters }`) rather than nested under `function`.
- Streaming events are Responses-API events (`response.output_text.delta`, function-call argument deltas keyed by item id, a terminal `response.completed` carrying usage), mapped onto the same `StreamEvent` the rest of the daemon already consumes — so the agent loop, the caps, and the panel need no changes. Buffered calls are flushed on early EOF, the same guarantee the other two providers give.

**Deviation:** `temperature` and the token cap are not sent. The reasoning
models this subscription serves reject sampling parameters, so the config's
values apply to every other kind and are ignored here rather than producing a
400 on every turn.

### Models

`list_models` asks the backend: `GET {base}/models?client_version=<v>`, mapping
each entry's `slug` to a model id in the order returned.

**The list is gated on `client_version`.** Measured against a live account:
`1.0.0` returned 8 models, `0.99.0` returned 1, `0.80.0` returned none. So a
version that has fallen behind does not error — it quietly returns fewer
models, or an empty list. An empty list is therefore reported as a stale
client, not as a subscription without models, and the constant is raised as
the backend moves on.

The model field stays free text regardless: a list the daemon cannot fetch, or
a model newer than the gate, must not stop a user from typing an id.

A response with **no** `models` list is a different failure from an **empty**
one, and they are reported differently: the first means the endpoint is not
this backend at all, the second means this backend offered nothing. Selecting
this kind with an endpoint left over from another provider sent the sign-in to
OpenRouter, which answered `200 {data: […]}` — and a version that conflated the
two blamed `client_version` for it.

> **Corrected 2026-09-11.** This section first claimed the backend exposes no
> model list, so `list_models` returned a hardcoded catalogue. Both halves were
> wrong: the endpoint exists, and the catalogue — written from an assistant's
> training data rather than from the API — offered ids (`gpt-5.2-codex`,
> `gpt-5.1`) that do not exist on it. Found by the user: "I only see pretty old
> models". The lesson is the one the grounding spec already states about
> answers, applied to specs: state what was observed, not what was recalled.

## Worktree freshness

The checkout is prepared when a session is created, and **refreshed when it is
not on the commit the page is showing**. The extension sends the head SHA it
scraped on every session open, and the daemon compares it against
`sessions.worktree_sha` — the commit the code daemon reported after preparing.
When they differ, the session is not ready: `worktree_ready: false` with `pending_action: "worktree_updating"`, and
the panel says the branch is being updated rather than answering from the old
tree. `prepare_worktree` is idempotent — it re-fetches and resets a diverged
worktree — so one call both builds and refreshes one, and the scraped SHA is
passed as `expected_sha` so a session that has not moved does not fetch its PR
again.

**The base branch can be stale on its own.** A checkout on the right commit is
still prepared once per daemon run (`pending_action: "worktree_checking"`),
which refreshes the repository's branches the first time. Without it, a PR that
was opened before the base was ever refreshed kept the base of the original
clone for good: a 20-file PR read as 1,959 files, four months of merged work
included. The panel does not open itself for this wait, since the PR has
nothing new to announce.

Waiting is the point. `get_pr_diff`, `read_file` and `grep` all read that
checkout, so answering from a tree known to be behind produces exactly the
confident-but-wrong output the grounding rules exist to prevent
(`10-grounding-and-context.md`). The wait is the same one a first visit
already imposes; only the message differs, because "cloning a repo" and
"catching up to new commits" set different expectations.

**The comparison is state, not an event.** An earlier version asked whether the
scraped SHA differed from the last one *stored*, which loses the signal
permanently the moment anything records the new SHA without completing the
fetch. That happened in the field: a page load on an older daemon stored the new
SHA and did nothing with it, so every later load compared that SHA to itself and
served a four-day-old checkout while the panel's own banner said the PR had
changed. A checkout whose SHA is unknown — prepared before this was recorded, or
by a prepare that could not report one — counts as stale and is refreshed once.

**Freshness is judged against what the page shows**, not against the remote:
the SHA comes from the scrape, so a tab left open for an hour is checked
against the SHA it was loaded with. Deliberate — it keeps the daemon consistent
with the diff the reviewer is looking at, and costs no fetch per question. A PR
that moves while the tab sits idle is caught on the next page load, which is
also when the "PR diff changed" banner appears.

## Conversation Storage (SQLite)

Four tables plus an FTS index: `sessions`, `turns`, `tool_traces`, and
`turns_fts`. There is no `notes` table and no `providers` table — a note is a
`turns` row with `kind = "note"` (see `07-conversation-and-notes.md`), and the
provider lives in config, not the database.

```sql
CREATE TABLE sessions (
  session_id   TEXT PRIMARY KEY,
  pr_url       TEXT NOT NULL UNIQUE,
  pr_owner     TEXT NOT NULL,
  pr_repo      TEXT NOT NULL,
  pr_number    INTEGER NOT NULL,
  repo_id      TEXT,                       -- resolved by code daemon (nullable until ready)
  worktree_path TEXT,                       -- nullable until ready
  pr_data      TEXT NOT NULL,               -- JSON: title, description, author, branches, files
  head_sha     TEXT,                       -- last observed PR head; drives the "diff changed" banner
  created_at   INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL
);

CREATE TABLE turns (
  turn_id      TEXT PRIMARY KEY,
  session_id   TEXT NOT NULL REFERENCES sessions(session_id),
  ordinal      INTEGER NOT NULL,            -- monotonically increasing per session
  kind         TEXT NOT NULL,               -- "question" | "note"
  status       TEXT NOT NULL,               -- "ok" | "cancelled" | "error"
  verb         TEXT,                        -- nullable
  question     TEXT,                        -- nullable for notes
  selection    TEXT,                        -- JSON; nullable
  answer       TEXT,                        -- the answer's text, all rounds; nullable for notes
  error        TEXT,                        -- why a turn with status "error" failed
  user_content TEXT,                        -- for kind="note": the user's note body
  severity     TEXT,                        -- for notes / agent-flagged issues
  usage_in     INTEGER,
  usage_out    INTEGER,
  source_turn_id TEXT,                      -- for a note saved from an answer: the turn it came from
  created_at   INTEGER NOT NULL,
  UNIQUE (session_id, ordinal)
);

CREATE TABLE tool_traces (
  trace_id     TEXT PRIMARY KEY,
  turn_id      TEXT NOT NULL REFERENCES turns(turn_id),
  ordinal      INTEGER NOT NULL,
  tool_name    TEXT NOT NULL,
  input_json   TEXT NOT NULL,
  output_json  TEXT NOT NULL,
  duration_ms  INTEGER NOT NULL,
  ok           INTEGER NOT NULL,            -- 0/1
  round        INTEGER NOT NULL,            -- calls of one round were asked for together
  answer_offset INTEGER NOT NULL,           -- bytes of the answer written before the call
  truncated_from INTEGER,                   -- original size, when the model got less
  UNIQUE (turn_id, ordinal)
);

CREATE TABLE browsers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash      TEXT NOT NULL UNIQUE,     -- SHA-256; the token itself is not kept
  name            TEXT NOT NULL,
  origin          TEXT NOT NULL,
  paired_at       INTEGER,                  -- null: every browser on the daemon's own token
  last_active_at  INTEGER NOT NULL
);

CREATE VIRTUAL TABLE turns_fts USING fts5(
  question, answer, user_content,
  content='turns', content_rowid='rowid'
);
```

A turn is stored as one row and read as two messages: the answer is cut at each round's `answer_offset`, so its text and its calls come back in the order they happened. Rows from before those columns existed have their calls first.

Migrations live in a `_schema_version` table; the daemon refuses to run against a newer schema than it knows.

## Configuration

Config file: `~/.config/libre-cr/review.toml`.

```toml
[server]
bind = "127.0.0.1"
port = 8765                    # 0 = a free one per start; resolved port written to endpoint file
endpoint_file = "~/.config/libre-cr/endpoint"
token_file = "~/.config/libre-cr/token"
extension_origin = ""          # written by extension on first-run pairing; informational only

[storage]
data_dir = "~/.local/share/libre-cr-review"
db = "~/.local/share/libre-cr-review/state.db"

[provider]
kind = "anthropic"             # "mock" | "anthropic" | "openai_compat" | "chatgpt"; default is "mock"
api_key_enc = "<encrypted>"    # AES-GCM; empty → fall back to ANTHROPIC_API_KEY / OPENAI_API_KEY env var. Unused by "mock" and "chatgpt".
model = "claude-sonnet-4-7-20260101"   # placeholder
max_tokens = 8192              # per answer, not the context window; a reasoning model can spend 4k on thinking alone
temperature = 0.2              # not 0: greedy decoding makes tool-call loops an absorbing state
endpoint = ""                  # optional override

[code_daemon]
mode = "spawn"                 # "spawn" | "external"
binary = "libre-cr-code"              # path; spawn mode launches this with `mcp-stdio`
external_socket = ""           # for mode = "external"
restart_on_failure = true
max_restarts_per_hour = 5

[mcp_server]
enabled = true
stdio = true                   # libre-cr-review mcp-stdio works
sse = true                     # /mcp on HTTP listener

[global_instructions]
text = ""                      # prepended to system prompt every turn

[limits]
max_tool_turns = 25            # tool rounds before the model must answer
session_idle_evict_days = 90
# Context caps. Everything the model sees is bounded, so a long conversation
# cannot outgrow the model's context window. Exceeding a cap never fails the
# turn: the tool result is truncated, the model is told to narrow its next
# request, and the `tool_result` frame carries `truncated_from` so the panel
# can say it happened.
max_tool_result_chars = 20000  # one live tool result
max_turn_tool_chars = 120000   # all live tool output for one answer
max_history_chars = 200000     # earlier conversation sent with a new message
```

Why these are tunable rather than constants: the right values depend on the
model's context window, and the same PR can produce wildly different tool
output. One `get_pr_diff` without `paths` measured 589,499 chars (~168k tokens)
on a real PR — over half of a 262k-token context in a single tool result.

## Settings

The daemon owns its config, and the extension's settings page is the one editor for it (`05-browser-extension.md` § Settings Page). There used to be two: a page served by the daemon for the provider and the limits, and the extension's for pairing and the theme. The reviewer had to know which was where, and only one of them could look like the product. The daemon keeps what a page can't be trusted with: it validates every value, encrypts the key and never returns it.

**The stored key is bound to where it was saved for.** A key is only ever sent to the kind and endpoint it was saved with. The page sends an empty `api_key` whenever the form names another, both when it lists models and when it saves, so changing the endpoint can't hand the old key to a new server.

**Changing the kind clears the fields that belonged to the previous one**: endpoint, model, key. A leftover endpoint is not a harmless default: it silently points the new provider at the old provider's server.

**Limits follow the model.** `GET /v1/limits/derive?context_tokens=N` returns the answer length and the character caps that suit a window. Picking a model whose window is known fills them into the form, and the page says so. It writes nothing: they reach `review.toml` when the form is saved.

The division itself (`config::derive_limits`) is provider-agnostic: what a model's window *is* comes from the provider, how a window is divided into caps is one policy shared by all of them. Characters per token is stated explicitly (3.5, source code being denser than prose) rather than buried, and the fractions are the ones the hand-tuned defaults already imply at a 262k window — so applying it to an existing setup reproduces roughly what is configured rather than silently re-tuning it. Floors keep a small window from producing caps the agent loop cannot make progress under.

The `limits` patch is partial — unmentioned caps are left alone — and every value is range-checked, so a zero cap answers 400 with the reason rather than storing a config that hands the model empty tool results.

Pairing flow (first run):

1. User installs extension and runs the daemon via `libre-cr start` (instructions in `08-distribution.md`).
2. The user runs `libre-cr pair`, which issues a one-time code through the running daemon (`POST /v1/pair/issue`).
3. The extension's settings page accepts the pairing code (typed, or pre-filled from a pairing deep-link). On submit it hits `POST /v1/pair` with the code and its origin, and receives `{ token, extension_origin }`.
4. Daemon persists the extension's origin to `review.toml` (diagnostics only — CORS does not key on it). Subsequent requests are authenticated by the bearer token alone; the recorded origin is never enforced.

## Concurrency and Cancellation

- Each WS connection is a `tokio` task. Many can be open concurrently (different PRs or follow-up questions).
- A single PR session can have at most one in-flight `ask`. Concurrent attempts on the same session return `409 Conflict`. (We could queue them, but for code review the extra UX complexity isn't worth it; reviewer can wait.) The single-flight claim is an RAII drop-guard, so a failed WS upgrade or a handler panic releases the session instead of leaving it wedged at `409` until restart.
- Cancellation paths:
  - Client closes WS → server aborts.
  - User closes the PR tab → extension closes WS → server aborts.
  - Daemon shutdown → *intended:* all in-flight turns marked `cancelled`, transaction-committed, then process exits. Not built; see § Process Model.

## Error Handling

Error responses include a machine-readable code and a human-readable message:

```json
{ "error": "code_daemon_unavailable", "message": "Code intelligence is currently unavailable. Try again in a moment." }
```

`recoverable` exists on the envelope type but is never populated on an HTTP
response (it is omitted when absent). Only the WebSocket `error` frame carries
a real `recoverable` flag.

Categories:

| Code | Meaning | Extension reaction |
|---|---|---|
| `unauthorized` | Bad/missing token | Re-pair prompt |
| `origin_rejected` | reserved (origin checks removed; CORS is `*`) | — |
| `code_daemon_unavailable` | Child crashed, restart pending | Show banner, allow retry |
| `provider_unauthorized` | LLM key bad | Show the error; the settings page says whether a new key works |
| `provider_rate_limited` | 429 | Show toast, retry after delay |
| `provider_timeout` | 120 s elapsed | Allow retry |
| `worktree_pending` | Worktree not ready yet | Spinner; auto-retry |
| `worktree_failed` | Fetch failed (e.g., private PR) | Show specific error |
| `validation_failed` | Bad payload from extension | Bug; log and surface |
| `internal` | Unhandled | Show "something went wrong"; log includes a trace ID |

## Logging and Telemetry

- Structured logs via `tracing`. Same defaults as the code daemon.
- Per-turn span: `session_id`, `verb`, `provider`, `model`, `input_tokens`, `output_tokens`, `tool_call_count`, `wall_ms`, `result`.
- **No outbound telemetry.** Logs are local. Sampling and aggregation is on-disk and the user can opt into a planned "anonymized usage stats" report later.

## What This Daemon Does Not Do

- It does not edit code.
- It does not post to GitHub. Export goes to clipboard or to a structured response the extension copies into the GitHub composer.
- It does not run CI, lint, or tests. If we want test-related answers, we use the code daemon's git/AST tools to inspect tests, not to run them.
- It does not learn or fine-tune. The conversation history is for the user, not training.
- It does not share data between users. There is no server-side anything.
