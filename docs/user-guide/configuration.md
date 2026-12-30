# Configuration

Two TOML files in `~/.config/libre-cr/` configure the system: `review.toml` (review daemon: provider, limits, server) and `code.toml` (code daemon: storage, worktree eviction, repo discovery). Both files are optional — every field has a default — and partial files are fine: set only what you want to change.

## Where everything lives

| Path | Contents |
|---|---|
| `~/.config/libre-cr/review.toml` | Review daemon config (this page) |
| `~/.config/libre-cr/code.toml` | Code daemon config (this page) |
| `~/.config/libre-cr/token` | Daemon bearer token (mode 0600, generated) |
| `~/.config/libre-cr/endpoint` | The daemon's current `http://127.0.0.1:<port>` URL |
| `~/.config/libre-cr/install_key` | Local key used to encrypt your API key at rest |
| `~/.config/libre-cr/chatgpt-auth.json` | Your ChatGPT sign-in, if you use one (mode 0600) |
| `~/.local/share/libre-cr-review/state.db` | SQLite: sessions, messages, notes, tool traces |
| `~/.local/share/libre-cr-code/state.db` | SQLite: known repos, worktrees |
| `~/.local/share/libre-cr-code/repos/` | Auto-cloned repos |
| `~/.local/share/libre-cr-code/worktrees/` | Per-PR worktrees (LRU-evicted) |
| `~/.local/state/libre-cr/log/` | `libre-cr-review.log`, `libre-cr-code.log`, `supervisor.log` |
| `~/.local/state/libre-cr/run/review.pid` | Supervisor PID file |

