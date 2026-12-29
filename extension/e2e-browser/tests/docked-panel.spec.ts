// Docked mode: the panel stands beside GitHub's page instead of over it.

import { test, expect, type Page } from "@playwright/test";
import { injectAuth } from "../helpers/auth";
import { launchWithExtension, type LaunchedBrowser } from "../helpers/browser";
import { startDaemon } from "../helpers/daemon";
import { DIFF_PAGES, OVERVIEW_URL, interceptGithub } from "../helpers/server";

const WINDOW = 1600;

/** Where the page's content ends and where the panel starts. */
async function edges(page: Page) {
  const panel = await page.locator("#libre-cr-root").getByTestId("panel").boundingBox();
  const right = await page.evaluate(() => document.body.getBoundingClientRect().right);
  return { page: Math.round(right), panel: Math.round(panel!.x), width: Math.round(panel!.width) };
}

test("the docked panel shares the window with the page, on every PR", async () => {
  const daemon = await startDaemon({ scriptBlock: "" });
  let browser: LaunchedBrowser | undefined;
  try {
    browser = await launchWithExtension();
    await injectAuth(browser, daemon);
    await interceptGithub(browser.context);
    const page = await browser.context.newPage();
    await page.setViewportSize({ width: WINDOW, height: 900 });
    await page.goto(DIFF_PAGES.changes);
    const root = page.locator("#libre-cr-root");
    const bodyRight = () => page.evaluate(() => document.body.getBoundingClientRect().right);
    const fullWidth = await bodyRight();

    await root.getByTestId("launcher").click();
    await expect(root.getByTestId("open-actions")).toBeVisible();
    expect(await bodyRight()).toBe(fullWidth); // floating: over the page

    await root.getByTestId("toggle-dock").click();
    expect(await bodyRight()).toBe(fullWidth - 420);
    const docked = (await root.getByTestId("panel").boundingBox())!;
    expect(docked).toMatchObject({ y: 0, height: 900, width: 420 });
    expect((await edges(page)).page).toBeLessThanOrEqual(docked.x);

    // Dragging the edge moves both.
    const y = 450;
    await page.mouse.move(docked.x + 2, y);
    await page.mouse.down();
    await page.mouse.move(docked.x - 98, y, { steps: 5 });
    await page.mouse.up();
    expect((await edges(page)).width).toBe(520);
    expect(await bodyRight()).toBe(fullWidth - 520);

    // GitHub's dialogs stop the page scrolling, and pad it by what they take
    // for the scrollbar's width. The rule is `!important` in a CSS layer, which
    // no stylesheet of ours can beat.
    const lineRight = () =>
      page.evaluate(() => document.querySelector("table")!.getBoundingClientRect().right);
    const lineBefore = await lineRight();
    await page.evaluate(() => {
      const gutter = window.innerWidth - document.body.clientWidth;
      const lock = document.createElement("style");
      lock.id = "dialog-open";
      lock.textContent = `@layer primer {
        body { overflow: hidden !important; padding-right: ${gutter}px !important; }
      }`;
      document.head.append(lock);
    });
    expect(await lineRight()).toBe(lineBefore);
    await page.evaluate(() => document.getElementById("dialog-open")!.remove());

    // Closing gives the page its width back.
    await root.getByTestId("close-panel").click();
    expect(await bodyRight()).toBe(fullWidth);

    // Another PR, after a reload: docked, at the same width.
    await page.goto(OVERVIEW_URL);
    const overviewWidth = await bodyRight();
    await root.getByTestId("launcher").click();
    await expect(root.locator('[data-testid="panel"][data-docked="true"]')).toBeVisible();
    expect((await edges(page)).width).toBe(520);
    expect(await bodyRight()).toBe(overviewWidth - 520);

    // Too narrow for both: the panel floats, all of it in view, and docks again
    // once there is room.
    await page.setViewportSize({ width: 1100, height: 900 });
    await expect(root.locator('[data-testid="panel"][data-docked="true"]')).toHaveCount(0);
    await expect(root.getByTestId("toggle-dock")).toBeDisabled();
    expect(await bodyRight()).toBe(overviewWidth - (WINDOW - 1100));
    const floating = await edges(page);
    expect(floating.panel).toBeGreaterThanOrEqual(0);
    expect(floating.panel + floating.width).toBeLessThanOrEqual(1100);
    await page.setViewportSize({ width: WINDOW, height: 900 });
    await expect(root.locator('[data-testid="panel"][data-docked="true"]')).toBeVisible();
    expect(await bodyRight()).toBe(overviewWidth - 520);
  } finally {
    try {
      await browser?.context.close();
    } finally {
      await daemon.kill();
    }
  }
});

