// Drive the Q&A panel end-to-end: pair, navigate to a fixture PR page,
// observe verbs streaming in, ask a question, and watch text deltas appear
// in the conversation pane.
//
// We inject auth directly into `chrome.storage.local` via the extension's
// service worker instead of routing through the UI. The pairing UI flow is
// already covered by `pairing.spec.ts`; here we want a stable starting
// point for the panel-side assertions.

import { test, expect } from "@playwright/test";
import { injectAuth } from "../helpers/auth";
import { launchWithExtension } from "../helpers/browser";
import { startDaemon, type DaemonHandle } from "../helpers/daemon";
import { FIXTURE_PR_URL, interceptGithub } from "../helpers/server";

/** Inline mock provider script: one `text_delta` then a `done`. */
const TEXT_DELTA_SCRIPT = [
  "[[mock.provider_script]]",
  "delay_ms = 0",
  "",
  "[mock.provider_script.event]",
  'type = "text_delta"',
  'text = "Reviewed: looks fine."',
  "",
  "[[mock.provider_script]]",
  "delay_ms = 0",
  "",
  "[mock.provider_script.event]",
  'type = "done"',
  "input_tokens = 1",
  "output_tokens = 2",
  'stop_reason = "end_turn"',
  "",
].join("\n");

test.describe("Q&A panel", () => {
  let daemon: DaemonHandle;

  test.beforeEach(async () => {
    daemon = await startDaemon({ scriptBlock: TEXT_DELTA_SCRIPT });
  });

  test.afterEach(async () => {
    await daemon?.kill();
  });

  test("panel reaches ready and lists the actions of /v1/verbs", async () => {
    const browser = await launchWithExtension();
    try {
      await injectAuth(browser, daemon);
      await interceptGithub(browser.context);

      const page = await browser.context.newPage();
      await page.goto(FIXTURE_PR_URL);
      const panel = page.locator("#libre-cr-root");
      // Fresh sessions start closed behind the CR button; open the panel.
      await panel.getByTestId("launcher").click();

      // The daemon's `/v1/verbs`.
      await panel.getByTestId("open-actions").click();
      await expect(panel.getByRole("menuitem")).toHaveCount(5);
    } finally {
      await browser.context.close();
    }
  });

  test("a message and its answer land in the conversation", async () => {
    const browser = await launchWithExtension();
    try {
      await injectAuth(browser, daemon);
      await interceptGithub(browser.context);

      const page = await browser.context.newPage();
      await page.goto(FIXTURE_PR_URL);
      const panel = page.locator("#libre-cr-root");
      // Fresh sessions start closed behind the CR button; open the panel.
      await panel.getByTestId("launcher").click();

      const box = panel.getByLabel("Message");
      await box.fill("Anything to note here?");
      await panel.getByLabel("Send").click();
      await expect(panel.getByTestId("user-message")).toHaveText("Anything to note here?");
      await expect(panel.getByTestId("answer")).toContainText("Reviewed: looks fine.");
      await expect(box).toHaveValue("");
    } finally {
      await browser.context.close();
    }
  });
  test("keystrokes in the panel do not reach GitHub's document-level hotkeys", async () => {
    const browser = await launchWithExtension();
    try {
      await injectAuth(browser, daemon);
      await interceptGithub(browser.context);

      const page = await browser.context.newPage();
      await page.goto(FIXTURE_PR_URL);
      const panel = page.locator("#libre-cr-root");
      // Fresh sessions start closed behind the CR button; open the panel.
      await panel.getByTestId("launcher").click();
      const box = panel.getByLabel("Message");
      await expect(box).toBeVisible();

      // Stand-in for GitHub's hotkey library: a document-level keydown listener.
      await page.evaluate(() => {
        (window as unknown as { __keys: string[] }).__keys = [];
        document.addEventListener("keydown", (e) =>
          (window as unknown as { __keys: string[] }).__keys.push(e.key),
        );
      });
      await box.focus();
      await page.keyboard.type("st");

      const leaked = await page.evaluate(() => (window as unknown as { __keys: string[] }).__keys);
      expect(leaked).toEqual([]);
      await expect(box).toHaveValue("st");
    } finally {
      await browser.context.close();
    }
  });
});
