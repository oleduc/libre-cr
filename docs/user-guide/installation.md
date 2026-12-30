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

This starts the daemons and opens a full-screen view of them. Keep that terminal open: quitting the view stops them. Until a first browser is paired, it opens on a **setup guide** that covers steps 3 and 4 below and ticks them off as you go.

At the top is the daemon's state, address and uptime. Below are three tabs; **Tab** goes to the next one:

| Tab | What it shows |
|---|---|
| Log | The logs of both daemons and the supervisor, as they are written, and the output of the commands you type. PgUp and PgDn scroll |
| Browsers | The paired browsers, and when each was last active. Select one with ↑ and ↓; Delete unpairs it |
| Setup | The setup guide |

At the bottom is a command line. It takes the `libre-cr` commands (`pair`, `doctor`, `status`…), without the `libre-cr`. Tab completes, ↑ and ↓ go through what you typed before, and `help` lists everything. `stop` stops the daemons and leaves the view open; `quit` or Ctrl+C also closes it.

If the daemons are already running, `libre-cr start` opens the view on those, and quitting leaves them running. `libre-cr stop`, `restart` and `status` work from any other terminal too.

Without a terminal, such as under a service manager, in a pipe or in the background (`libre-cr start &`), there is no view: it prints the daemon's endpoint and keeps running. (OS-level autostart via `--autostart` is a stub for now and just prints guidance.)

The endpoint is `http://127.0.0.1:8765`, unless another program has that port. Config lands in `~/.config/libre-cr/`, logs in `~/.local/state/libre-cr/log/`.

## 3. Build and load the extension

```sh
cd extension
pnpm install
pnpm build              # Chrome → .output/chrome-mv3/
pnpm build:firefox      # Firefox → .output/firefox-mv2/
```

**Chrome:** open `chrome://extensions`, enable *Developer mode* (top-right toggle), click *Load unpacked*, select `extension/.output/chrome-mv3/`.

**Firefox:** open `about:debugging#/runtime/this-firefox`, click *Load Temporary Add-on…*, select the `manifest.json` inside `extension/.output/firefox-mv2/`. Firefox removes a temporary add-on, and its pairing, when it closes, so load and pair it again after a restart. The daemon may still list the old pairing; `libre-cr unpair <No.>` removes it. Regular Firefox keeps only signed add-ons, and this one isn't published yet.

Until the extension ships on the Web Store / AMO, this unpacked load is the supported path.

## 4. Pair the extension with the daemon

The setup guide shows a code by itself. Any other time, with the daemon running, type `pair` in the view or run this in another terminal:

```sh
libre-cr pair
```

This asks the **running** daemon to mint a one-time pairing code, and prints it with the daemon's address:

```
Endpoint:     http://127.0.0.1:8765
Pairing code: 70a4cb8e8186
```

Then, in the browser:

1. Open the extension's settings: toolbar icon → *Set up*.
2. Enter the **endpoint** and the **pairing code**. The endpoint is pre-filled with the usual one; change it if `libre-cr pair` printed another.
3. Click *Pair*. The rest of the settings shows up, starting with the [model](configuration.md#picking-a-model). A PR page that was already open carries on by itself.

The code is single-use, expires after 15 minutes, and is only valid while the daemon is running. On success the daemon hands the browser a token of its own, which every later request carries.

**More than one browser** (or browser profile): run `libre-cr pair` again and pair each one with its own code. They share the daemon, so its settings and your conversations are the same in all of them. A message sent from one browser shows in another once you reload the page there. *Unpair* only affects the browser you click it in.

**Which browsers are paired** is in the Browsers tab, or:

```sh
libre-cr browsers      # name, when it was paired, when it was last active
libre-cr unpair 3      # shuts out number 3 of that list
```

Browsers that were paired with a version that didn't have this list still work. They show as one entry, *Browsers paired earlier*, because they all have the same token. The entry appears once you use one of them, for example by reloading a pull request. Unpairing it shuts them all out. Pair them again to see them one by one.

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
