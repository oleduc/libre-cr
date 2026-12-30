// What only a real browser can say about the panel's looks: styles and pop-ups
// inside the shadow root, GitHub's theme, and which code loads where.

import { test, expect, type Page } from "@playwright/test";
import { injectAuth } from "../helpers/auth";
import { launchWithExtension, type LaunchedBrowser } from "../helpers/browser";
import { startDaemon, type DaemonHandle } from "../helpers/daemon";
import { FIXTURE_PR_URL, OVERVIEW_URL, PR_LIST_URL, interceptGithub } from "../helpers/server";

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

test("the panel's code loads only on a PR", async () => {
  let loads = 0;
  page.on("request", (r) => {
    if (r.url().startsWith("chrome-extension://") && r.url().endsWith("/panel.js")) loads++;
  });
  await page.goto(PR_LIST_URL);
  await page.waitForTimeout(1000);
  expect(loads).toBe(0);
  await page.evaluate((url) => history.pushState(null, "", url), OVERVIEW_URL);
  await expect(page.locator("#libre-cr-root").getByTestId("launcher")).toBeVisible();
  expect(loads).toBe(1);
});

test("menus and dialogs open inside the panel, styled, and close with Escape", async () => {
  await page.goto(FIXTURE_PR_URL);
  const root = page.locator("#libre-cr-root");
  await root.getByTestId("launcher").click();
  await root.getByTestId("open-menu").click();
  const menu = root.getByRole("menu");
  await expect(menu).toBeVisible();
  // Tailwind's shadow depends on `@property`, which shadow roots ignore.
  expect(await menu.evaluate((m) => getComputedStyle(m).boxShadow)).not.toBe("none");
  await expect(menu).toBeFocused(); // where Escape has to land
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await root.getByTestId("open-export").click();
  const dialog = root.getByRole("dialog", { name: "Export review draft" });
  await expect(dialog.getByRole("radio").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(root.getByTestId("panel")).toBeVisible();
});

test("a tooltip takes the width its text needs", async () => {
  await page.goto(FIXTURE_PR_URL);
  const root = page.locator("#libre-cr-root");
  await root.getByTestId("launcher").click();
  await root.getByTestId("open-export").hover();
  const tip = root.locator('[data-slot="tooltip-content"]');
  await expect(tip).toHaveText("Export review draft");
  expect((await tip.boundingBox())!.height).toBeLessThan(35); // one line
});

test("the panel follows GitHub's theme", async () => {
  await page.goto(FIXTURE_PR_URL);
  const root = page.locator("#libre-cr-root");
  await root.getByTestId("launcher").click();
  const panel = root.getByTestId("panel");
  const background = () => panel.evaluate((p) => getComputedStyle(p).backgroundColor);
  const setMode = (mode: string) =>
    page.evaluate((m) => {
      Object.assign(document.documentElement.dataset, {
        colorMode: m,
        lightTheme: "light",
        darkTheme: "dark",
      });
    }, mode);
  await setMode("light");
  await expect.poll(background).toBe("rgb(255, 255, 255)");
  await setMode("dark");
  await expect.poll(background).toBe("rgb(13, 17, 23)");
  // With GitHub's own colours on the page, those.
  await page.evaluate(() =>
    document.documentElement.style.setProperty("--bgColor-default", "rgb(1, 2, 3)"),
  );
  await setMode("light");
  await setMode("dark");
  await expect.poll(background).toBe("rgb(1, 2, 3)");
});
