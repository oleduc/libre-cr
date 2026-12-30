# Manual Testing Guide

How to exercise Libre CR by hand, from a fast no-setup sanity check to a full
real-provider run. Three tiers, fastest first — do as many as the change you're
testing warrants.

This guide is a walkthrough; it links out to the reference docs rather than
duplicating them:

- [User guide](user-guide/README.md) — [installation](user-guide/installation.md), [configuration](user-guide/configuration.md), [daily workflow](user-guide/using.md), [troubleshooting](user-guide/troubleshooting.md)
- [Developer docs](development/README.md) — [setup](development/setup.md), [testing](development/testing.md) (the authoritative suite/command reference)

Prerequisites for any live tier: `git`, Chrome ≥ 120 (or Firefox ≥ 140), a Rust
toolchain (1.95+), and Node 22 or 24 + pnpm. An LLM API key is **only** needed for Tier 3.

---

## Tier 1 — Automated suites (≈2 min, no setup)

The fastest confidence check. No API key, no browser interaction, no daemon to
start. Run this before and after any change.

```sh
export PATH="$HOME/.cargo/bin:$PATH"

# Rust — all crates, incl. the spawn-real-binary E2E suites in libre-cr-e2e
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Extension — unit + component
cd extension && pnpm install && pnpm typecheck && pnpm test

# Extension E2E — spawns the real daemons, drives them with the extension's
# own client code
pnpm test:e2e

# Browser E2E — loads the built extension into real Chromium
pnpm exec playwright install chromium   # one time
pnpm test:browser

# Only if you have Firefox: the parts that differ, in the one you have
# installed (its own profile)
pnpm test:firefox
```

`cargo test --workspace` includes the `libre-cr-e2e` crate, which builds and
spawns the real `libre-cr-code` / `libre-cr-review` binaries and talks to them
over the wire (MCP stdio, HTTP/WS). Set `LIBRE_CR_E2E_REQUIRED=1` to turn a
missing-binary skip into a hard failure (CI does this). Full taxonomy, single-test
invocation, and the CI matrix: [development/testing.md](development/testing.md).

---

## Tier 2 — Keyless full-stack smoke (mock provider)

This proves the entire pipeline — daemon supervision, pairing, the extension
transport, the chat panel, presentation effects — **without an API key and
without cloning the PR's repo**. The mock provider replays a scripted answer,
and `code_intel = true` hands each session a fake worktree instantly, so you're
testing the plumbing in isolation from the LLM and from git.

### 1. Build

```sh
cargo build --release
cd extension && pnpm build && cd ..
export PATH="$PWD/target/release:$PATH"
```

### 2. Write a mock config

Put this in `~/.config/libre-cr/review.toml`. Note the exact field names — the
script is `[[mock.provider_script]]` and each entry's `event` is an inline table
whose `type` is the serde tag (snake_case):

```toml
[provider]
kind = "mock"
model = "mock"

[mock]
code_intel = true                     # sessions get a fake worktree immediately

[[mock.provider_script]]
event = { type = "text_delta", text = "Reviewed: looks fine." }

[[mock.provider_script]]
event = { type = "done", input_tokens = 1, output_tokens = 2, stop_reason = "end_turn" }
```

You can add a `delay_ms = <n>` to any script entry to simulate streaming latency.

### 3. Start the daemons

`libre-cr start` opens a view of the daemons. Leave it open; `libre-cr`
commands can be typed in it, or run in a second terminal. If no browser was
paired yet, its setup guide covers steps 4 and 5.

```sh
libre-cr start
```

### 4. Load the extension

`chrome://extensions` → enable **Developer mode** → **Load unpacked** →
select `extension/.output/chrome-mv3/`. Note the extension ID Chrome assigns.

### 5. Pair

```sh
libre-cr pair          # prints a one-time code, issued through the running daemon
libre-cr status        # shows the endpoint URL
```

Click the Libre CR toolbar icon → **Set up**, enter the endpoint and the
code, and click **Pair**. (Details and the deep-link alternative: [installation §4](user-guide/installation.md).)

### 6. Exercise it

Open any GitHub PR, click the floating **CR** button, select a line, and ask
anything. You get the canned `Reviewed: looks fine.` This confirms the full
chain: scrape → pair → session → (fake) worktree → agent loop → stream → render.

