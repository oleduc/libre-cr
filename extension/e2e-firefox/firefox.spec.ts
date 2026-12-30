// The parts that lean on the browser, in Firefox: loading the panel, reaching
// the daemon through the background page, and working on the diff. The rest is
// the same code as in Chromium, where `e2e-browser/` covers it.

import { test, expect } from "@playwright/test";

import { startDaemon, type DaemonHandle } from "../e2e-browser/helpers/daemon";
import { Firefox, KEYS } from "./firefox";

const event = (type: string, fields: string) =>
  `[[mock.provider_script]]\n[mock.provider_script.event]\ntype = "${type}"\n${fields}\n`;
const done = (reason: string) =>
  event("done", `input_tokens = 1\noutput_tokens = 1\nstop_reason = "${reason}"`);
/** Highlights two lines, then answers. */
const SCRIPT = [
  event(
    "tool_use",
    `id = "h1"\nname = "highlight_lines"
input = { file = "src/auth.ts", start_line = 10, end_line = 11, color = "yellow", label = "here" }`,
  ),
  done("tool_use"),
  event("text_delta", 'text = "Reviewed: looks fine."'),
  done("end_turn"),
].join("\n");

const part = (testId: string) => `[data-testid="${testId}"]`;

let daemon: DaemonHandle;
let firefox: Firefox;

test.beforeEach(async () => {
  daemon = await startDaemon({ scriptBlock: SCRIPT });
  firefox = await Firefox.launch();
  await firefox.openExtensionPage(
    `options.html#pair?endpoint=${encodeURIComponent(daemon.endpoint)}` +
      `&code=${daemon.pairingCode}&auto=1`,
  );
  await expect
    .poll(() =>
      firefox.run(() => document.querySelector('[data-testid="daemon-status"]')?.textContent),
    )
    .toBe("Connected");
});
test.afterEach(async () => {
  try {
    await firefox?.close();
  } finally {
    await daemon?.kill();
  }
});

test("a message is answered, and its highlights come back after a reload", async () => {
  const highlighted = () =>
    firefox.run(() => document.querySelectorAll('tr[data-libre-cr-tag="highlight"]').length);

  await firefox.goto("/foo/bar/pull/2/changes");
  await firefox.clickInPanel(part("launcher"));
  await firefox.typeInPanel("textarea", "Anything to note?");
  await firefox.clickInPanel('[aria-label="Send"]');
  await expect.poll(() => firefox.panelText("answer")).toContain("Reviewed: looks fine.");
  await expect.poll(highlighted).toBe(2);

  await firefox.reload();
  await firefox.clickInPanel(part("show-presentation"));
  await expect.poll(highlighted).toBe(2);
  await firefox.clickInPanel(part("clear-effects"));
  await expect.poll(highlighted).toBe(0);
});

test("the panel works beside the diff and follows the tab", async () => {
  await firefox.goto("/foo/bar/pull/2/changes");
  await firefox.clickInPanel(part("launcher"));
  await expect.poll(() => firefox.panelText("title-bar")).toContain("foo/bar#2");

  // Cmd-click takes the word under the pointer, up to its last pixels.
  const word = await firefox.run(() => {
    const cell = [...document.querySelectorAll("td")].find((td) =>
      td.textContent?.includes("return hashPassword"),
    )!;
    const texts = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    while (texts.nextNode()?.textContent !== "hashPassword");
    const range = document.createRange();
    range.selectNodeContents(texts.currentNode);
    const r = range.getBoundingClientRect();
    return { x: r.right - 2, y: r.y + r.height / 2 };
  });
  await firefox.clickAt(word, KEYS.meta);
  await expect.poll(() => firefox.panelText("selection")).toMatch(/:11 hashPassword\W*$/);

  const pageEnd = () => firefox.run(() => Math.round(document.body.getBoundingClientRect().right));
  const full = await pageEnd();
  await firefox.clickInPanel(part("toggle-dock"));
  await expect.poll(pageEnd).toBe(full - 420);
  const edge = (await firefox.run(() => document.documentElement.clientWidth)) - 420;
  await firefox.drag({ x: edge + 2, y: 400 }, { x: edge - 50, y: 400 }, { x: edge - 98, y: 400 });
  await expect.poll(pageEnd).toBe(full - 520);

  // Another PR, without a reload.
  await firefox.run(() => history.pushState(null, "", "/foo/bar/pull/3"));
  await expect.poll(() => firefox.panelText("title-bar")).toBeNull();
  await firefox.clickInPanel(part("launcher"));
  await expect.poll(() => firefox.panelText("title-bar")).toContain("foo/bar#3");
});