test("docking keeps the line being read in place", async () => {
  const daemon = await startDaemon({ scriptBlock: "" });
  let browser: LaunchedBrowser | undefined;
  try {
    browser = await launchWithExtension();
    await injectAuth(browser, daemon);
    await interceptGithub(browser.context);
    const page = await browser.context.newPage();
    await page.setViewportSize({ width: WINDOW, height: 900 });
    await page.goto(DIFF_PAGES.changes);
    const root = page.locator("#libre-cr-root");
    await root.getByTestId("launcher").click();
    await expect(root.getByTestId("open-actions")).toBeVisible();

    // Text that wraps differently at each width, above the line being read.
    await page.evaluate(() => {
      const filler = document.createElement("p");
      filler.textContent = "words that wrap ".repeat(2000);
      const line = document.createElement("p");
      line.id = "reading";
      line.textContent = "the line being read";
      document.body.prepend(filler, line);
      line.scrollIntoView({ block: "center" });
    });
    const top = () =>
      page.evaluate(() => document.getElementById("reading")!.getBoundingClientRect().top);
    const height = () => page.evaluate(() => document.querySelector("p")!.offsetHeight);
    const [topBefore, heightBefore] = [await top(), await height()];

    await root.getByTestId("toggle-dock").click();
    expect(await height()).toBeGreaterThan(heightBefore);
    expect(Math.abs((await top()) - topBefore)).toBeLessThan(2);

    await root.getByTestId("toggle-dock").click();
    expect(await height()).toBe(heightBefore);
    expect(Math.abs((await top()) - topBefore)).toBeLessThan(2);
  } finally {
    try {
      await browser?.context.close();
    } finally {
      await daemon.kill();
    }
  }
});

/** One highlight, then the end of the answer. */
const HIGHLIGHT_SCRIPT = `
[[mock.provider_script]]
[mock.provider_script.event]
type = "tool_use"
id = "h1"
name = "highlight_lines"
input = { file = "src/auth.ts", start_line = 10, end_line = 11, color = "yellow", label = "here" }

[[mock.provider_script]]
[mock.provider_script.event]
type = "done"
input_tokens = 1
output_tokens = 1
stop_reason = "tool_use"

[[mock.provider_script]]
[mock.provider_script.event]
type = "done"
input_tokens = 1
output_tokens = 1
stop_reason = "end_turn"
`;

test("the tour is centred on the page, not under the docked panel", async () => {
  const daemon = await startDaemon({ scriptBlock: HIGHLIGHT_SCRIPT });
  let browser: LaunchedBrowser | undefined;
  try {
    browser = await launchWithExtension();
    await injectAuth(browser, daemon);
    await interceptGithub(browser.context);
    const page = await browser.context.newPage();
    // Room for the tour's full width beside the panel, but not centred on the window.
    await page.setViewportSize({ width: 1320, height: 900 });
    await page.goto(DIFF_PAGES.changes);
    const root = page.locator("#libre-cr-root");
    await root.getByTestId("launcher").click();
    await root.getByTestId("toggle-dock").click();
    await root.locator("textarea").fill("highlight something");
    await root.getByLabel("Send").click();

    const tour = (await root.getByTestId("tour").boundingBox())!;
    const { panel } = await edges(page);
    expect(tour.x + tour.width).toBeLessThanOrEqual(panel);
    expect(Math.abs(tour.x + tour.width / 2 - panel / 2)).toBeLessThan(2);
  } finally {
    try {
      await browser?.context.close();
    } finally {
      await daemon.kill();
    }
  }
});
