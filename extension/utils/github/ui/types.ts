// What a GitHub page layout has to tell us, and nothing more.
//
// GitHub serves several layouts at once, and moves people between them. Each
// one is a module here that fills in the parts it has; everything else in the
// extension goes through `./index.ts` and never names a layout.
//
// Layouts are matched per element, not per page: a React diff page can show
// threads inside the diff and, in its side panel, the same threads as cards.

export type Side = "left" | "right";

export interface ThreadAnchor {
  file: string;
  line: number;
  side: Side;
}

/** How a layout draws a file's diff. Selectors are CSS. */
export interface DiffMarkup {
  /** One file's diff. */
  container: string;
  pathOf(container: Element): string | null;
  /** Cells that carry a line number. */
  numberCell: string;
  /** A `numberCell` (or numbered code cell) on the old side. */
  oldSide: string;
  /** Cells that carry a line of code. */
  codeCell: string;
  /** Inside a `codeCell`, the element with only the code, when there is one. */
  code: string;
  /** A `codeCell` on one side, for layouts where a row can have both. */
  codeCellOn?(side: Side): string;
  /** Ask GitHub to draw a file it has left out for being off screen.
   *  `false` when the page doesn't list the file at all. */
  reveal?(file: string, root: Document): boolean;
}

/** How a layout draws a review thread. */
export interface ThreadMarkup {
  thread: string;
  /** Where the thread points, or `null` if it isn't on a line. */
  anchorOf(thread: Element): ThreadAnchor | null;
  /** Matches a comment element's `id`; group 1 is GitHub's comment id. */
  commentId: RegExp;
  author: string;
  body: string;
}

/** PR facts read from the page. Leave out what the layout doesn't show. */
export interface PageFacts {
  title?: string;
  description?: string;
  author?: string;
  base_branch?: string;
  head_branch?: string;
  head_sha?: string;
}

/** The data GitHub's React pages embed, by route name. Undocumented. */
export type PagePayload = Record<string, Record<string, unknown> | undefined>;

export interface GitHubLayout {
  name: string;
  diff?: DiffMarkup;
  threads?: ThreadMarkup;
  facts?(doc: ParentNode, payload: PagePayload): PageFacts;
}

const BIDI_MARKS = /[\u200e\u200f]/g;

/** An element's text, without the direction marks GitHub wraps paths in. */
export function textOf(el: Element | null | undefined): string | undefined {
  return el?.textContent?.replace(BIDI_MARKS, "").trim() || undefined;
}
