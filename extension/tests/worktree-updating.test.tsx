import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

let pendingAction = "worktree_updating";

// A PR whose head moved since the session was created: the daemon answers
// `worktree_ready: false` with `pending_action: "worktree_updating"`, and the
// panel must say the branch is being updated rather than repeating the
// first-clone copy — the wait is the same, what to expect is not.
vi.mock("../utils/daemon/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/daemon/storage")>()),
  getDaemonAuth: async () => ({ endpoint: "http://127.0.0.1:8765", token: "t" }),
}));
vi.mock("../utils/daemon/proxy", () => ({
  daemonFetch: () => async (url: string) => {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.endsWith("/v1/health")) return json({ protocol_version: PROTOCOL_VERSION });
    if (url.endsWith("/v1/sessions")) {
      return json({
        session_id: "s_1",
        worktree_ready: false,
        pending_action: pendingAction,
        pr_diff_changed: true,
        head_sha: "abc",
      });
    }
    // Never becomes ready: the banner is what this test is about.
    return json({ session_id: "s_1", worktree_ready: false, messages: [] });
  },
}));

import { PROTOCOL_VERSION } from "../utils/daemon/frames";
import { ContentApp } from "../components/ContentApp";

describe("a worktree behind the PR head", () => {
  afterEach(() => cleanup());

  it("says the branch is updating, not that it is cloning", async () => {
    render(<ContentApp prUrl="https://github.com/o/r/pull/1" />);
    await waitFor(() => expect(screen.getByTestId("worktree-updating")).toBeTruthy());
    expect(screen.getByText(/updating the branch/i)).toBeTruthy();
    expect(screen.queryByText(/first visit to a repo clones it/i)).toBeNull();
  });

  // The PR has not moved, so there is nothing to announce.
  it("keeps the panel closed while only the base branch is checked", async () => {
    pendingAction = "worktree_checking";
    render(<ContentApp prUrl="https://github.com/o/r/pull/1" />);
    fireEvent.click(await screen.findByRole("button", { name: /libre cr/i }));
    expect(await screen.findByText(/checking the base branch/i)).toBeTruthy();
    expect(screen.queryByText(/new commits/i)).toBeNull();
  });
});
