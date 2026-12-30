// Cmd-click must select the identifier under the pointer. Which character
// that is depends on real text layout, so jsdom can't check it.

import { test, expect } from "@playwright/test";
import { launchWithExtension, type LaunchedBrowser } from "../helpers/browser";
import { startDaemon } from "../helpers/daemon";
import { injectAuth } from "../helpers/auth";
import { DIFF_PAGES, interceptGithub } from "../helpers/server";

for (const [layout, url] of Object.entries(DIFF_PAGES))
  test(`cmd-click selects the identifier under the pointer (${layout})`, async () => {
    const daemon = await startDaemon({ scriptBlock: "" });
    let browser: LaunchedBrowser | undefined;
    try {
      browser = await launchWithExtension();
      await injectAuth(browser, daemon);
      await interceptGithub(browser.context);
      const page = await browser.context.newPage();
      await page.goto(url);
      await page.locator("#libre-cr-root").getByTestId("launcher").click();
      const chip = page.locator("#libre-cr-root").getByTestId("selection");
      await expect(page.locator("#libre-cr-root").getByTestId("open-actions")).toBeVisible();

      const cmdClick = async (x: number, y: number) => {
        await page.keyboard.down("Meta");
        await page.mouse.click(x, y);
        await page.keyboard.up("Meta");
      };
      // Both edges of a word, not only its middle: an offset by one is invisible
      // there. The words sit in separate elements, as GitHub's highlighting has it.
      for (const [line, words] of [
        ["return hashPassword", ["return", "hashPassword", "user", "password"]],
        // This line ends in an identifier.
        ["findUser = lookup", ["export", "findUser", "lookup"]],
      ] as const) {
        const cell = page.locator("td.blob-code, td[data-diff-cell=text]", { hasText: line });
        await cell.scrollIntoViewIfNeeded();
        for (const word of words) {
          const box = await cell.evaluate((td, w) => {
            const texts = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
            while (texts.nextNode()?.textContent !== w);
            const range = document.createRange();
            range.selectNodeContents(texts.currentNode);
            const r = range.getBoundingClientRect();
            return { left: r.left, right: r.right, y: r.y + r.height / 2 };
          }, word);
          for (const x of [box.left + 1.5, (box.left + box.right) / 2, box.right - 1.5]) {
            await cmdClick(x, box.y);
            await expect(chip).toContainText(new RegExp(`:\\d+ ${word}\\W*$`));
          }
        }
        // Past the end of the line there is no word, so it selects the line.
        const end = await cell.evaluate((td) => {
          const range = document.createRange();
          range.selectNodeContents(td.querySelector(".blob-code-inner, [data-diff-text-inner]")!);
          const r = range.getBoundingClientRect();
          return { x: r.right + 40, y: r.y + r.height / 2 };
        });
        await cmdClick(end.x, end.y);
        await expect(chip).toContainText(/:\d+\W*$/);
      }
    } finally {
      try {
        await browser?.context.close();
      } finally {
        await daemon.kill();
      }
    }
  });
