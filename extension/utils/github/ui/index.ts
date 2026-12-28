// The GitHub layouts we read. Order matters only where two match the same
// element or both state a fact: the first one wins.

import { changes } from "./changes";
import { classic } from "./classic";
import { overview } from "./overview";
import type { DiffMarkup, GitHubLayout, PageFacts, PagePayload, ThreadMarkup } from "./types";

export const LAYOUTS: GitHubLayout[] = [changes, overview, classic];

const present = <T>(v: T | undefined): v is T => v !== undefined;
export const DIFFS: DiffMarkup[] = LAYOUTS.map((l) => l.diff).filter(present);
export const THREADS: ThreadMarkup[] = LAYOUTS.map((l) => l.threads).filter(present);

/** `:is()` keeps the list one selector, so callers can append to it. */
const anyOf = (selectors: string[]) => `:is(${selectors.join(", ")})`;

export const FILE_CONTAINER_SEL = anyOf(DIFFS.map((d) => d.container));
export const NUM_CELL_SEL = anyOf(DIFFS.map((d) => d.numberCell));
export const CODE_CELL_SEL = anyOf(DIFFS.map((d) => d.codeCell));
export const OLD_SIDE_SEL = anyOf(DIFFS.map((d) => d.oldSide));
export const THREAD_SEL = anyOf(THREADS.map((t) => t.thread));

/** The diff markup a file container is drawn in. */
export function diffMarkupOf(container: Element): DiffMarkup | undefined {
  return DIFFS.find((d) => container.matches(d.container));
}

/** The markup a review thread is drawn in. */
export function threadMarkupOf(thread: Element): ThreadMarkup | undefined {
  return THREADS.find((t) => thread.matches(t.thread));
}

/** PR facts from whichever layouts the page has. */
export function pageFacts(doc: ParentNode, payload: PagePayload = {}): PageFacts {
  const out: PageFacts = {};
  for (const layout of LAYOUTS) {
    for (const [key, value] of Object.entries(layout.facts?.(doc, payload) ?? {})) {
      if (value) out[key as keyof PageFacts] ??= value;
    }
  }
  return out;
}
