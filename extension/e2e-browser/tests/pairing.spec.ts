// Drive the extension's settings page through a full pairing flow with a
// real spawned daemon, verifying both the deep-link auto-pair path and the
// hand-typed form path.
//
// The post-pair panel-ready assertion lives in `qa-panel.spec.ts` where we
// can inject auth directly and configure the daemon's CORS origin to match
// the fixture's `https://github.com` origin — see
// `05-browser-extension.md` § Transport from a Content Script for why
// these two concerns are decoupled in tests.

import { test, expect, type Page } from "@playwright/test";
import { launchWithExtension } from "../helpers/browser";
import { startDaemon, type DaemonHandle } from "../helpers/daemon";

test.describe("pairing flow", () => {
  let daemon: DaemonHandle;

  test.beforeEach(async () => {
    daemon = await startDaemon();
  });

  test.afterEach(async () => {
    await daemon?.kill();
  });

  test("settings page auto-pairs via deep link", async () => {
    const browser = await launchWithExtension();
    try {
      const optionsUrl =
        `chrome-extension://${browser.extensionId}/options.html` +
        `#pair?endpoint=${encodeURIComponent(daemon.endpoint)}` +
        `&code=${encodeURIComponent(daemon.pairingCode)}` +
        `&auto=1`;

      const optionsPage = await browser.context.newPage();
      await optionsPage.goto(optionsUrl);

      // Auto-pair runs on mount.
      await expect(optionsPage.getByTestId("daemon-status")).toHaveText("Connected");

      // The page now shows the bound endpoint with an "Unpair" affordance.
      await expect(
        optionsPage.getByText(daemon.endpoint, { exact: false }),
      ).toBeVisible({ timeout: 5_000 });
      await expect(
        optionsPage.getByRole("button", { name: "Unpair" }),
      ).toBeVisible({ timeout: 5_000 });

      // Storage state is the contract the content script reads from on the
      // next page load. Verify via the SW's chrome.storage.local.
      const sw = browser.context.serviceWorkers()[0];
      if (!sw) throw new Error("background service worker did not start");
      const stored = await sw.evaluate(async () => {
        const all = await (globalThis as unknown as {
          chrome: {
            storage: { local: { get: (keys: string[]) => Promise<Record<string, unknown>> } };
          };
        }).chrome.storage.local.get([
          "daemon.endpoint",
          "daemon.token",
        ]);
        return all as Record<string, string>;
      });
      expect(stored["daemon.endpoint"]).toBe(daemon.endpoint);
      // A token of its own, not the daemon's.
      expect(stored["daemon.token"]).toMatch(/^[\w-]{43}$/);
    } finally {
      await browser.context.close();
    }
  });

  test("manual pairing via form succeeds with a fresh code", async () => {
    // Mint a second code so the manual path doesn't race the auto-pair test.
    const issueResp = await fetch(`${daemon.endpoint}/v1/pair/issue`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const { code: manualCode } = (await issueResp.json()) as { code: string };

    const browser = await launchWithExtension();
    try {
      const optionsPage = await browser.context.newPage();
      await optionsPage.goto(
        `chrome-extension://${browser.extensionId}/options.html`,
      );

      const endpointInput = optionsPage.getByRole("textbox", { name: "Endpoint" });
      await endpointInput.fill(daemon.endpoint);
      const codeInput = optionsPage.getByRole("textbox", { name: "Pairing code" });
      await codeInput.fill(manualCode);
      await optionsPage.getByRole("button", { name: "Pair" }).click();

      await expect(optionsPage.getByTestId("daemon-status")).toHaveText("Connected");
    } finally {
      await browser.context.close();
    }
  });

  test("two browsers pair with one daemon, and either side can unpair one", async () => {
    const headers = { Authorization: `Bearer ${daemon.token}` };
    const paired = async () => {
      const resp = await fetch(`${daemon.endpoint}/v1/browsers`, { headers });
      return ((await resp.json()) as { browsers: { id: number; name: string }[] }).browsers;
    };
    const issued = await fetch(`${daemon.endpoint}/v1/pair/issue`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: "{}",
    });
    const { code: secondCode } = (await issued.json()) as { code: string };

    // Two profiles share nothing, like two different browsers.
    const browsers = await Promise.all([launchWithExtension(), launchWithExtension()]);
    try {
      const settings = [];
      for (const [i, code] of [daemon.pairingCode, secondCode].entries()) {
        const page = await browsers[i]!.context.newPage();
        await page.goto(
          `chrome-extension://${browsers[i]!.extensionId}/options.html` +
            `#pair?endpoint=${encodeURIComponent(daemon.endpoint)}&code=${code}&auto=1`,
        );
        await expect(page.getByTestId("daemon-status")).toHaveText("Connected");
        settings.push(page);
      }
      const [first, second] = settings as [Page, Page];
      expect((await paired()).map((b) => b.name)).toEqual([
        expect.stringMatching(/^Chrome on /),
        expect.stringMatching(/^Chrome on /),
      ]);

      await second.getByRole("button", { name: "Unpair" }).click();
      await expect(second.getByRole("button", { name: "Pair" })).toBeVisible();
      await first.reload();
      await expect(first.getByTestId("daemon-status")).toHaveText("Connected");
      await expect.poll(async () => (await paired()).length).toBe(1);

      // What `libre-cr unpair` does.
      const [left] = await paired();
      await fetch(`${daemon.endpoint}/v1/browsers/${left!.id}`, { method: "DELETE", headers });
      await first.reload();
      await expect(first.getByTestId("daemon-problem")).toContainText("Pair again");
      await expect(first.getByRole("button", { name: "Pair", exact: true })).toBeVisible();
    } finally {
      await Promise.all(browsers.map((b) => b.context.close()));
    }
  });

  test("invalid pairing code yields a visible error", async () => {
    const browser = await launchWithExtension();
    try {
      const optionsPage = await browser.context.newPage();
      await optionsPage.goto(
        `chrome-extension://${browser.extensionId}/options.html`,
      );

      const endpointInput = optionsPage.getByRole("textbox", { name: "Endpoint" });
      await endpointInput.fill(daemon.endpoint);
      const codeInput = optionsPage.getByRole("textbox", { name: "Pairing code" });
      await codeInput.fill("not-a-real-code");
      await optionsPage.getByRole("button", { name: "Pair" }).click();

      await expect(optionsPage.getByTestId("pair-error")).toContainText("That code is wrong");
      await expect(optionsPage.getByTestId("daemon-status")).toHaveCount(0);
    } finally {
      await browser.context.close();
    }
  });
});
