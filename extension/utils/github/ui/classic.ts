// GitHub's server-rendered pages: `/files` when signed out (or opted out of
// the new diff page), and the Conversation tab.
//
// To retire: delete this file, its line in `./index.ts`, and its fixtures
// (`tests/github-ui/classic.test.ts`, `e2e-browser/fixtures/classic.html`).

import { type GitHubLayout, type PageFacts, textOf } from "./types";

/** A file links to itself at the PR's head commit; a deleted one, to the base. */
const HEAD_FILE_LINK = '[data-tagsearch-path][data-file-deleted="false"] a[href*="/blob/"]';
/** What stated the head commit before, now gone from the diff page. */
const HEAD_SHA =
  "meta[name='octolytics-dimension-pull_request_head_sha'], meta[name='octolytics-pull_request_head_sha']";

export const classic: GitHubLayout = {
  name: "classic",

  diff: {
    container: "[data-tagsearch-path]",
    pathOf: (el) => el.getAttribute("data-tagsearch-path"),
    numberCell: "td.blob-num",
    // A deleted line has a class; an unchanged one, an id like `diff-<hash>L33`.
    oldSide: '.blob-num-deletion, [id^="diff-"][id*="L"]',
    codeCell: "td.blob-code",
    code: ".blob-code-inner",
  },

  threads: {
    thread: ".js-resolvable-timeline-thread-container",
    // The thread carries its own hunk, and the hunk is the context *above* the
    // comment, so the annotated line is its last numbered row.
    anchorOf(thread) {
      const file = textOf(thread.querySelector("a.text-mono"));
      const cells = thread.querySelectorAll("td.blob-num[data-line-number]");
      const cell = cells[cells.length - 1];
      const line = Number(cell?.getAttribute("data-line-number"));
      if (!file || !Number.isFinite(line) || line <= 0) return null;
      return { file, line, side: cell?.classList.contains("blob-num-deletion") ? "left" : "right" };
    },
    commentId: /^discussion_r(\d+)$/,
    author: "a.author",
    body: ".markdown-body, .comment-body",
  },

  facts(doc): PageFacts {
    const text = (selector: string) => textOf(doc.querySelector(selector));
    return {
      title: text(".gh-header-title .js-issue-title, h1.gh-header-title bdi"),
      description: text(
        ".pull-discussion-timeline .markdown-body, .pull-discussion-timeline .comment-body",
      ),
      author: text(".gh-header-meta .author, .gh-header-meta a.author"),
      // The diff page may mark only the head ref; the base is the other one.
      // On a PR from a fork a ref reads `owner:branch`, one element for each,
      // so take the last.
      base_branch: text(
        ".base-ref .css-truncate-target:last-child, .gh-header-meta .commit-ref:not(.head-ref) .css-truncate-target:last-child",
      ),
      head_branch: text(".head-ref .css-truncate-target:last-child"),
      head_sha:
        doc.querySelector(HEAD_SHA)?.getAttribute("content") ??
        doc
          .querySelector(HEAD_FILE_LINK)
          ?.getAttribute("href")
          ?.match(/\/blob\/([0-9a-f]{40})\//)?.[1],
    };
  },
};
