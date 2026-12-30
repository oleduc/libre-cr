// Runs the installed Firefox, headless and with a profile of its own, with the
// built extension in it. The Firefox you have open is left alone.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { fixture } from "../e2e-browser/helpers/server";
import { Marionette } from "./marionette";

const EXTENSION = resolve(dirname(fileURLToPath(import.meta.url)), "../.output/firefox-mv2");
const MAC = "/Applications/Firefox.app/Contents/MacOS/firefox";
const FIREFOX = process.env.FIREFOX_BIN ?? (existsSync(MAC) ? MAC : "firefox");
/** Firefox picks one per profile; the test has to know it. */
const UUID = "11111111-2222-4333-8444-555555555555";

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
const SHADOW = "shadow-6066-11e4-a52e-4f735466cecf";
export const KEYS = { meta: "\uE03D" };

type Point = { x: number; y: number };

export class Firefox {
  private constructor(
    private driver: Marionette,
    readonly close: () => Promise<void>,
  ) {}

  static async launch(): Promise<Firefox> {
    const cleanUp: (() => unknown)[] = [];
    const close = async () => {
      for (const step of cleanUp.reverse()) await step();
    };
    try {
      // Stands in for github.com. Firefox reaches it as a proxy, which only
      // works for http; the content script runs there too.
      const github = createHttpServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://github.com");
        const page = url.hostname === "github.com" ? fixture(url.pathname) : null;
        if (page) res.writeHead(200, { "content-type": page.type }).end(page.body);
        else res.writeHead(404).end();
      }).listen(0, "127.0.0.1");
      await new Promise((r) => github.once("listening", r));
      cleanUp.push(() => github.close());

      const { id } = JSON.parse(readFileSync(join(EXTENSION, "manifest.json"), "utf8"))
        .browser_specific_settings.gecko;
      const port = await freePort();
      const prefs = {
        "extensions.webextensions.uuids": JSON.stringify({ [id]: UUID }),
        "marionette.port": port,
        "network.proxy.type": 1,
        "network.proxy.http": "127.0.0.1",
        "network.proxy.http_port": (github.address() as AddressInfo).port,
        // Otherwise Firefox insists on https for github.com.
        "network.stricttransportsecurity.preloadlist": false,
        "dom.security.https_first": false,
        "ui.prefersReducedMotion": 1,
        "app.update.enabled": false,
        "datareporting.policy.dataSubmissionEnabled": false,
      };
      const profile = mkdtempSync(join(tmpdir(), "lcr-firefox-"));
      cleanUp.push(() => rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
      writeFileSync(
        join(profile, "user.js"),
        Object.entries(prefs)
          .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
          .join("\n"),
      );

      const child = spawn(
        FIREFOX,
        ["--headless", "--no-remote", "--profile", profile, "--marionette",
          "--remote-allow-system-access", "--width", "1600", "--height", "900"],
        // Lets the test open the extension's own pages; see `openExtensionPage`.
        { stdio: "ignore", env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" } },
      );
      const gone = new Promise<void>((r) => {
        child.once("exit", () => r());
        child.once("error", () => r());
      });
      cleanUp.push(async () => {
        child.kill("SIGTERM");
        const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
        await gone;
        clearTimeout(force);
      });

      const driver = await Marionette.connect(port);
      cleanUp.push(() => driver.close());
      await driver.send("WebDriver:NewSession", { capabilities: {} });
      await driver.send("Addon:Install", { path: EXTENSION, temporary: true });
      return new Firefox(driver, close);
    } catch (e) {
      await close();
      throw e;
    }
  }

  /** `path` on our github.com. */
  async goto(path: string): Promise<void> {
    await this.driver.send("WebDriver:Navigate", { url: `http://github.com${path}` });
  }

  async reload(): Promise<void> {
    await this.driver.send("WebDriver:Refresh");
  }

