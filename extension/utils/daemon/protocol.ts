// Protocol-version check against the daemon's `GET /v1/health`.
//
// `libre-cr-common::PROTOCOL_VERSION` is the source of truth; the daemon
// reports it as `protocol_version` in the health body. The two sides are
// updated separately, so either can be the one that is behind. A daemon that
// reports nothing predates the field.

import { PROTOCOL_VERSION } from "./frames";

interface Health {
  protocol_version?: number;
}

/** What to tell the reviewer when the two cannot talk; null when they can. */
export function protocolProblem(health: Health): string | null {
  const theirs = health.protocol_version ?? 0;
  if (theirs === PROTOCOL_VERSION) return null;
  return theirs < PROTOCOL_VERSION
    ? "The Libre CR daemon on this computer is older than this extension. Update the daemon and restart it, then reload this page."
    : "This extension is older than the Libre CR daemon on this computer. Update the extension, then reload this page.";
}