XDG overrides (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`) are honored; Windows uses the platform equivalents.

## The settings page

Everything you normally change is on one page of the extension: click the toolbar icon → the gear, or **⋮ → Settings** in the panel.

| Section | What it sets | Kept by |
|---|---|---|
| Connection | Which daemon this browser is paired with | The browser |
| Model | Provider, API key, endpoint, model, longest answer, temperature | The daemon |
| Instructions | What to tell the assistant with every question | The daemon |
| Context limits | How much code and conversation the model gets at once | The daemon |
| Appearance | The panel's theme | The browser |

What the daemon keeps is saved together, with **Save**. It goes to `review.toml` and applies to the next message, **without a restart**. It is the same in every browser you pair.

### Picking a model

Once there is a key, the page asks the provider for its models. That is also the check that the key and the endpoint work; **Check** does it again. Nothing is saved by it. Type in the field to search the list, or enter a name that isn't on it.

If the provider says how much a model can take in (OpenRouter and ChatGPT do), picking it also sets the answer length and the context limits to suit. You can still change them before saving.

### Your API key

The daemon stores it encrypted and never shows it again; the page only says that there is one. It belongs to the provider and the endpoint you saved it for: change either, and saving removes the key unless you enter another.

You don't have to enter a key if the daemon has one in its environment. Before starting the daemon, export the standard variable for your provider:

- `anthropic` → `ANTHROPIC_API_KEY`
- `openai_compat` → `OPENAI_API_KEY`

```sh
export ANTHROPIC_API_KEY=sk-ant-…
libre-cr start
```

The page says when it found one. A **saved key always wins** over it.

> Only these two environment variables are inspected. The daemon intentionally does **not** read Claude Code / Claude CLI OAuth credentials, system keychains, or anything under `~/.claude/`.

## `review.toml` reference

### `[provider]`

| Field | Default | Meaning |
|---|---|---|
| `kind` | `"mock"` | `"mock"`, `"anthropic"`, `"openai_compat"` or `"chatgpt"` |
| `model` | `"mock-model"` | Model name sent to the provider, spelled as in its list |
| `max_tokens` | `8192` | Per-response output token cap |
| `temperature` | `0.2` | Sampling temperature |
| `endpoint` | `""` | Override the provider URL (blank = provider default). Either the base URL ending in `/v1` (e.g. `https://openrouter.ai/api/v1`, `http://127.0.0.1:11434/v1`) or the full request URL (`…/v1/chat/completions`, `…/v1/messages`). Required for OpenRouter, Ollama and other non-default endpoints |
| `api_key_enc` | `""` | Your API key, **encrypted at rest** with the install key. Do not hand-edit — set the key in the settings page (or `POST /v1/config` with a plaintext `provider.api_key`, which the daemon encrypts before writing). When left blank, the daemon falls back to the `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` environment variable for the provider kind (see [Your API key](#your-api-key)) |

#### Anthropic

In the settings page: *Anthropic*, your `sk-ant-…` key, and a model from the list. Leave the endpoint empty.

#### OpenAI

*OpenAI-compatible*, your OpenAI key, and a model from the list. Leave the endpoint empty. (There is no separate `"openai"` kind — OpenAI is served by the compatible client.)

#### Ollama / other OpenAI-compatible servers

*OpenAI-compatible*, endpoint `http://127.0.0.1:11434/v1` (Ollama's OpenAI-compatible API), and a model from the list. Leave the key empty if your server doesn't want one.

#### ChatGPT

*ChatGPT*, then **Sign in with ChatGPT**: a tab opens at OpenAI, and the settings page notices when you are done. Then pick a model from the list. It spends your own Plus or Pro subscription instead of API credit, and is meant for personal use. There is no key, temperature or answer length to set. Port 1455 must be free while you sign in.

### `[server]`

| Field | Default | Meaning |
|---|---|---|
| `bind` | `"127.0.0.1"` | Bind address. Loopback only by default; change it and you own the network ACLs |
| `port` | `8765` | If another program has 8765, the daemon takes a free port instead and says so in its log. Any other port you set must be free. `0` picks a free port on every start, and each browser must then be paired again. The endpoint file has the current one |
| `endpoint_file` | `"~/.config/libre-cr/endpoint"` | Where the daemon writes its URL |
| `token_file` | `"~/.config/libre-cr/token"` | Where the bearer token lives |
| `install_key_file` | `"~/.config/libre-cr/install_key"` | Key used to encrypt `api_key_enc` |
| `extension_origin` | `""` | The extension that paired last. Written by the daemon, for diagnostics only; access depends on the token |

### `[storage]`

| Field | Default | Meaning |
|---|---|---|
| `data_dir` | `"~/.local/share/libre-cr-review"` | Review daemon data directory |
| `db` | `"~/.local/share/libre-cr-review/state.db"` | SQLite database path |

### `[code_daemon]`

| Field | Default | Meaning |
|---|---|---|
| `mode` | `"spawn"` | `"spawn"` = review daemon launches `libre-cr-code` itself (normal). External-socket mode is for advanced setups |
| `binary` | `"libre-cr-code"` | Binary name/path to spawn — must resolve on PATH |
| `external_socket` | `""` | Socket path when not spawning |
| `restart_on_failure` | `true` | Restart the code daemon if it dies |
| `max_restarts_per_hour` | `5` | Restart budget before giving up |

### `[mcp_server]`

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Expose the daemon's MCP surface. *Not used yet:* that surface isn't built |
| `stdio` | `true` | MCP over stdio |
| `sse` | `true` | MCP over SSE |

### `[global_instructions]`

| Field | Default | Meaning |
|---|---|---|
| `text` | `""` | *Instructions* in the settings page: free text appended to the assistant's system prompt for **every** question — team conventions, style rules, "we use tabs", etc. |

Example:

```toml
[global_instructions]
text = """
We target Go 1.22. Anything using deprecated ioutil is a finding.
Our test files end in _test.go only; ignore the legacy spec/ tree.
"""
```

### `[limits]`

| Field | Default | Meaning |
|---|---|---|
| `max_tool_turns` | `25` | Max tool-call rounds the agent may take per question |
| `max_tool_result_chars` | `20000` | How much of one tool result (a file, a diff, a search) the model gets. Over it, the result is cut and the model is told to narrow its request |
| `max_turn_tool_chars` | `120000` | The same, for all tool results of one answer together |
| `max_history_chars` | `200000` | How much of the earlier conversation goes along with a new message. Over it, the oldest tool results are shortened first |
| `session_idle_evict_days` | `90` | Sessions idle longer than this are cleaned up |

## Mock provider mode

The default config (`kind = "mock"`) needs no network and no API key — useful for verifying the whole pipeline (extension → daemon → panel) before spending tokens. The mock provider replays a script you define in `review.toml`; each burst of events up to a `done` answers one question:

```toml
[provider]
kind = "mock"

[[mock.provider_script]]
delay_ms = 200
event = { type = "text_delta", text = "This is a scripted mock answer. " }

[[mock.provider_script]]
event = { type = "text_delta", text = "Your pipeline works end-to-end." }

[[mock.provider_script]]
event = { type = "done" }
```

Event types: `text_delta { text }`, `tool_use { id, name, input }`, `done`, `error { message }`. With an empty script, questions complete immediately with no text. `mock.code_intel = true` additionally fakes worktree readiness (used by tests). Remember to switch `kind` to a real provider afterwards — "I'm still getting mock answers" is the most common gotcha (see [Troubleshooting](troubleshooting.md)).

## `code.toml` reference

### `[storage]`

| Field | Default | Meaning |
|---|---|---|
| `data_dir` | `"~/.local/share/libre-cr-code"` | Repos + worktrees live under here |
| `state_db` | `"~/.local/share/libre-cr-code/state.db"` | SQLite database path |

### `[worktrees]`

| Field | Default | Meaning |
|---|---|---|
| `max_total_bytes` | `5368709120` (5 GiB) | Total worktree disk budget; least-recently-used worktrees are evicted past it |
| `eviction_check_interval_secs` | `3600` | How often the eviction sweep runs |

### `[discovery]`

| Field | Default | Meaning |
|---|---|---|
| `default_roots` | `["~/code", "~/Dev", "~/src"]` | Directories scanned to find your local checkouts. Add the parent dirs of your repos here if discovery misses them |

### `[grep]`

| Field | Default | Meaning |
|---|---|---|
| `default_max_matches` | `200` | Cap on grep results per tool call |

### `[ast_grep]`

| Field | Default | Meaning |
|---|---|---|
| `ast_cache_size` | `256` | Parsed-AST LRU cache entries |

### `[logging]`

| Field | Default | Meaning |
|---|---|---|
| `file` | `false` | Code-daemon file logging toggle (its stderr is already captured into `libre-cr-code.log` by the review daemon) |

## Applying changes

- **Saved in the settings page** (or with `POST /v1/config`): applied live, no restart.
- **Edited by hand** in `review.toml` or `code.toml`: run `libre-cr restart`.
