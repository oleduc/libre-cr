// Cmd-click must select the identifier under the pointer. Which character
// that is depends on real text layout, so jsdom can't check it.

import { test, expect } from "@playwright/test";
import { launchWithExtension } from "../helpers/browser";
import { startDaemon } from "../helpers/daemon";
import { injectAuth } from "../helpers/auth";
import { FIXTURE_PR_URL, interceptGithub } from "../helpers/server";

test("cmd-click selects the identifier under the pointer", async () => {
  const daemon = await startDaemon({ scriptBlock: "" });
  const browser = await launchWithExtension();
  try {
    await injectAuth(browser, daemon);
    await interceptGithub(browser.context);
    const page = await browser.context.newPage();
    await page.goto(FIXTURE_PR_URL);
    await page.locator("#libre-cr-root .libre-cr-reopen").click();
    const chip = page.locator("#libre-cr-root .libre-cr-selection");
    await expect(chip).toBeVisible();

    const cell = page.locator("td.blob-code", { hasText: "hashPassword" });
    await cell.scrollIntoViewIfNeeded();
    for (const word of ["return", "hashPassword", "password"]) {
      const at = await cell.evaluate((td, w) => {
        const node = td.firstChild as Text;
        const range = document.createRange();
        const start = node.data.lastIndexOf(w);
        range.setStart(node, start);
        range.setEnd(node, start + w.length);
        const r = range.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, word);
      await page.keyboard.down("Meta");
      await page.mouse.click(at.x, at.y);
      await page.keyboard.up("Meta");
      await expect(chip).toContainText(new RegExp(`:\\d+ ${word}\\W*$`));
    }
  } finally {
    await browser.context.close();
    await daemon.kill();
  }
});
