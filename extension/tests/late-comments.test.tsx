// GitHub's Overview page doesn't carry the PR's review comments. The panel
// fetches them once it is in use, and adds them to the session.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const posted: { pr_data: { title?: string; comments?: unknown } }[] = [];
vi.mock("../utils/daemon/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/daemon/storage")>()),
  getDaemonAuth: async () => ({ endpoint: "http://127.0.0.1:8765", token: "t" }),
}));
vi.mock("../utils/daemon/proxy", () => ({
  daemonWsFactory: () => () => ({ send() {}, close() {} }),
  daemonFetch: () => async (url: string, init?: RequestInit) => {
    if (url.endsWith("/v1/sessions") && init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
    }
    const body = url.endsWith("/v1/verbs")
      ? []
      : {
          protocol_version: PROTOCOL_VERSION,
          session_id: "s_1",
          worktree_ready: true,
          messages: [],
        };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  },
}));

const comments = { comments: [], total: 0, truncated: false };
const fetchComments = vi.fn();
const fetchPage = vi.fn();
let commentsElsewhere = true;
vi.mock("../utils/github/scrape", () => ({
  fetchComments: (...args: unknown[]) => fetchComments(...args),
  fetchPage: () => fetchPage(),
  scrapePr: () => ({
    data: { owner: "o", repo: "r", number: 1, title: "T" },
    warnings: [],
    commentsElsewhere,
  }),
}));

import { PROTOCOL_VERSION } from "../utils/daemon/frames";
import { ContentApp } from "../components/ContentApp";

const mount = (movedHere?: boolean) =>
  render(
    <ContentApp
      prUrl="https://github.com/o/r/pull/1"
      styleEl={document.createElement("style")}
      movedHere={movedHere}
    />,
  );
const openPanel = async () => {
  await waitFor(() => expect(posted).toHaveLength(1));
  fireEvent.click(screen.getByLabelText("Open Libre CR"));
};

beforeEach(() => {
  posted.length = 0;
  commentsElsewhere = true;
  fetchComments.mockReset().mockResolvedValue(comments);
});
afterEach(cleanup);

it("waits for the panel to open, then adds the comments to the session once", async () => {
  mount();
  await waitFor(() => expect(posted).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchComments).not.toHaveBeenCalled();

  await openPanel();
  await waitFor(() => expect(posted).toHaveLength(2));
  expect(fetchComments).toHaveBeenCalledWith({ owner: "o", repo: "r", number: 1 });
  expect(posted[1]!.pr_data).toMatchObject({ title: "T", comments });
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchComments).toHaveBeenCalledTimes(1);
});

it("fetches nothing when the page had them", async () => {
  commentsElsewhere = false;
  mount();
  await openPanel();
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchComments).not.toHaveBeenCalled();
});

it("says so when they can't be read", async () => {
  fetchComments.mockResolvedValue(null);
  mount();
  await openPanel();
  await screen.findByText(/could not read review comments/);
  // The warning is a state change, and must not set off another try.
  await new Promise((r) => setTimeout(r, 50));
  expect(fetchComments).toHaveBeenCalledTimes(1);
  expect(posted).toHaveLength(1);
});

it("saves nothing about a PR it moved to and can't read", async () => {
  // What the document holds may be the previous PR's.
  fetchPage.mockResolvedValue(null);
  mount(true);
  await screen.findByText(/Could not read this PR's page/);
  expect(posted).toHaveLength(0);
});
