# Libre CR — Browser Extension

The extension (Manifest V3 in Chrome, V2 in Firefox) that augments GitHub PR pages with selection UI,
a chat panel, and presentation effects, plus a settings page and a toolbar
popup. The extension is intentionally thin: the daemon is the source of truth
for all conversation and code data.

What it should do is in [`../specs/05-browser-extension.md`](../specs/05-browser-extension.md).
Working in your own Chrome, with real pages: [`../docs/development/setup.md`](../docs/development/setup.md#extension-dev-loop).

## Develop

```sh
pnpm install
pnpm dev
```

`pnpm dev` runs WXT in watch mode and launches a Chrome profile with the
extension loaded. `pnpm dev:firefox` does the same for Firefox.

## Build

```sh
pnpm build           # Chrome
pnpm build:firefox   # Firefox
pnpm zip             # zipped artifact for the Web Store
```

## Test

```sh
pnpm typecheck
pnpm test            # unit and component tests
pnpm test:e2e        # the extension's client against a real daemon
pnpm test:browser    # the built extension in Chromium
pnpm test:firefox    # the parts that differ, in the installed Firefox
```

What goes where: [`../docs/development/testing.md`](../docs/development/testing.md).

## Layout

- `entrypoints/background.ts` — service worker; relays the panel's calls to the daemon.
- `entrypoints/content/` — content script; loads on all of github.com, shows itself on PR pages.
- `entrypoints/panel.ts` — the panel's code, which the content script loads on PR pages only.
- `components/` — the panel, on shadcn/ui (`components/ui/`) and Tailwind (`theme.css`, `panel.css`).
- `components/pages/` — the settings page and the popup, with the same look.
- `entrypoints/popup/` — toolbar popup.
- `entrypoints/options/` — the settings page.
- `utils/daemon/` — the daemon's HTTP and WebSocket client, wire types, pairing and `chrome.storage`.
- `utils/github/` — reads the PR from GitHub's page, with one module per page layout in `ui/`.
- `utils/presentation/` — highlights, annotations and scrolling on GitHub's diff, and the tour's steps.
