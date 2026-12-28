// GitHub's React diff page, `/changes`.
//
// Class names carry a build hash (`diffTextCell__iDACzF`), so match attributes.

import { type GitHubLayout, type PageFacts, textOf } from "./types";

const DIFF_FOR = "Diff for: ";
const CONTAINER = `table[aria-label^="${DIFF_FOR}"]`;

function pathOf(el: Element): string | null {
  const label = el.getAttribute("aria-label") ?? "";
  return label.startsWith(DIFF_FOR) ? label.slice(DIFF_FOR.length) : null;
}

export const changes: GitHubLayout = {
  name: "changes",

  diff: {
    container: CONTAINER,
    pathOf,
    // Code cells carry a line number too, so a click on code knows its side.
    numberCell: "td[data-line-number]",
    oldSide: '[data-diff-side="left"]',
    // `diff-text-cell` is what GitHub called it before hashing.
    codeCell: 'td.diff-text-cell, td[data-diff-cell="text"]',
    code: "code",
    codeCellOn: (side) => `[data-diff-side="${side}"]`,
    // Files away from the viewport are empty regions whose heading is the
    // path. Scrolling one into view, or clicking it in the file tree, makes
    // GitHub draw it.
    reveal(file, root) {
      const region = Array.from(
        root.querySelectorAll<HTMLElement>('[id^="diff-"][role="region"]'),
      ).find((r) => {
        const heading = r.getAttribute("aria-labelledby");
        return !!heading && textOf(root.getElementById(heading)) === file;
      });
      if (region) {
        region.scrollIntoView({ block: "start" });
        return true;
      }
      const link = Array.from(
        root.querySelectorAll<HTMLAnchorElement>('a[href^="#diff-"]'),
      ).find((a) => textOf(a) === file);
      link?.click();
      return !!link;
    },
  },

  threads: {
    thread: `${CONTAINER} [data-testid="review-thread"]`,
    // The thread's *own* row carries the annotated line. An earlier design
    // read the preceding code row and was off by one against the REST API.
    anchorOf(thread) {
      const container = thread.closest(CONTAINER);
      const file = container && pathOf(container);
      const cell = thread.closest("tr")?.querySelector("td[data-line-number][data-diff-side]");
      const line = Number(cell?.getAttribute("data-line-number"));
      if (!file || !Number.isFinite(line) || line <= 0) return null;
      return { file, line, side: cell?.getAttribute("data-diff-side") === "left" ? "left" : "right" };
    },
    commentId: /^r(\d+)$/,
    author: '[data-testid="avatar-link"]',
    body: ".markdown-body",
  },

  // Most facts come from the page's embedded data (`../scrape.ts`); these
  // are for when that changes shape.
  facts(doc): PageFacts {
    // Base precedes head, and nothing else tells them apart.
    const refs = doc.querySelectorAll('a[class*="branchName"], a[class*="BranchName"]');
    return {
      title: textOf(doc.querySelector("h1 .markdown-title")),
      base_branch: textOf(refs[0]),
      head_branch: textOf(refs[1]),
    };
  },
};
