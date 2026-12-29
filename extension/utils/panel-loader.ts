// The panel's code is most of the extension. The content script runs on every
// page of github.com, so it fetches that code only where there is a panel.
//
// Both sides run in the content script's world, which is how the panel's file
// hands over its one function.

import type { mountPanel } from "../components/mount";

type MountPanel = typeof mountPanel;

const shared = globalThis as { __libreCrMountPanel?: MountPanel };

/** The panel's file: offer the panel. */
export function providePanel(mount: MountPanel): void {
  shared.__libreCrMountPanel = mount;
}

/** The content script: get the panel, loading it the first time. */
export async function loadPanel(): Promise<MountPanel> {
  if (!shared.__libreCrMountPanel) {
    await import(/* @vite-ignore */ browser.runtime.getURL("/panel.js"));
  }
  if (!shared.__libreCrMountPanel) throw new Error("the panel did not load");
  return shared.__libreCrMountPanel;
}
