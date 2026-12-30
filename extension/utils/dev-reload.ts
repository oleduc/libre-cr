// Development builds only: reload the extension when a newer build is on disk.
//
// Chrome keeps running the old build of an unpacked extension until someone
// clicks reload. With LIBRE_CR_DEV_RELOAD=1 in `.env.local`, `wxt.config.ts`
// compiles a build ID into the code and writes the same ID next to it. Files of
// an unpacked extension are read from disk, so a mismatch means a newer build.
// The check runs when a GitHub page loads; that page needs one more refresh, since
// its content script belongs to the old build.
//
// Without the flag the ID is empty and all of this compiles away.

declare const __LIBRE_CR_BUILD_ID__: string;

const CHECK_BUILD_MSG = "libre-cr:check-build";

/** Content script: ask the background worker to look for a newer build. */
export function requestBuildCheck(): void {
  if (!__LIBRE_CR_BUILD_ID__) return;
  browser.runtime.sendMessage({ type: CHECK_BUILD_MSG }).catch(() => {});
}

/** Background worker: answer those requests. */
export function installDevReload(): void {
  if (!__LIBRE_CR_BUILD_ID__) return;
  browser.runtime.onMessage.addListener((msg: unknown) => {
    if ((msg as { type?: string } | null)?.type !== CHECK_BUILD_MSG) return;
    void reloadIfStale();
  });
}

async function reloadIfStale(): Promise<void> {
  // A build in progress has removed the file; the next page load checks again.
  const res = await fetch(browser.runtime.getURL("/build-id.txt" as never), {
    cache: "no-store",
  }).catch(() => null);
  if (!res?.ok) return;
  const onDisk = (await res.text()).trim();
  if (onDisk && onDisk !== __LIBRE_CR_BUILD_ID__) browser.runtime.reload();
}
