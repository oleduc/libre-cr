// GitHub's Overview page, which replaces the Conversation tab, and the
// comments side panel it shares with the diff page. (Public preview since
// November 2026.)
//
// Both draw a review thread as a card: an `article` whose heading names the
// file and lines, a preview of exactly the lines commented on, then the
// thread. Collapsed cards have no thread in the page at all.

import { type GitHubLayout, textOf } from "./types";

/** "Line 49" or "Lines 36 - 47". A comment on a whole file has neither. */
const LINES = /^Lines? (?:\d+\s*-\s*)?(\d+)$/;

export const overview: GitHubLayout = {
  name: "overview",

  threads: {
    thread: 'article [data-testid="review-thread"]',
    anchorOf(thread) {
      const card = thread.closest("article");
      const heading = card?.querySelector("h2");
      const file = textOf(heading?.querySelector("a"));
      const line = Array.from(heading?.children ?? [])
        .map((el) => LINES.exec(textOf(el) ?? "")?.[1])
        .find((n) => n !== undefined);
      if (!file || !line) return null;
      // Nothing states the side, but the preview's code starts with the diff
      // marker, and its last row is the line the thread is anchored to.
      const rows = card?.querySelectorAll("tbody tr");
      const code = rows?.[rows.length - 1]?.querySelector("td:last-child")?.textContent;
      return { file, line: Number(line), side: code?.startsWith("-") ? "left" : "right" };
    },
    // The side panel prefixes the id, so the same comment can be shown twice.
    commentId: /^(?:panel)?discussion_r(\d+)$/,
    author: '[data-testid="avatar-link"]',
    body: ".markdown-body",
  },

  // The rendered description has no stable hook, but the page data has its
  // source. Title, author and branches are read for every React page alike.
  facts(_doc, payload) {
    const text = payload.pullRequestsOverviewIndexRoute?.descriptionText;
    return { description: typeof text === "string" ? text.trim() : undefined };
  },
};
