// The settings page against a real daemon and a small provider, and the ways
// to it from the panel.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

import { injectAuth } from "../helpers/auth";
import { launchWithExtension } from "../helpers/browser";
import { type DaemonHandle, startDaemon } from "../helpers/daemon";
import { FIXTURE_PR_URL, interceptGithub } from "../helpers/server";

let daemon: DaemonHandle;
test.beforeEach(async () => {
  daemon = await startDaemon();
});
test.afterEach(async () => {
  await daemon?.kill();
});

test("a provider is set up, checked and kept", async () => {
  const keys: (string | undefined)[] = [];
  const provider = createServer((req, res) => {
    keys.push(req.headers.authorization);
    res.statusCode = req.headers.authorization === "Bearer sk-good" ? 200 : 401;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "acme/large", context_length: 200_000 }] }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => provider.once("listening", r));
  const endpoint = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;

  const browser = await launchWithExtension();
  try {
    await injectAuth(browser, daemon);
    const page = await browser.context.newPage();
    await page.goto(`chrome-extension://${browser.extensionId}/options.html`);
    await page.getByRole("radio", { name: /^OpenAI-compatible/ }).click();
    const key = page.getByRole("textbox", { name: "API key" });
    await page.getByRole("textbox", { name: "Endpoint" }).fill(endpoint);
    await key.fill("sk-bad");
    await key.blur();
    await expect(page.getByTestId("models-error")).toHaveText("The provider refused this key.");
    await key.fill("sk-good");
    await key.blur();
    await expect(page.getByText("1 model to choose from")).toBeVisible();

    await page.getByTestId("model").click();
    await page.getByRole("option", { name: /acme\/large/ }).click();
    await expect(page.getByText(/200,000-token window/)).toBeVisible();
    await page.getByRole("textbox", { name: "Your instructions" }).fill("Be brief.");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("save-bar")).toHaveText("Saved");

    // The daemon has it all, and still knows the key it doesn't show.
    keys.length = 0;
    await page.reload();
    await expect(page.getByText("A key is saved")).toBeVisible();
    await expect(page.getByTestId("model")).toHaveValue("acme/large");
    await expect(page.getByRole("textbox", { name: "Your instructions" })).toHaveValue("Be brief.");
    await expect(page.getByText("1 model to choose from")).toBeVisible();
    // Not how often: the listing that follows a save can still be on its way.
    expect(new Set(keys)).toEqual(new Set(["Bearer sk-good"]));
    await expect(page.getByTestId("save-bar")).toHaveCount(0);
  } finally {
    await browser.context.close();
    provider.close();
  }
});

test("from an unpaired panel to the settings and back", async () => {
  const browser = await launchWithExtension();
  try {
    await interceptGithub(browser.context);
    const page = await browser.context.newPage();
    await page.goto(FIXTURE_PR_URL);
    const panel = page.locator("#libre-cr-root");
    const opened = browser.context.waitForEvent("page");
    await panel.getByRole("button", { name: "Open settings" }).click();
    const settings = await opened;

    await settings.getByRole("textbox", { name: "Endpoint" }).fill(daemon.endpoint);
    await settings.getByRole("textbox", { name: "Pairing code" }).fill(daemon.pairingCode);
    await settings.getByRole("button", { name: "Pair" }).click();
    await expect(settings.getByTestId("daemon-status")).toHaveText("Connected");
    await settings.getByRole("radio", { name: "Dark" }).click();

    // The panel notices both, without a reload.
    await page.bringToFront();
    await expect(panel.getByTestId("open-actions")).toBeEnabled();
    await expect(panel.locator(".libre-cr").first()).toHaveClass(/dark/);
  } finally {
    await browser.context.close();
  }
});
