# Architecture

## System Diagram

```
┌──────────────────────────────────────────────────────────────────┐
│                         User's machine                            │
│                                                                   │
│  ┌─────────────────────────┐                                      │
│  │  Browser                 │                                      │
│  │  ┌────────────────────┐  │                                      │
│  │  │ Browser extension   │  │   HTTP + WebSocket                  │
│  │  │ • PR scrape         │  │   localhost:<port>                  │
│  │  │ • Selection UI      │  │   bearer token                      │
│  │  │ • chat panel        │──┼─────────────────────────┐           │
│  │  │ • Floating widgets  │  │                         │           │
│  │  └────────────────────┘  │                         │           │
│  └─────────────────────────┘                          ▼           │
│                                            ┌────────────────────┐ │
│                                            │  Review daemon     │ │
│                                            │  (libre-cr-review) │ │
│                                            │                    │ │
│                                            │  • Agent loop      │ │
│                                            │  • LLM provider    │ │
│                                            │  • Verb prompts    │ │
│                                            │  • Per-PR state    │ │
│                                            │  • SQLite store    │ │
│                                            │  • Worktree mgr    │ │
│                                            │                    │ │
│                                            │  Also: MCP server  │◄──── external MCP
│                                            │    ask_about_pr,   │     clients
│                                            │    list_sessions   │     (Claude Code,
│                                            │                    │      Desktop, …)
│                                            └─────────┬──────────┘ │
│                                                      │            │
│                                                      │  MCP       │
│                                                      │  (stdio)   │
│                                                      ▼            │
│                                            ┌────────────────────┐ │
│                                            │  Code daemon       │◄──── external MCP
│                                            │  (libre-cr-code)   │     clients
│                                            │                    │     (standalone use)
│                                            │  • list_symbols    │ │
│                                            │  • find_references │ │
│                                            │  • grep            │ │
│                                            │  • git_log/blame   │ │
│                                            │  • read_file       │ │
│                                            │  • discover_repo   │ │
│                                            │  • prepare_worktree│ │
│                                            │                    │ │
│                                            │  Phase C: LSP      │ │
│                                            │  backend (opt-in)  │ │
│                                            └─────────┬──────────┘ │
│                                                      │            │
│                                                      ▼            │
│                                            ┌────────────────────┐ │
│                                            │  Local git repos   │ │
│                                            │  Worktrees         │ │
│                                            └────────────────────┘ │
│                                                                   │
└──────────────────────────────────────────────────────────────────┘
                                              │
                                              │  HTTPS
                                              ▼
                                    ┌──────────────────┐
                                    │  LLM provider    │
                                    │  (Anthropic,     │
                                    │   OpenAI, etc.)  │
                                    └──────────────────┘
```

## Components

### Browser extension

- Shows itself on GitHub PR pages (a content script and a background worker; Manifest V3 in Chrome, V2 in Firefox).
- Detects PR context and scrapes PR data from the DOM (carries over from POC).
- Mounts a Shadow-DOM-isolated UI shell with floating widgets.
- Captures user selections in the diff (lines, ranges, files).
- Sends questions + selection context to the review daemon over HTTP/WebSocket.
- Renders streamed answers and persists nothing locally — all state lives in the daemon.

### Review daemon (`libre-cr-review`)

- A long-running Rust process. Started on first use, supervised, listens on a localhost port.
- Owns the LLM client and provider config.
- Owns the agent loop — runs LLM ↔ tool turns until an answer is produced.
- Owns per-PR conversation state, persisted in SQLite.
- Orchestrates worktree readiness *per session* by calling the code daemon's `discover_repo` and `prepare_worktree` tools — does not implement repo discovery or `git worktree add` itself. The resulting worktree path is recorded on the session row and surfaced to the extension via `worktree_ready` / `repo_local_path`. Eviction and disk-side worktree lifecycle are the code daemon's job.
- Acts as an MCP **client** to the code daemon (spawns it as a child process by default, can also connect to a user-managed instance).
- Acts as an HTTP/WS **server** for the browser extension.
- Acts as an MCP **server** itself, exposing high-level tools like `ask_about_pr` for external AI clients.

