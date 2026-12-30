import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";

import { PROTOCOL_VERSION } from "../utils/daemon/frames";

vi.mock("../utils/daemon/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/daemon/storage")>()),
  getDaemonAuth: async () => ({ endpoint: "http://127.0.0.1:8765", token: "t" }),
}));
vi.mock("../utils/daemon/proxy", () => ({
  daemonFetch: () => async (url: string) => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.endsWith("/v1/health")) return json({ protocol_version: PROTOCOL_VERSION });
    if (url.endsWith("/v1/verbs")) return json([]);
    return json({ session_id: "s_1", worktree_ready: true, messages: [] });
  },
}));

import { ContentApp } from "../components/ContentApp";

const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
afterEach(() => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
  cleanup();
});

// The panel of an empty session stays closed. That is decided a moment after
// the setup is drawn, and used to undo a click that came in between.
it("opens on a click at the moment the setup finishes", async () => {
  render(<ContentApp prUrl="https://github.com/o/r/pull/1" />);
  // With `act`, there is no moment in between.
  env.IS_REACT_ACT_ENVIRONMENT = false;
  const launcher = screen.getByTestId("launcher");
  await new Promise<void>((resolve) =>
    new MutationObserver((_, observer) => {
      if (launcher.getAttribute("aria-busy") !== "false") return;
      observer.disconnect();
      launcher.click();
      resolve();
    }).observe(launcher, { attributes: true }),
  );
  await new Promise((r) => setTimeout(r, 100));
  await waitFor(() => expect(screen.getByTestId("panel").hasAttribute("inert")).toBe(false));
});
