// GitHub moves between pages without reloading, and the document keeps the
// data of the page that was loaded first.

import { test, expect } from "@playwright/test";
import { injectAuth } from "../helpers/auth";
import { launchWithExtension, type LaunchedBrowser } from "../helpers/browser";
import { startDaemon } from "../helpers/daemon";
import { DIFF_PAGES, OVERVIEW_URL, PR_LIST_URL, interceptGithub } from "../helpers/server";

test("the panel follows the tab to another PR", async () => {
  const daemon = await startDaemon({ scriptBlock: "" });
  let browser: LaunchedBrowser | undefined;
  try {
    browser = await launchWithExtension();
    await injectAuth(browser, daemon);
    await interceptGithub(browser.context);
    const page = await browser.context.newPage();
    await page.goto(DIFF_PAGES.changes); // PR 2
    const panel = page.locator("#libre-cr-root");
    await panel.locator(".libre-cr-reopen").click();
    await expect(panel.locator(".libre-cr-titlebar")).toContainText("foo/bar#2");

    // Another tab of the same PR: the panel stays as it is.
    await page.evaluate(() => history.pushState(null, "", "/foo/bar/pull/2/commits"));
    await page.waitForTimeout(1500);
    await expect(panel.locator(".libre-cr-titlebar")).toContainText("foo/bar#2");

    await page.evaluate((url) => history.pushState(null, "", url), OVERVIEW_URL); // PR 3
    await expect(panel.locator(".libre-cr-titlebar")).toHaveCount(0);
    await panel.locator(".libre-cr-reopen").click();
    await expect(panel.locator(".libre-cr-titlebar")).toContainText("foo/bar#3");

    // PR 3's own facts: only its page has a description.
    const api = async (path: string) =>
      (
        await fetch(`${daemon.endpoint}${path}`, {
          headers: { authorization: `Bearer ${daemon.token}` },
        })
      ).json();
    const { sessions } = await api("/v1/sessions?limit=5");
    const third = sessions.find((s: { pr_url: string }) => s.pr_url.endsWith("/pull/3"));
    const { session } = await api(`/v1/sessions/${third.session_id}`);
    expect(session.pr_data.description).toContain("bcrypt");
  } finally {
    try {
      await browser?.context.close();
    } finally {
      await daemon.kill();
    }
  }
});

test("the panel shows only while the tab is on a PR", async () => {
  const daemon = await startDaemon({ scriptBlock: "" });
  let browser: LaunchedBrowser | undefined;
  try {
    browser = await launchWithExtension();
    await injectAuth(browser, daemon);
    await interceptGithub(browser.context);
    const page = await browser.context.newPage();
    await page.goto(PR_LIST_URL);
    const panel = page.locator("#libre-cr-root");
    await page.waitForTimeout(1500);
    await expect(panel).toHaveCount(0);

    // Opening a PR from the list doesn't reload the page.
    await page.evaluate((url) => history.pushState(null, "", url), OVERVIEW_URL);
    await panel.locator(".libre-cr-reopen").click();
    await expect(panel.locator(".libre-cr-titlebar")).toContainText("foo/bar#3");

    await page.goBack();
    await expect(page).toHaveURL(PR_LIST_URL);
    await expect(panel).toHaveCount(0);
  } finally {
    try {
      await browser?.context.close();
    } finally {
      await daemon.kill();
    }
  }
});
