// "Ask about this" on a review thread, in each way GitHub draws one.

import { test, expect, type Page } from "@playwright/test";
import { injectAuth } from "../helpers/auth";
import { launchWithExtension, type LaunchedBrowser } from "../helpers/browser";
import { startDaemon, type DaemonHandle } from "../helpers/daemon";
import { DIFF_PAGES, OVERVIEW_URL, interceptGithub } from "../helpers/server";

let daemon: DaemonHandle;
let browser: LaunchedBrowser;
let page: Page;

test.beforeEach(async () => {
  daemon = await startDaemon({ scriptBlock: "" });
  browser = await launchWithExtension();
  await injectAuth(browser, daemon);
  await interceptGithub(browser.context);
  page = await browser.context.newPage();
});
test.afterEach(async () => {
  try {
    await browser?.context.close();
  } finally {
    await daemon?.kill();
  }
});

const THREADS = [
  { where: "in the diff", url: DIFF_PAGES.changes, id: "r5001", chip: "src/auth.ts:11 comment by reviewer" },
  { where: "on the Overview", url: OVERVIEW_URL, id: "discussion_r5001", chip: "src/auth.ts:11 comment by reviewer" },
  { where: "in the side panel", url: OVERVIEW_URL, id: "paneldiscussion_r5002", chip: "src/users.ts:2 comment by octocat" },
];

for (const { where, url, id, chip } of THREADS) {
  test(`asks about a thread ${where}`, async () => {
    await page.goto(url);
    await expect(page.locator("#libre-cr-root").getByTestId("launcher")).toBeVisible();
    await page.locator(`#${id} .markdown-body`).hover();
    await page.getByRole("button", { name: "Ask about this" }).click();
    await expect(page.locator("#libre-cr-root").getByTestId("selection")).toContainText(chip);
  });
}

test("the assistant gets the PR's review comments on the Overview", async () => {
  await page.goto(OVERVIEW_URL);
  await page.locator("#libre-cr-root").getByTestId("launcher").click();
  const api = async (path: string) =>
    (await fetch(`${daemon.endpoint}${path}`, { headers: { authorization: `Bearer ${daemon.token}` } })).json();
  await expect
    .poll(async () => {
      const { sessions } = await api("/v1/sessions?limit=5");
      const detail = sessions[0] && (await api(`/v1/sessions/${sessions[0].session_id}`));
      return JSON.stringify(detail?.session.pr_data.comments ?? null);
    })
    .toContain("Is hashPassword constant time?");
  await expect(page.locator("#libre-cr-root")).not.toContainText("Selector warnings");
});
