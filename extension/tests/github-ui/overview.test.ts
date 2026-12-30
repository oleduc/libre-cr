import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { selectionFromThread } from "../../utils/github/comments";
import { fetchComments, scrapePr } from "../../utils/github/scrape";

// Trimmed from live Overview pages on 2026-12-28 (oleduc/libre-cr#1 for the
// range, tokio-rs/axum#4029 for the deleted line and the reply,
// wxt-dev/wxt#2812 for the file-level card). GitHub wraps paths in invisible
// direction marks, and repeats them in a tooltip.
interface Card {
  file?: string;
  lines?: string;
  rows?: [number, string][];
  comments: [id: string, login: string, body: string][];
}
const card = ({ file = "src/models.rs", lines, rows = [], comments }: Card) => `
  <article class="container__rfx-3s">
    <div class="header__8DCKRC">
      <button aria-label="Close review comment"></button>
      <h2 data-component="Heading">
        <a data-component="Link" href="/o/r/pull/7/changes#r1">\u200e${file}\u200e</a>
        <span data-component="Tooltip">${file}</span>
        ${lines ? `<span class="f6 fgColor-muted">${lines}</span>` : ""}
      </h2>
      <span data-component="Label">Outdated</span>
    </div>
    <div class="body__APdwN2">
      ${
        rows.length
          ? `<table class="unifiedDiffLines__k0eV89">
        <thead class="sr-only"><tr><th>Diff line number</th><th>Diff line change</th></tr></thead>
        <tbody>${rows
          .map(
            ([n, code]) =>
              `<tr><td class="diffLineNumber__GPXhoH"><code>${n}</code></td><td class="diffTextCell__t9hCd8"><code><span class="diffTextMarker__0JPPZw">${code[0]}</span><div class="diffTextInner__P-stQx">${code.slice(1)}</div></code></td></tr>`,
          )
          .join("")}</tbody></table>`
          : ""
      }
      <div data-testid="review-thread">${comments
        .map(
          ([id, login, body]) => `<div id="${id}">
          <div data-testid="comment-header"><h3 class="sr-only">${login} commented</h3>
            <a data-testid="avatar-link" href="/${login}">${login}</a></div>
          <div class="markdown-body">${body}</div></div>`,
        )
        .join("")}</div>
    </div>
  </article>`;

// Review summaries are articles too, with the thread cards inside.
const review = (inner: string) =>
  `<article id="pullrequestreview-5042196598"><h2>reviewer left a comment</h2>${inner}</article>`;

const selected = () =>
  selectionFromThread(document.querySelector('[data-testid="review-thread"]')!);

describe("a review thread on the Overview page", () => {
  it("anchors to the last line of the range in its card's heading", () => {
    document.body.innerHTML = review(
      card({
        lines: "Lines 167 - 168",
        rows: [
          [167, "+  scroll();"],
          [168, "+  return ok;"],
        ],
        comments: [["discussion_r3907303814", "coderabbitai[bot]", "Do not scroll."]],
      }),
    );
    expect(selected()).toEqual({
      kind: "comment",
      comment_id: "3907303814",
      file: "src/models.rs",
      line: 168,
      side: "right",
      comments: [{ author: "coderabbitai[bot]", body: "Do not scroll." }],
    });
  });

  it("knows a deleted line from its marker, and keeps the replies in order", () => {
    document.body.innerHTML = card({
      file: "axum-core/Cargo.toml",
      lines: "Lines 48 - 49",
      rows: [
        [48, " [features]"],
        [49, "-# optional"],
      ],
      comments: [
        ["discussion_r4823856355", "mladedav", "Why remove this?"],
        ["discussion_r4883460874", "tuxnode", "It is unused."],
      ],
    });
    expect(selected()).toMatchObject({
      comment_id: "4823856355",
      line: 49,
      side: "left",
      comments: [
        { author: "mladedav", body: "Why remove this?" },
        { author: "tuxnode", body: "It is unused." },
      ],
    });
  });

  it("puts a comment on an unchanged line that starts with a dash on the new side", () => {
    document.body.innerHTML = card({
      lines: "Line 3",
      rows: [[3, " - a list item"]],
      comments: [["discussion_r1", "r", "x"]],
    });
    expect(selected()).toMatchObject({ line: 3, side: "right" });
  });

  it("reads the same thread from the comments side panel", () => {
    document.body.innerHTML = `<div id="docked-side-panel-content">${card({
      lines: "Line 23",
      rows: [[23, "+fn a() {}"]],
      comments: [["paneldiscussion_r3872880867", "r", "x"]],
    })}</div>`;
    expect(selected()).toMatchObject({ comment_id: "3872880867", line: 23 });
  });

  it("offers nothing for a comment on a whole file", () => {
    document.body.innerHTML = card({ comments: [["discussion_r1", "r", "Split this file"]] });
    expect(selected()).toBeNull();
  });
});