  /** Opens one of the extension's pages in a tab and goes to it. Automation may
   *  not navigate there, so the browser itself is told to. */
  async openExtensionPage(path: string): Promise<void> {
    const url = `moz-extension://${UUID}/${path}`;
    await this.driver.send("Marionette:SetContext", { value: "chrome" });
    try {
      await this.run((url) => {
        const { Services, WebExtensionPolicy } = globalThis as any;
        const { gBrowser } = Services.wm.getMostRecentWindow("navigator:browser");
        const { principal } = WebExtensionPolicy.getByHostname(new URL(url).hostname).extension;
        gBrowser.selectedTab = gBrowser.addTab(url, { triggeringPrincipal: principal });
      }, url);
    } finally {
      await this.driver.send("Marionette:SetContext", { value: "content" });
    }
    await until(`the tab of ${path}`, async () => {
      for (const handle of await this.driver.send<string[]>("WebDriver:GetWindowHandles")) {
        await this.driver.send("WebDriver:SwitchToWindow", { handle });
        const { value } = await this.driver.send("WebDriver:GetCurrentURL");
        if (String(value).startsWith(url.split("#")[0]!)) return true;
      }
      return false;
    });
  }

  /** Runs `fn` in the page. */
  async run<A extends unknown[], R>(fn: (...args: A) => R, ...args: A): Promise<R> {
    const { value } = await this.driver.send("WebDriver:ExecuteScript", {
      script: `return (${fn}).apply(null, arguments)`,
      args,
    });
    return value as R;
  }

  /** The text of a part of the panel, or null while it isn't there. */
  panelText(testId: string): Promise<string | null> {
    return this.run(
      (id) =>
        document
          .getElementById("libre-cr-root")
          ?.shadowRoot?.querySelector(`[data-testid="${id}"]`)?.textContent ?? null,
      testId,
    );
  }

  async clickInPanel(css: string): Promise<void> {
    await this.inPanel(css, (id) => this.driver.send("WebDriver:ElementClick", { id }));
  }

  async typeInPanel(css: string, text: string): Promise<void> {
    await this.inPanel(css, (id) => this.driver.send("WebDriver:ElementSendKeys", { id, text }));
  }

  /** Clicks a place on the page, with `key` held down. */
  async clickAt(point: Point, key?: string): Promise<void> {
    if (key) await this.actions("key", [{ type: "keyDown", value: key }]);
    await this.drag(point);
    if (key) await this.actions("key", [{ type: "keyUp", value: key }]);
  }

  /** Presses at the first point, moves over the others, and lets go. */
  async drag(from: Point, ...to: Point[]): Promise<void> {
    const move = ({ x, y }: Point) => ({
      type: "pointerMove",
      x: Math.round(x),
      y: Math.round(y),
    });
    await this.actions("pointer", [
      move(from),
      { type: "pointerDown", button: 0 },
      ...to.map(move),
      { type: "pointerUp", button: 0 },
    ]);
  }

  private async actions(type: "key" | "pointer", actions: object[]): Promise<void> {
    await this.driver.send("WebDriver:PerformActions", { actions: [{ type, id: type, actions }] });
  }

  /** Waits until `act` works on the element: it may still be on its way in. */
  private async inPanel(css: string, act: (id: string) => Promise<unknown>): Promise<void> {
    let last: unknown;
    await until(css, async () => {
      try {
        const root = await this.driver.send<{ value: Record<string, string> }>(
          "WebDriver:FindElement",
          { using: "css selector", value: "#libre-cr-root" },
        );
        const shadow = await this.driver.send<{ value: Record<string, string> }>(
          "WebDriver:GetShadowRoot",
          { id: root.value[ELEMENT] },
        );
        const found = await this.driver.send<{ value: Record<string, string> }>(
          "WebDriver:FindElementFromShadowRoot",
          { shadowRoot: shadow.value[SHADOW], using: "css selector", value: css },
        );
        await act(found.value[ELEMENT]!);
        return true;
      } catch (e) {
        last = e;
        return false;
      }
    }).catch((e: Error) => {
      throw new Error(`${e.message}: ${last}`);
    });
  }
}

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out on ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const { port } = server.address() as AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}
