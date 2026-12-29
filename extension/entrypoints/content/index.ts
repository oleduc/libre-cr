// Content script — loads on every GitHub page, and shows the panel on PR pages.
// Implements the lifecycle from `specs/05-browser-extension.md`
// § Content Script Lifecycle.

import { requestBuildCheck } from "../../utils/dev-reload";
import { isPullRequestPage } from "../../utils/github/detect";
import { loadPanel } from "../../utils/panel-loader";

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
    /** The panel on the page, or on its way there. */
    let panel: { remove?: () => void } | null = null;

    const tearDown = () => {
      panel?.remove?.();
      panel = null;
    };

    const init = async () => {
      const prUrl = currentPr();
      if (!prUrl || panel) return;
      const mine: { remove?: () => void } = {};
      panel = mine;
      try {
        const mountPanel = await loadPanel();
        // The tab may have moved on while the code loaded.
        if (panel === mine) mine.remove = mountPanel({ prUrl, movedHere: moved });
      } catch (e) {
        // Typically an extension updated under this tab. A reload fixes it.
        console.warn("[libre-cr] could not load the panel; reload the page.", e);
        if (panel === mine) panel = null;
      }
    };

    void init();

    // GitHub uses Turbo; listen for nav events.
    const onTurbo = () => {
      tearDown();
      void init();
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
