// Drive a presentation effect round-trip: the daemon's mock provider emits
// a `highlight_lines` tool call, the panel's PresentationManager handles it
// and tags the matching `<tr>` in the fixture diff with
// `data-libre-cr-effect-id`. Clearing them removes the markers.

import { test, expect } from "@playwright/test";
import { injectAuth } from "../helpers/auth";
import { launchWithExtension } from "../helpers/browser";
import { startDaemon, type DaemonHandle } from "../helpers/daemon";
import { DIFF_PAGES, interceptGithub } from "../helpers/server";

/**
 * Provider script that fires a `highlight_lines` tool-use on `src/auth.ts`
 * lines 10-11, then ends the turn. The agent dispatches it as a
 * `presentation_call` server frame.
 */
const HIGHLIGHT_SCRIPT = [
  "[[mock.provider_script]]",
  "delay_ms = 0",
  "",
  "[mock.provider_script.event]",
  'type = "tool_use"',
  'id = "h1"',
  'name = "highlight_lines"',
  'input = { file = "src/auth.ts", start_line = 10, end_line = 11, color = "yellow", label = "watch this" }',
  "",
  "[[mock.provider_script]]",
  "delay_ms = 0",
  "",
  "[mock.provider_script.event]",
  'type = "done"',
  "input_tokens = 1",
  "output_tokens = 1",
  'stop_reason = "tool_use"',
  "",
  "[[mock.provider_script]]",
  "delay_ms = 0",
  "",
  "[mock.provider_script.event]",
  'type = "text_delta"',
  'text = "Highlighted."',
  "",
  "[[mock.provider_script]]",
  "delay_ms = 0",
  "",
  "[mock.provider_script.event]",
  'type = "done"',
  "input_tokens = 1",
  "output_tokens = 1",
  'stop_reason = "end_turn"',
  "",
].join("\n");

test.describe("presentation tools", () => {
  let daemon: DaemonHandle;

  test.beforeEach(async () => {
    daemon = await startDaemon({ scriptBlock: HIGHLIGHT_SCRIPT });
  });

  test.afterEach(async () => {
    await daemon?.kill();
  });

  for (const [layout, url] of Object.entries(DIFF_PAGES)) {
    test(`highlight_lines tags fixture rows; clearing removes them (${layout})`, async ({}, testInfo) => {
      // The clear-all assertion needs DOM stability; bump the test budget.
      testInfo.setTimeout(45_000);
      const browser = await launchWithExtension();
      try {
        await injectAuth(browser, daemon);
        await interceptGithub(browser.context);

        const page = await browser.context.newPage();
        await page.goto(url);
        const panel = page.locator("#libre-cr-root");
        await panel.getByTestId("launcher").click();
        // The mock ignores the message and fires its `highlight_lines` call.
        await panel.getByLabel("Message").fill("highlight 10..11 please");
        await panel.getByLabel("Send").click();

        // Effect lands on the real <tr> in the fixture diff. We look at the
        // PAGE document, not the shadow root — `highlight_lines` decorates
        // the live diff, not the panel UI.
        const file = page.locator(
          '[data-tagsearch-path="src/auth.ts"], [aria-label="Diff for: src/auth.ts"]',
        );
        const taggedRow = file.locator(
          'tr[data-libre-cr-effect-id][data-libre-cr-tag="highlight"]',
        );
        await expect(taggedRow).toHaveCount(2, { timeout: 10_000 });

        // The tagged rows should also pick up the color class.
        expect(await file.locator("tr.libre-cr-hl-yellow").count()).toBe(2);

        // The caption shares the code's line rather than taking one of its own.
        const height = (text: string) =>
          page.locator("tr", { hasText: text }).evaluate((r) => r.getBoundingClientRect().height);
        expect(await height("function login")).toBeLessThan((await height("interface User")) * 1.5);

        // A flash has to show on a highlighted row, whose own background wins
        // over any animated one.
        const shadow = () =>
          taggedRow.first().evaluate((r) => getComputedStyle((r as HTMLTableRowElement).cells[2]!).boxShadow);
        const still = await shadow();
        await taggedRow.first().evaluate((r) => r.setAttribute("data-libre-cr-flash", ""));
        expect(await shadow()).not.toBe(still);
        await taggedRow.first().evaluate((r) => r.removeAttribute("data-libre-cr-flash"));

        await expect(panel.getByTestId("diff-bar")).toContainText("1 highlight");
        await panel.getByTestId("clear-effects").click();
        await expect(taggedRow).toHaveCount(0, { timeout: 5_000 });
      } finally {
        await browser.context.close();
      }
    });
  }

  test("an answer's tour is back after a reload, until the conversation is cleared", async () => {
    const browser = await launchWithExtension();
    try {
      await injectAuth(browser, daemon);
      await interceptGithub(browser.context);
      const page = await browser.context.newPage();
      await page.goto(DIFF_PAGES.changes);
      const panel = page.locator("#libre-cr-root");
      await panel.getByTestId("launcher").click();
      await panel.getByLabel("Message").fill("highlight 10..11 please");
      await panel.getByLabel("Send").click();
      await expect(panel.getByTestId("tour-start")).toBeVisible();
      await expect(panel.getByTestId("show-presentation")).toBeVisible();

      await page.reload();
      await panel.getByTestId("show-presentation").click();
      await expect(panel.getByTestId("start-tour")).toHaveText("Tour (1)");
      await panel.getByTestId("tour-start").click();
      await expect(panel.getByTestId("tour-count")).toHaveText("1 / 1");
      await expect(panel.getByTestId("tour")).toContainText("watch this");

      // Clearing the conversation takes the marks and the tour with it, for good.
      await panel.getByTestId("open-menu").click();
      await panel.getByTestId("open-clear").click();
      await panel.getByTestId("confirm-clear").click();
      await expect(panel.getByTestId("empty-state")).toBeVisible();
      await expect(panel.getByTestId("diff-bar")).toHaveCount(0);
      await expect(panel.getByTestId("tour")).toHaveCount(0);
      await expect(page.locator('[data-libre-cr-tag="highlight"]')).toHaveCount(0);
      await page.reload();
      await panel.getByTestId("launcher").click();
      await expect(panel.getByTestId("empty-state")).toBeVisible();
    } finally {
      await browser.context.close();
    }
  });
});