### Code daemon (`libre-cr-code`)

- A long-running Rust process exposing an MCP server over stdio (default) or local socket.
- Owns code intelligence: AST queries (tree-sitter), structural search (ast-grep), text search (ripgrep), git operations (gitoxide).
- Owns repo discovery and worktree primitives — finding which local checkout matches a remote URL, creating/cleaning worktrees for arbitrary refs.
- Knows nothing about PRs, LLMs, or conversations. Every tool takes a `repo_path` argument.
- Standalone product: usable by any MCP client (Claude Code, Claude Desktop, custom agents) without ever installing the review daemon or the browser extension.

## Ownership Boundary

The split between code daemon and review daemon is enforced by the kinds of arguments each component's tools accept.

| Code daemon owns | Review daemon owns |
|---|---|
| Tools that take `repo_path` and ref/file/symbol arguments | Tools and APIs that take `pr_id` or `session_id` arguments |
| Local checkouts, worktrees, indexed code structure | PR identity, scraped PR data, conversation history |
| Stateless and ref-aware operations (find this symbol on this commit) | Stateful, conversational operations |
| MCP tools only | HTTP API for extension + MCP server for external clients |
| Could be replaced by a third-party MCP server with the same tool surface | Specific to this product |

If a tool needs a `pr_id`, it belongs in the review daemon. If a tool needs only a `repo_path` + git ref, it belongs in the code daemon.

## Data Flow: Asking a Question

```
1. User opens PR in browser
   ─→ Extension scrapes PR context (owner/repo/number/diff/comments)
   ─→ Extension POSTs to review daemon: POST /v1/sessions
   ─→ Review daemon:
        • Looks up or creates a session row in SQLite
        • Calls code daemon: discover_repo(remote_url)
        • Calls code daemon: prepare_worktree(repo_path, pr_ref)
        • Returns session info to extension (worktree ready)

2. User selects code in diff, clicks a verb or types a question
   ─→ Extension opens WebSocket: /v1/sessions/<session-id>/chat
   ─→ Sends the message: its text, the selection it is about, the action (if a verb)
   ─→ Review daemon:
        • Loads conversation history for this session
        • Resolves verb (if any) to a prompt template
        • Composes system prompt + history + selection context + question
        • Starts agent loop:
            loop:
              LLM call (with code-daemon tools, internal tools, and
                         presentation tools all registered)
              if response is final text: stream to extension, exit loop
              for each tool_use:
                dispatch by category:
                  ─ code-daemon tools → MCP call to code daemon
                  ─ internal tools    → direct Rust call (PR/session data)
                  ─ presentation tools→ presentation_call frame on the WS,
                                        extension executes, replies
                append result to messages
        • Persist new turn (message, all tool calls, answer) to SQLite

3. Extension streams the answer into the panel
   (Streaming surfaces three frame kinds: text_delta, tool_call/result,
    and presentation_call/result. The extension renders presentation calls
    immediately — highlighting lines, scrolling, etc. See 09-presentation-tools.md.)
   ─→ User can ask follow-up questions in the same panel (same session)
   ─→ Conversation accumulates per-PR

4. When user is done reviewing:
   ─→ Extension calls POST /v1/sessions/<session-id>/export
   ─→ Review daemon returns a Markdown draft assembled from the conversation
   ─→ Extension copies to clipboard / opens GitHub review composer for the user to paste
```

## Data Flow: External MCP Client

```
Claude Desktop or Claude Code connects to review daemon's MCP server.

Tools exposed:
  • ask_about_pr(pr_url, question, selection?) → string
  • list_sessions() → [{ pr_url, last_active }]
  • get_session_notes(pr_url) → markdown

Tools NOT exposed at the review-daemon MCP layer:
  • Anything that bypasses the agent loop (the value here is the prompts + verbs)

To use the code daemon directly with no review-daemon involvement:
  External client connects to libre-cr-code MCP server, calls its tools
  with repo_path arguments. Fully standalone path.
```

