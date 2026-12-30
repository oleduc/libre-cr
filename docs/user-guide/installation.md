# Installation

Libre CR has two halves you install: the **binaries** (a wrapper CLI plus two daemons) and the **browser extension**. Today both are built from source. Homebrew, Scoop, and an install script are planned but not yet available, and the extension is not yet published to the Chrome Web Store or Firefox Add-ons.

## Prerequisites

| Requirement | Why | Check |
|---|---|---|
| `git` ≥ 2.0 on PATH | The code daemon shells out to git for `fetch` and `worktree add` | `git --version` |
| Rust toolchain (1.95+) | Build the binaries from source | `cargo --version` |
| Node 22 or 24 + pnpm | Build the browser extension | `pnpm --version` |
| Chrome ≥ 120 **or** Firefox ≥ 140 | Runs the extension | — |
| An LLM: an API key (Anthropic, OpenAI, or any OpenAI-compatible endpoint), a ChatGPT Plus or Pro subscription, or a local Ollama | The review daemon makes the LLM calls | — |

None of these yet? You can still install and smoke-test everything with the built-in [mock provider](configuration.md#mock-provider-mode) — it's the default out of the box.

## 1. Build the binaries

```sh
git clone https://github.com/oleduc/libre-cr
cd libre-cr
cargo build --release
```

This produces three binaries in `target/release/`:

| Binary | Role |
|---|---|
| `libre-cr` | Wrapper CLI: starts/stops/supervises the daemons, pairing, logs, diagnostics |
| `libre-cr-review` | Review daemon: agent loop, conversation storage, LLM provider client |
| `libre-cr-code` | Code daemon: repo-aware code intelligence (MCP server), spawned by the review daemon |

### Put them on PATH

All three must be findable on `PATH` — the review daemon spawns `libre-cr-code` by name. Either:

```sh
# Option A: extend PATH (add to your shell profile to persist)
export PATH="$HOME/path/to/libre-cr/target/release:$PATH"

# Option B: copy them somewhere already on PATH
cp target/release/{libre-cr,libre-cr-review,libre-cr-code} ~/.local/bin/
```

### Planned install paths (not yet available)

- `brew install libre-cr` (macOS)
- `curl -fsSL https://libre-cr.dev/install.sh | sh` (Linux)
- `scoop install libre-cr` (Windows)
- Prebuilt signed binaries on GitHub Releases

## 2. Start the daemons

```sh
libre-cr start
```

Notes on what you'll see:

- The supervisor runs **in the foreground** — keep that terminal open (or use your own service manager; OS-level autostart via `--autostart` is a stub for now and just prints guidance).
- Within a few seconds it prints the daemon's endpoint (`http://127.0.0.1:8765`, unless another program has that port) and the path to the bearer token file.
- Config lands in `~/.config/libre-cr/`, logs in `~/.local/state/libre-cr/log/`.

`libre-cr stop`, `libre-cr restart`, and `libre-cr status` work from any other terminal.

## 3. Build and load the extension

```sh
cd extension
pnpm install
pnpm build              # Chrome → .output/chrome-mv3/
pnpm build:firefox      # Firefox → .output/firefox-mv2/
```

**Chrome:** open `chrome://extensions`, enable *Developer mode* (top-right toggle), click *Load unpacked*, select `extension/.output/chrome-mv3/`.

**Firefox:** open `about:debugging#/runtime/this-firefox`, click *Load Temporary Add-on…*, select the `manifest.json` inside `extension/.output/firefox-mv2/`. Firefox removes a temporary add-on, and its pairing, when it closes, so load and pair it again after a restart. Regular Firefox keeps only signed add-ons, and this one isn't published yet.

Until the extension ships on the Web Store / AMO, this unpacked load is the supported path.

## 4. Pair the extension with the daemon

With the daemon running:

```sh
libre-cr pair
```

This asks the **running** daemon to mint a one-time pairing code, and prints it with the daemon's address:

```
Endpoint:     http://127.0.0.1:8765
Pairing code: 483-291
```

Then, in the browser:

1. Open the extension's settings: toolbar icon → *Set up*.
2. Enter the **endpoint** and the **pairing code**. The endpoint is pre-filled with the usual one; change it if `libre-cr pair` printed another.
3. Click *Pair*. The rest of the settings shows up, starting with the [model](configuration.md#picking-a-model). A PR page that was already open carries on by itself.

The code is single-use, expires after 15 minutes, and is only valid while the daemon is running. On success the daemon hands the extension its bearer token, which every later request carries.

**More than one browser** (or browser profile): run `libre-cr pair` again and pair each one with its own code. They share the daemon, so its settings and your conversations are the same in all of them. A message sent from one browser shows in another once you reload the page there. *Unpair* only affects the browser you click it in.

The settings page also understands a pairing deep-link (`options.html#pair?endpoint=…&code=…&auto=1`) that pre-fills or auto-completes the form; manual paste always works.

## 5. Verify

```sh
libre-cr doctor
```

A healthy install looks like:

```
  ✓ git on PATH            found git version 2.44.0
  ✓ libre-cr-review binary found at /Users/you/.local/bin/libre-cr-review
  ✓ libre-cr-code binary   found at /Users/you/.local/bin/libre-cr-code
  ✓ token file perms       ~/.config/libre-cr/token is 0600
  ✓ endpoint file perms    ~/.config/libre-cr/endpoint is 0600
  ✓ daemon endpoint        http://127.0.0.1:8765 (ping via `libre-cr status`)
  · disk space (worktrees) not measured in this build
```

`libre-cr status` additionally pings the daemon's `/v1/health`. Then open any GitHub PR — the floating **CR** button should appear, and the panel behind it should reach the message box.

## Updating

`libre-cr update` is **not implemented yet** (it prints a notice). To update: `git pull`, rebuild (`cargo build --release`, `pnpm build`), `libre-cr restart`, reload the unpacked extension from `chrome://extensions`, and refresh the GitHub pages you have open. Update both together: a new extension with an old daemon, or the other way round, may stop and tell you which one to update.

## Next steps

- Point the daemon at a real LLM provider: [Configuration](configuration.md)
- Learn the review workflow: [Using Libre CR](using.md)
