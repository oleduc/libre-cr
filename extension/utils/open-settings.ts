// Opening the settings page. Only the extension's own pages can do that, so the
// panel on GitHub asks the background worker.

export const OPEN_SETTINGS_MSG = "libre-cr/open-settings";

interface Runtime {
  openOptionsPage?: () => unknown;
  sendMessage?: (msg: unknown) => unknown;
}

export function openSettings(): void {
  const g = globalThis as unknown as Record<"browser" | "chrome", { runtime?: Runtime } | undefined>;
  const runtime = (g.browser ?? g.chrome)?.runtime;
  if (runtime?.openOptionsPage) void runtime.openOptionsPage();
  else void runtime?.sendMessage?.({ type: OPEN_SETTINGS_MSG });
}
