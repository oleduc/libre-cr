// The daemon and the extension are updated separately. When they cannot talk,
// the panel says which one to update and does not touch the session.

import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const requested: string[] = [];
let health: unknown;
vi.mock("../utils/daemon/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/daemon/storage")>()),
  getDaemonAuth: async () => ({ endpoint: "http://127.0.0.1:8765", token: "t" }),
}));
vi.mock("../utils/daemon/proxy", () => ({
  daemonFetch: () => async (url: string) => {
    requested.push(new URL(url).pathname);
    return new Response(JSON.stringify(health), {
      headers: { "content-type": "application/json" },
    });
  },
}));

import { ContentApp } from "../components/ContentApp";
import { PROTOCOL_VERSION } from "../utils/daemon/frames";

afterEach(cleanup);

it.each([
  ["an older daemon", { protocol_version: PROTOCOL_VERSION - 1 }, /Update the daemon and restart it/],
  ["a newer daemon", { protocol_version: PROTOCOL_VERSION + 1 }, /Update the extension/],
])("%s", async (_, reported, message) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  requested.length = 0;
  health = reported;
  render(
    <ContentApp prUrl="https://github.com/o/r/pull/1" styleEl={document.createElement("style")} />,
  );
  await screen.findByText(message);
  expect(requested).toEqual(["/v1/health"]);
});
