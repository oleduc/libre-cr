// Content script — loads on every GitHub page, and shows itself on PR pages.
// Implements the lifecycle from `specs/05-browser-extension.md`
// § Content Script Lifecycle.

import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";

import { ContentApp } from "../../components/ContentApp";
import { requestBuildCheck } from "../../utils/dev-reload";
import { isPullRequestPage } from "../../utils/github/detect";
import { installEffectStyles } from "../../utils/presentation/page-styles";

export default defineContentScript({
  // Not only PR pages: GitHub opens a PR from its lists without reloading, and
  // Chrome injects content scripts only when a page loads.
  matches: ["*://github.com/*"],
  runAt: "document_idle",
  main(ctx) {
    requestBuildCheck();
    const currentPr = () => {
      const pr = isPullRequestPage();
      return pr && `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;
    };
    /** The PR this tab shows, and whether it got here without a reload. */
    let shown = currentPr();
    let moved = false;
    let root: Root | null = null;
    let host: HTMLElement | null = null;

    const tearDown = () => {
      try {
        root?.unmount();
      } catch {
        // ignore
      }
      root = null;
      if (host?.parentNode) host.parentNode.removeChild(host);
      host = null;
    };

    const init = () => {
      const prUrl = currentPr();
      if (!prUrl) {
        tearDown();
        return;
      }
      if (root) return; // already mounted
      host = document.createElement("div");
      host.id = "libre-cr-root";
      // Avoid being affected by GitHub's CSS.
      host.style.all = "initial";
      // Highlights/annotations land on GitHub's rows, outside the shadow root.
      installEffectStyles(document);
      const shadow = host.attachShadow({ mode: "open" });
      // Keystrokes inside the panel bubble to `document` retargeted to this
      // host <div>, so GitHub's hotkey handler sees a non-editable target and
      // fires shortcuts ("t" → search, "s", "/", …). Stop them at the boundary;
      // React's own listeners live on `mount` inside the shadow and still fire.
      for (const type of ["keydown", "keypress", "keyup"]) {
        host.addEventListener(type, (e) => e.stopPropagation());
      }
      const styleEl = document.createElement("style");
      // Inject the styles. Lazy-loaded via dynamic import would split chunks;
      // a static import keeps the bundle simple.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      shadow.appendChild(styleEl);
      const mount = document.createElement("div");
      shadow.appendChild(mount);
      document.documentElement.appendChild(host);
      root = createRoot(mount);
      root.render(createElement(ContentApp, { prUrl, styleEl, movedHere: moved }));
    };

    init();

    // GitHub uses Turbo; listen for nav events.
    const onTurbo = () => {
      tearDown();
      init();
    };
    document.addEventListener("turbo:render", onTurbo);
    document.addEventListener("turbo:load", onTurbo);
    // Moving to another PR may fire neither, and a panel left on the old one
    // would answer about the wrong PR.
    const onMove = () => {
      if (currentPr() === shown) return;
      shown = currentPr();
      moved = true;
      onTurbo();
    };
    // Not WXT's `wxt:locationchange`: it comes before the address changes.
    if ("navigation" in window) {
      window.navigation.addEventListener("currententrychange", onMove, { signal: ctx.signal });
    } else {
      ctx.setInterval(onMove, 1000);
    }
    window.addEventListener("pagehide", tearDown);
  },
});