## Transports

### Extension ↔ review daemon: localhost HTTP + WebSocket

- Daemon binds 127.0.0.1 on a port read from a config file (default 8765, or a free one if that is taken; written on startup).
- Token authentication: every request carries a 256-bit bearer token. The CLI reads the daemon's own from `~/.config/libre-cr/token` (mode 0600). A browser gets one of its own by pairing, in the extension's settings page, and keeps it in `browser.storage.local`; the daemon stores only its hash. Browsers that paired before this still use the daemon's own. The token is included as `Authorization: Bearer <token>` on every request.
- Origin recording: the extension origin learned at pairing is persisted for diagnostics only. It is never enforced — the bearer token is the sole request boundary (see the CORS bullet below).
- CORS: permissive (`*`). The bearer token is the boundary; content-script requests carry the page origin under MV3, so an extension-origin allowlist would block the product.
- One-shot requests use HTTP POST (init, export, list sessions). Streaming responses (ask) use WebSocket.
- The WebSocket carries two distinct directions of streaming during a turn:
  - **Daemon → extension:** `text_delta`, `tool_call`, `tool_result`, `presentation_call`, `error`, framed by `message_start` and `message_done`.
  - **Extension → daemon:** the `message`, then a `presentation_result` in response to each `presentation_call`, and `stop` to end the answer early.
- See `04-review-daemon.md` for the HTTP API surface and `09-presentation-tools.md` for the presentation frame protocol.
- The daemon has no web page of its own. The extension's settings page edits its config through `GET`/`POST /v1/config`, helped by `POST /v1/provider/models` (a candidate provider's live model list) and `GET /v1/provider/detected` (which ambient env-var keys are available).

### Review daemon ↔ code daemon: MCP over stdio

- Review daemon spawns code daemon as a child process by default. stdio MCP — no port, no auth.
- Power user mode: review daemon can be configured to connect to an existing code daemon over a Unix socket. Useful when the code daemon is run independently (e.g., for use with Claude Desktop) and the review daemon should reuse it.
- Tool schemas defined by the code daemon; review daemon dynamically discovers and registers them at startup.

### Typed HTTP wire contract

The review daemon's HTTP response bodies are defined as `Serialize`/`Deserialize` structs in `libre-cr-common` (`http_api.rs`) — `HealthResponse`, `CreateSessionResponse`, `SessionSummary`, `PairIssueResponse`, `PairRedeemResponse`, `SearchResponse`, `ExportResponse`, `ModelsResponse`, `DetectedCredentials`, `VerbDescriptor`, and friends. The Rust side is the source of truth; the extension's `frames.ts` mirrors these shapes. Field renames are breaking changes. This replaces the earlier pattern of building responses from ad-hoc `json!` literals, which had let the Rust and TS shapes drift independently.

The shared crate also defines `PROTOCOL_VERSION` (currently `2`). The daemon reports it in `GET /v1/health` (`protocol_version`); the extension carries a matching constant and checks it before each session init: on a mismatch the panel says which side to update and goes no further.

### Review daemon ↔ external MCP client: MCP over stdio or SSE

- stdio for child-process use (`claude` CLI, etc.).
- Optional SSE endpoint on the same HTTP listener for clients that prefer it.

### Code daemon ↔ external MCP client: MCP over stdio

- Same. The code daemon is just another MCP server.

## State Locations

