// Pairing helpers.

import { DaemonClient } from "./client";
import { clearDaemonAuth, getDaemonAuth, setDaemonAuth } from "./storage";

export interface PairInputs {
  endpoint: string;
  code: string;
  extensionOrigin: string;
}

export interface PairResult {
  endpoint: string;
  token: string;
  extensionOrigin: string;
}

/**
 * POST to `/v1/pair` and persist the resulting `{endpoint, token, extension_origin}`.
 */
export async function pairWithDaemon(inputs: PairInputs): Promise<PairResult> {
  // Auth is unset until pairing succeeds.
  const client = new DaemonClient({ endpoint: inputs.endpoint, token: "" });
  const resp = await client.pair(inputs.code, inputs.extensionOrigin);
  const result: PairResult = {
    endpoint: inputs.endpoint,
    token: resp.token,
    extensionOrigin: resp.extension_origin || inputs.extensionOrigin,
  };
  await setDaemonAuth(result);
  return result;
}

/**
 * Forget the daemon, and have it forget this browser. That second part is not
 * waited for: a daemon that is stopped must not keep a browser paired.
 */
export async function unpairFromDaemon(): Promise<void> {
  const auth = await getDaemonAuth();
  await clearDaemonAuth();
  if (auth) void new DaemonClient(auth).unpair().catch(() => {});
}

/** The extension's own origin (e.g. `chrome-extension://abcd...`). */
export function getExtensionOrigin(): string {
  const loc = (globalThis as unknown as { location?: { origin?: string } }).location;
  if (loc?.origin && loc.origin.startsWith("chrome-extension://")) return loc.origin;
  if (loc?.origin && loc.origin.startsWith("moz-extension://")) return loc.origin;
  return loc?.origin ?? "";
}

/**
 * Parse a pairing deep-link of the form
 *   `#pair?endpoint=<url>&code=<code>[&auto=1]`
 * Spec § First-Run Pairing (path B): a link that
 * opens the settings page with pre-filled credentials; if `auto=1` the
 * pairing flow runs without user interaction. Manual paste (path A) remains
 * the fallback for offline / privacy-sensitive users.
 */
export function parsePairDeepLink(
  hash: string,
): { endpoint?: string; code?: string; auto: boolean } | null {
  const trimmed = hash.replace(/^#/, "");
  if (!trimmed.startsWith("pair")) return null;
  const qIdx = trimmed.indexOf("?");
  const qs = qIdx === -1 ? "" : trimmed.slice(qIdx + 1);
  const params = new URLSearchParams(qs);
  return {
    endpoint: params.get("endpoint") ?? undefined,
    code: params.get("code") ?? undefined,
    auto: params.get("auto") === "1",
  };
}
