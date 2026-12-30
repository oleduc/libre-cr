# Troubleshooting

First moves for any problem:

```sh
libre-cr status    # is the daemon up? is /v1/health reachable?
libre-cr doctor    # git, binaries on PATH, file perms, endpoint sanity
libre-cr logs -f   # live-tail the review daemon, code daemon, and supervisor logs
```

## Daemon unreachable

| Symptom | Cause | Fix |
|---|---|---|
| Popup says "Not connected"; panel says "The daemon does not answer" | Daemon not running | `libre-cr start` (keep its terminal open, or wrap it in your own service manager) |
| Same, but `libre-cr status` says running | Port changed since pairing. Another program had 8765 when the daemon started, or `review.toml` says `port = 0`, which older versions wrote there | Re-pair (`libre-cr pair`, then *Unpair* and *Pair* in the settings) with the new endpoint from `~/.config/libre-cr/endpoint`. To keep it from changing, remove `port = 0`, or set a port that is free ([Configuration](configuration.md#server)) |
| `status` shows "stale PID" | Daemon crashed or machine rebooted | `libre-cr start` clears the stale PID file and relaunches |
| `start` says the daemon crashed several times within a minute | Review daemon failing at boot (bad config, port conflict) | `libre-cr logs` — look at the last lines of `libre-cr-review.log` |

## Extension and daemon don't match

| Symptom | Cause | Fix |
|---|---|---|
| The panel or the settings say to update the daemon or the extension | They come from different versions and don't speak the same protocol | Update that one: see [Updating](installation.md#updating). Nothing was changed in your session |
| One new feature fails (clearing a conversation says "HTTP 404"), the rest works | The extension is newer than the daemon that runs | Rebuild, then `libre-cr restart` |
| The CR button does nothing after an update | The page still has the old extension | Refresh the page |

## Pairing fails

| Symptom | Cause | Fix |
|---|---|---|
| `libre-cr pair`: "no daemon endpoint … Run `libre-cr start` first" | Daemon isn't running — codes are minted by the live daemon | Start it, then pair |
| "That code is wrong, already used or expired" | Codes last 15 minutes and work once | Run `libre-cr pair` again for a fresh code |
| "Too many wrong codes" (HTTP 429) | Too many failed redeem attempts from your machine | Wait ~60 seconds, mint a fresh code, retry |
| "The daemon no longer accepts this pairing" | This browser was unpaired in the terminal, or the daemon's data was removed | Pair again |
| Paired before, but the extension says it isn't | It was loaded again from another folder, so the browser gave it a new ID and empty storage | Pair again |

## Worktree pending forever

The panel sits on "Preparing the repo…" or shows an error with a **Try again** button. The code daemon prepares worktrees by running `git fetch` in **your local clone**, using your normal git credentials.

| Symptom | Cause | Fix |
|---|---|---|
| Pending forever / `unknown_ref` error | Private repo: git can't authenticate non-interactively | In the repo, run `git fetch origin pull/<N>/head` yourself. If it prompts or fails, fix your credential helper / SSH agent — the daemon can't answer prompts |
| "Repo not found" style errors | Your checkout isn't under a discovery root | Add the parent directory of your clones to `discovery.default_roots` in `code.toml`, then `libre-cr restart` |
| Very slow first preparation | Cold fetch of a large repo is network-bound | Expected once per repo; subsequent PRs reuse the clone |
| Worktrees disappear over time | LRU eviction past the 5 GiB budget | Raise `worktrees.max_total_bytes` in `code.toml` if you want more retained |

## Provider errors

Errors appear in the conversation, in place of the answer. Fix the cause and send the message again.

| Error | Cause | Fix |
|---|---|---|
| 401 / authentication (ChatGPT) | The sign-in expired or was revoked | *Sign in again*, in the settings under *Model* |
| 401 / authentication | Wrong or missing API key | Re-enter the key in the settings; **Check** tells whether the provider takes it. Keys are stored encrypted; you can't fix them by editing `review.toml` by hand |
| 404 / model not found | Model name typo, or the configured `endpoint` doesn't serve that model | Check `provider.model` and `provider.endpoint` |
| 429 / rate limited | Provider-side quota | Wait, or switch model/provider |
| Timeouts / connection refused | Endpoint unreachable — wrong Ollama URL, VPN/proxy in the way | `curl` the endpoint yourself; Libre CR does no proxy auto-configuration |

## "I'm still getting mock answers"

The provider is still `kind = "mock"` (the out-of-the-box default), so every question replays the same scripted text — or completes instantly with nothing.

Fix: in the settings, under *Model*, pick another provider than *Demo*, enter the key, pick a model and save. No restart needed. Verify with `curl -H "Authorization: Bearer $(cat ~/.config/libre-cr/token)" $(cat ~/.config/libre-cr/endpoint)/v1/config` — `provider.kind` should no longer be `mock`.

## Selector warnings banner

A soft warning listing GitHub page elements the scraper couldn't fully recognize (GitHub changed its markup). Answers keep working off the repo; selection/highlight precision may degrade. Update Libre CR; if it persists on the latest build, please file an issue with the listed selectors.

## Reading logs

```sh
libre-cr logs            # last 200 lines of all three logs
libre-cr logs -n 500     # more history
libre-cr logs -f         # follow
```

| File (in `~/.local/state/libre-cr/log/`) | What's in it |
|---|---|
| `libre-cr-review.log` | Agent loop, HTTP/WS, provider calls — start here for answer failures |
| `libre-cr-code.log` | Code daemon stderr: git fetches, worktree ops — start here for "preparing repo" issues |
| `supervisor.log` | Start/stop events, restart counts |

## `libre-cr doctor` interpretation

| Mark | Meaning |
|---|---|
| `✓` | Pass |
| `!` | Warning — works degraded or will bite later (e.g. binary not on PATH yet, token file perms wider than 0600) |
| `✗` | Failure — fix before continuing (e.g. git missing); doctor exits non-zero |
| `·` | Skipped — not applicable yet (files not created before first `start`) or not measured in this build (disk space) |

## Revoking access

Each browser has its own token. `libre-cr browsers` lists them and `libre-cr unpair <No.>` makes one invalid, at once. The exception is the entry *Browsers paired earlier*: those browsers all use the daemon's own token, so unpairing it replaces that token and shuts out every one of them.

The daemon's own token, in `~/.config/libre-cr/token`, is what the `libre-cr` commands use. To replace that one:

```sh
libre-cr stop
rm ~/.config/libre-cr/token
libre-cr start        # a fresh token is generated
```

Paired browsers keep working, except those listed as *Browsers paired earlier*, which use the daemon's token.

## Full reset

Wipe all state (conversations, notes, repos, worktrees, config) and start over:

```sh
libre-cr uninstall    # double confirmation; stops the daemon, removes config + data + state dirs
```

Or surgically: `libre-cr stop`, then delete any of `~/.config/libre-cr/`, `~/.local/share/libre-cr*/`, `~/.local/state/libre-cr/`.

## Uninstall

1. `libre-cr uninstall` (add `--force` to skip prompts) — stops the daemon and removes config, data, and logs.
2. Remove the binaries yourself — the command does **not** delete them (delete your clone's `target/release/` copies or wherever you put them on PATH).
3. Remove the extension from `chrome://extensions` / `about:debugging` as usual.