| State | Lives in | Notes |
|---|---|---|
| LLM provider config + API key | Review daemon's config file (encrypted at rest) | Edited in the extension's settings page. A key goes in and never comes back out: `GET /v1/config` only says whether there is one. If no key is saved, the daemon falls back to `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` from its environment |
| The daemon's own bearer token | `~/.config/libre-cr/token` (mode 0600) | Generated on first daemon start. The CLI uses it, and browsers that paired before they got their own |
| A paired browser's bearer token | The extension's `browser.storage.local` | Issued by pairing, one per browser |
| Paired browsers (name, token hash, last active) | Review daemon's SQLite DB | Unpairing removes the row, which makes the token invalid |
| Per-PR conversation history | Review daemon's SQLite DB | One row per turn, keyed by `turn_id`, with a `session_id` foreign key and `UNIQUE (session_id, ordinal)`; `pr_url` lives on `sessions` |
| Investigation verb definitions | Review daemon's source code (Rust) | Phase B: hardcoded. Plugin model deferred. |
| Repo registry (remote URL → local path) | Code daemon's SQLite DB | Populated by repo scans + manual config |
| PR worktrees | Code daemon's managed dir: `~/.local/share/libre-cr-code/worktrees/<sanitized-repo_id>/<sanitized-ref>` — e.g. `…/github.com_owner_repo/refs_pull_123_head` | LRU eviction at configurable threshold |
| User notes (added manually in the panel) | Review daemon's SQLite DB, alongside conversation | Treated as just-another-turn for export purposes |
| Browser extension state | `browser.storage.local` | The daemon URL and bearer token, plus local UI state: theme override, per-PR panel geometry, per-session presentation mute, last daemon error/success, protocol-mismatch notice, dismissed diff-change banners, onboarding flag. Conversation state lives server-side. See `05-browser-extension.md` |

## Failure Modes And How They Surface

- **Code daemon not running.** Review daemon detects this on every tool call, restarts the child process up to N times, then surfaces the tool error to the extension, which renders it inline in the turn. (The wording is not fixed; there is no canned string for this.)
- **Review daemon not running.** Extension cannot reach `localhost:<port>`. Shows a banner: "Review daemon not running. [Start daemon] [Configure]." The "Start daemon" button is best-effort (we cannot launch arbitrary binaries from a content script; user must run the install command or click a tray icon — see `08-distribution.md`).
- **LLM provider rate-limited or down.** Review daemon's agent loop returns an error event to the WebSocket. The panel shows the error in the conversation. Conversation state is preserved.
- **Worktree fetch fails (network, auth).** Code daemon surfaces error to review daemon, which surfaces to extension. The panel offers to retry or fall back to "read-only, current branch state" mode (uses whatever's checked out, even if not the PR ref).
- **No local checkout for the PR's repo.** The review daemon derives the remote URL from the scraped slug (`https://github.com/<owner>/<repo>.git`) and, on a `discover_repo` miss, calls the code daemon's `clone_repo`, which clones into its managed cache (`<data_dir>/repos/…`, bounded by the eviction policy) before `prepare_worktree`. No consent prompt: the user opened the PR to review it. Private repos rely on the user's git credential helper. (Manual testing found the original prompt-to-clone flow was never built on the extension side.)

## Why This Shape

- **Two daemons, not one** — because code intelligence is independently valuable and worth shipping as a standalone product. Bundling everything into one daemon would couple our PR-review iteration speed to the code-daemon's stability story, and vice versa.
- **Review daemon as MCP server** — because the same agent loop is useful to other AI clients (Claude Code, Desktop). We get a cheap second distribution surface without designing a separate "API."
- **Localhost HTTP, not Native Messaging** — because the same daemon serves multiple browsers / non-browser clients (CLI, future IDE plugins). Native Messaging is per-browser and brittle.
- **Bearer token, not anonymous** — because any local process can hit localhost. Anonymous localhost endpoints are a known foot-gun (any visited webpage can probe them via `fetch`).
- **SQLite for state** — durable, queryable, debuggable. Conversation history is genuinely useful as a queryable artifact ("when did I last review this file?").
- **Worktrees, not branch-switching** — never touch the user's active working tree. Worktrees are git's built-in answer for "I want a different ref checked out somewhere else without disturbing what I'm doing."