To cover every feature, work through the [feature checklist](#feature-checklist).
The one-line script above is enough for the plumbing; the effects, tour and
trace items need a script with tool calls, or a real provider.

---

## Tier 3 — Full real run (with a provider)

Same as Tier 2, but with a real LLM backend and a real repo fetch. Skip the mock
`review.toml` — configure the provider through the UI instead.

### Configure a provider

In the extension's settings (toolbar icon → the gear), under **Model**: pick a
provider, enter its key, pick a model from the list and save. Changes
**hot-reload — no restart needed.**

Three ways to give credentials (see [configuration.md](user-guide/configuration.md) for
the full reference):

- **API key** — enter it in the settings (it's stored encrypted; you can't
  hand-edit it into `review.toml`).
- **Environment variable** — set `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` before
  `libre-cr start`; the settings say when the daemon found one, and you can
  leave the key empty.
- **ChatGPT subscription** — pick *ChatGPT* and sign in.

### Run a review

On a real PR — pick a **small public** one first so the worktree fetch is fast.
The daemon does a real `git fetch` of the PR ref into a managed worktree, so:

- **Public repo** → just works.
- **Private repo** → your local `git` needs working credentials (SSH key /
  credential helper) for that org.

Then work through the real workflow: actions against real code, follow-up
questions, presentation highlights landing on the actual diff, notes, and export
→ paste into GitHub's review composer. Full workflow: [using.md](user-guide/using.md).

---

## Feature checklist

Run this for a release, a dependency update, or a change to how the extension
reads GitHub's page. Use a small public PR with at least three changed files,
one of them well below the fold. Don't submit reviews or comments on it.

**GitHub serves several page layouts.** Run "On the diff" and "Conversation" on
both diff pages, and "Review threads" everywhere threads appear:

| Page | Layout | How to get it |
|---|---|---|
| Files changed, `/changes` | `changes` | Signed in |
| Files changed, `/files` | `classic` | Signed out: a private window, with **Allow in Incognito** on for Libre CR in `chrome://extensions` |
| Overview, `/pull/N` | `overview` | Signed in, with the preview on: **Try the Overview page** in the PR's header |
| Conversation tab, `/pull/N` | `classic` | Signed in with the preview off (its **Preview** menu switches back), or signed out |
| Comments panel, `?panel=comments` | `overview` | Signed in: the comments button, on Overview and on Files changed |

The preview switch belongs to the GitHub account, not to the PR: put it back the
way you found it.

### Settings

- [ ] An unpaired PR page says so, and its button opens the settings in their own tab. So do ⋮ → Settings and the popup's gear
- [ ] A wrong code shows an error; a fresh `libre-cr pair` code pairs, and the open PR page carries on without a reload
- [ ] Unpair works, and the panel notices
- [ ] A second browser pairs with its own code, sees the same conversation, and unpairing it leaves the first one paired
- [ ] A browser unpaired in the terminal says "Pair again"
- [ ] With the daemon stopped, the page says so, and "Try again" works once it runs again
- [ ] Each provider shows only the fields it uses
- [ ] A wrong API key is refused before saving; a good one fills the list of models
- [ ] Picking a model with a known size (OpenRouter, ChatGPT) fills in the answer length and the context limits
- [ ] Switching provider announces that the saved key goes; switching back, or Discard, brings everything back
- [ ] ChatGPT: signing in ends in "Signed in" without a reload
- [ ] Save says "Saved"; the next message uses the new provider without a restart
- [ ] After a reload the page has what was saved, and says that there is a key without showing it. It isn't readable in `review.toml` either
- [ ] Instructions ("Answer in French") change the next answer
- [ ] A number out of range is explained and can't be saved
- [ ] The theme changes the page and an open panel at once, and survives a reload
- [ ] With the provider unreachable, the panel shows the error

### On the diff

- [ ] The **CR** button opens the panel; it reaches "ready", and Actions lists five
- [ ] Selector warnings: none on React; on classic, only that review comments can't be read
- [ ] On a PR **from a fork**, `get_pr_diff` lists the PR's files (the base branch was read, not its owner)
- [ ] Clicking a deleted line quotes the deleted code, not the line that replaced it
- [ ] Click selects a line; shift-click extends to a range; ✕ clears it
- [ ] Cmd/Ctrl-click selects the word **under the pointer**. Try one near the end of a long line
- [ ] Selecting a line that has a review thread quotes the code, not the comments: check the `get_selection` call under "Used N tools"
- [ ] An action that doesn't fit the selection is off and says what to select: Find callers needs a symbol, for instance
- [ ] Highlights and annotations land on the right rows
- [ ] On a fresh answer, the tour steps through the effects and scrolls to files below the fold
- [ ] "Show captions" in the ⋮ menu hides the captions and brings them back
- [ ] ✕ on the "N highlights" bar clears them; "Show on diff" under an old answer puts them back, with their tour, **also after a reload**
- [ ] A line the assistant highlights and then scrolls to keeps its colour, with the caption on the same line as the code
- [ ] With "Let answers mark the diff" off, a new answer adds no effects

### Review threads

- [ ] Hovering a thread shows "Ask about this", which selects it with the right file, line and side. Try a range, a deleted line and a thread with replies
- [ ] A comment on a whole file offers nothing, since there is no line to select
- [ ] With the comments panel open on Files changed, both the panel's cards and the threads in the diff work
- [ ] After going from Overview to Files changed without a reload, the assistant still knows about the review comments, and no warning appears

### Conversation

- [ ] Each of the five actions answers
- [ ] Enter sends, Shift-Enter adds a line. The message appears at once, then a shimmering status that names each tool, then the answer, evenly
- [ ] While an answer comes in: scroll up and the view stays put; the round arrow goes back to the end; the next message can be typed but not sent
- [ ] "Used N tools" opens the list of tools, and each tool its input and result. `get_pr_diff` lists the PR's files, **on an open PR and on a merged one**
- [ ] A follow-up that only makes sense with the earlier messages ("and the second one?") is answered, without the assistant reading the same files again
- [ ] Ask about one line, then about another: the assistant doesn't mix them up, and each message keeps its own code
- [ ] Stop an answer half way: what was written stays, marked as stopped, also after a reload. "Go on" continues it
- [ ] With an older daemon, the panel says to update the daemon and creates nothing
- [ ] Close the panel during an answer and open it again: the answer went on
- [ ] With the daemon stopped, the panel says so, and "Try again" works once it runs again
- [ ] Notes: add, edit the text and severity, save an answer as a note, delete
- [ ] Export: opens over the page, closes with Escape and with a click beside it; every content and format option copies what it says
- [ ] Typing in the panel doesn't trigger GitHub's keyboard shortcuts
- [ ] Drag and resize the panel; reload: the position and the conversation come back
- [ ] Dock the panel (title bar): GitHub's page gets narrower and nothing is hidden under the panel, on each page above
- [ ] Docked, scroll halfway down a diff, then drag the panel's left edge: the lines you were reading stay in view
- [ ] Docked, open GitHub's search, its review menu and its comments panel: none is hidden, and the page doesn't get narrower still
- [ ] Docked, the tour is centred on GitHub's page
- [ ] Docked, reload and open another PR: still docked, same width. Closing the panel, or going to the PR list, gives GitHub its full width back
- [ ] Docked, make the window narrower than 1200 px: the panel floats, and docks again when widened
- [ ] Undock: the panel is where it was on this PR
- [ ] "Clear conversation…" in the ⋮ menu asks first, then removes the messages and the highlights and keeps the notes, also after a reload. The next answer knows nothing of the old ones. It is off while an answer comes in
- [ ] "Re-scan page" in the ⋮ menu keeps the conversation
- [ ] Moving between the PR's tabs without a reload keeps the panel working
- [ ] Following a link to another PR without a reload moves the panel to that PR: its title says so, and `get_pr_metadata` has the new PR's title and branches
- [ ] Opening a PR from the repository's PR list, without a refresh, shows the CR button; going back to the list removes it
- [ ] Other GitHub pages (home, a repository, an issue) show nothing of Libre CR

### Looks

- [ ] Each of GitHub's themes (its Appearance settings: light, dark, dimmed, high contrast): the panel follows without a reload. Text, buttons, code and pop-ups are readable
- [ ] "Light" or "Dark" in the settings overrides that; "Match GitHub" follows again
- [ ] The menu, tooltips, "Save as note" and the export window look like the panel and aren't cut off, floating and docked
- [ ] With "Reduce motion" on in the system settings, nothing slides, shimmers or spins
- [ ] By keyboard alone: Tab reaches every button, with a visible ring; the menu and pop-ups close with Escape and give the focus back

### Popup

- [ ] Shows "Connected", and the recent pull requests open. It has the theme of the settings
- [ ] Search finds an **edited** note by its new text, not its old text, and no longer finds a deleted one

### CLI

- [ ] `status`, `doctor`, `logs`, `pair`, `browsers`, `unpair`, `restart` and `stop` do what they say
- [ ] The first `libre-cr start` opens on the setup guide. Its code pairs, and each step ticks itself off
- [ ] In the view: the log moves, Tab changes tabs, commands run, and a browser can be unpaired. It is readable in a light and a dark terminal, and in a small window
- [ ] `libre-cr start` in a second terminal shows the same daemon, and quitting there leaves it running. Quitting the first one stops it, and the terminal is as it was before
- [ ] Closing the terminal window stops the daemon

---

## Observability while testing

```sh
libre-cr status        # endpoint, PIDs, /v1/health probe
libre-cr logs -f       # tail both daemons live (review + code)
libre-cr logs -n 200   # last N lines instead of following
libre-cr doctor        # git present? token perms? binaries on PATH?
```

Logs live in `~/.local/state/libre-cr/log/`:

- `libre-cr-review.log` — agent loop, HTTP requests, provider calls
- `libre-cr-code.log` — MCP traffic, git operations, worktree events
- `supervisor.log` — start/stop/restart events

## Reset

```sh
libre-cr stop
rm ~/.config/libre-cr/{token,endpoint}
libre-cr start
libre-cr pair          # re-pair the extension
```

More recovery procedures (worktree-pending, provider errors, selector breakage,
uninstall) are in [troubleshooting.md](user-guide/troubleshooting.md).

---

## Which tier for which change?

| You changed… | Run at least |
|---|---|
| Rust logic, a tool, a provider parser | Tier 1 |
| Wire format (routes, WS frames, MCP tools) | Tier 1 + Tier 2 (both sides talk) |
| Extension UI, panel, presentation effects | Tier 2 |
| How the extension reads or marks GitHub's page | Tier 2 + the [feature checklist](#feature-checklist) on every page |
| Dependencies | Tier 1 + the [feature checklist](#feature-checklist) |
| Provider integration, agent-loop behavior on real models | Tier 3 |
| Anything you're about to ship | all three |