const page = (route: string, data: object) =>
  `<script type="application/json" data-target="react-app.embeddedData">${JSON.stringify({
    payload: {
      [route]: data,
      pullRequestsLayoutRoute: {
        pullRequest: {
          title: "Per-user rate limit",
          author: { login: "octocat" },
          baseBranch: "main",
          headBranch: "feature",
          headSha: "21d5eb9c0ffee0ddba11facade0123456789abcd",
        },
      },
    },
  })}</script>`;
const overviewPage = page("pullRequestsOverviewIndexRoute", {
  description: "<p>Closes #1</p>",
  descriptionText: "Closes #1\r\n",
});
const changesPage = page("pullRequestsChangesRoute", {
  diffSummaries: [],
  markers: {
    threads: {
      9: { isResolved: false, commentsData: { comments: [{ databaseId: 5, body: "hm", author: { login: "r" } }] } },
    },
  },
});

describe("scraping the Overview page", () => {
  beforeEach(() => {
    document.body.innerHTML = overviewPage;
  });

  it("reads the PR's facts, description included, without warnings", () => {
    history.replaceState(null, "", "/o/r/pull/7");
    const { data, warnings, commentsElsewhere } = scrapePr();
    expect(data).toMatchObject({
      title: "Per-user rate limit",
      author: "octocat",
      description: "Closes #1",
      base_branch: "main",
      head_branch: "feature",
    });
    expect(warnings).toEqual([]);
    expect(commentsElsewhere).toBe(true);
  });

  // GitHub embeds the data once. Going from the Overview to the diff without a
  // reload leaves the Overview's in place.
  it("raises no false alarm about comments after moving to the diff", () => {
    history.replaceState(null, "", "/o/r/pull/7/changes");
    const { warnings, commentsElsewhere } = scrapePr();
    expect(warnings).toEqual([]);
    expect(commentsElsewhere).toBe(true);
  });

  it("still warns when the diff page's own comment data can't be read", () => {
    history.replaceState(null, "", "/o/r/pull/7/changes");
    document.body.innerHTML = page("pullRequestsChangesRoute", {});
    const { warnings, commentsElsewhere } = scrapePr();
    expect(warnings.join()).toContain("payload shape may have changed");
    expect(commentsElsewhere).toBe(false);
  });
});

describe("fetchComments", () => {
  afterEach(() => vi.unstubAllGlobals());
  const pr = { owner: "o", repo: "r", number: 7 };

  it("reads the comments from the PR's diff page", async () => {
    const get = vi.fn(async (_url: string) => new Response(changesPage));
    vi.stubGlobal("fetch", get);
    const got = await fetchComments(pr);
    expect(get.mock.calls[0]![0]).toBe(`${location.origin}/o/r/pull/7/changes`);
    expect(got?.comments).toMatchObject([{ comment_id: 5, author: "r", body: "hm" }]);
  });

  it("says it couldn't, rather than that there are none", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html></html>"));
    expect(await fetchComments(pr)).toBeNull();
    vi.stubGlobal("fetch", async () => new Response(changesPage, { status: 404 }));
    expect(await fetchComments(pr)).toBeNull();
    vi.stubGlobal("fetch", async () => Promise.reject(new Error("offline")));
    expect(await fetchComments(pr)).toBeNull();
  });
});
