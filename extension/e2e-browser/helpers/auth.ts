// Pair the extension without going through its settings page, which
// `pairing.spec.ts` covers.

import type { launchWithExtension } from "./browser";
import type { DaemonHandle } from "./daemon";

export async function injectAuth(
  browser: Awaited<ReturnType<typeof launchWithExtension>>,
  daemon: DaemonHandle,
): Promise<void> {
  const sw = browser.context.serviceWorkers()[0];
  if (!sw) throw new Error("background service worker did not start");
  await sw.evaluate(
    async (auth: { endpoint: string; token: string; origin: string }) => {
      await (globalThis as unknown as {
        chrome: {
          storage: { local: { set: (items: Record<string, unknown>) => Promise<void> } };
        };
      }).chrome.storage.local.set({
        "daemon.endpoint": auth.endpoint,
        "daemon.token": auth.token,
        "daemon.extension_origin": auth.origin,
      });
    },
    {
      endpoint: daemon.endpoint,
      token: daemon.token,
      origin: `chrome-extension://${browser.extensionId}`,
    },
  );
}
