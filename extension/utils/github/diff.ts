// Diff utilities — enumerate visible diff lines and hit-test clicks, in
// whichever layout GitHub drew them (see `ui/`).

import {
  CODE_CELL_SEL,
  DIFFS,
  FILE_CONTAINER_SEL,
  NUM_CELL_SEL,
  OLD_SIDE_SEL,
  diffMarkupOf,
} from "./ui";

export { CODE_CELL_SEL, FILE_CONTAINER_SEL, NUM_CELL_SEL };

export interface DiffLineRef {
  file: string;
  line: number;
  side?: "L" | "R";
}

export interface ResolvedLine extends DiffLineRef {
  /** The `<tr>` element containing the line — useful for highlight overlay. */
  row: HTMLTableRowElement;
}

/** The part of a code cell that holds the line itself. The rest can be a
 *  review thread, and a comment must never be quoted as code. */
export function codeOf(cell: Element): HTMLElement {
  const markup = DIFFS.find((d) => cell.matches(d.codeCell));
  const code = markup && cell.querySelector<HTMLElement>(`:scope > ${markup.code}`);
  return code ?? (cell as HTMLElement);
}

/** File path of a diff container matched by `FILE_CONTAINER_SEL`. */
export function filePathOf(el: Element): string | null {
  return diffMarkupOf(el)?.pathOf(el) ?? null;
}

function sideOf(cell: Element): "L" | "R" {
  return cell.matches(OLD_SIDE_SEL) ? "L" : "R";
}

function ancestorMatching<T extends Element>(node: Node | null, selector: string): T | null {
  let n: Node | null = node;
  while (n && n.nodeType !== 1) n = n.parentNode;
  let el = n as Element | null;
  while (el) {
    if (el.matches?.(selector)) return el as T;
    el = el.parentElement;
  }
  return null;
}

/** Walk every visible diff row and yield `{file, line, row}` for each. */
export function enumerateDiffLines(root: ParentNode = globalThis.document): ResolvedLine[] {
  const out: ResolvedLine[] = [];
  const files = root.querySelectorAll<HTMLElement>(FILE_CONTAINER_SEL);
  for (const fileEl of Array.from(files)) {
    const file = filePathOf(fileEl);
    if (!file) continue;
    const rows = fileEl.querySelectorAll<HTMLTableRowElement>("tr");
    for (const row of Array.from(rows)) {
      // The relevant cell — last numeric one in the row is the "right side" /
      // unified line. We accept either.
      const numCells = row.querySelectorAll<HTMLTableCellElement>(NUM_CELL_SEL);
      let line: number | null = null;
      let side: "L" | "R" | undefined;
      for (const cell of Array.from(numCells)) {
        const v = cell.getAttribute("data-line-number") ?? cell.textContent?.trim() ?? "";
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) {
          line = n;
          side = sideOf(cell);
        }
      }
      if (line !== null) {
        out.push({ file, line, row, side });
      }
    }
  }
  return out;
}

/**
 * Identify the file and line for a given DOM node — useful when a user clicks
 * something inside a diff row.
 */
export function hitTestLine(node: Node | null): DiffLineRef | null {
  if (!node) return null;
  const row = ancestorMatching<HTMLTableRowElement>(node, "tr");
  if (!row) return null;
  const fileEl = ancestorMatching<HTMLElement>(row, FILE_CONTAINER_SEL);
  const file = fileEl ? filePathOf(fileEl) : null;
  if (!file) return null;
  // Where the clicked cell itself carries the line number (code cells do on
  // the React page), honour the side the user actually clicked. Otherwise
  // fall back to the row's last numbered cell: an unchanged line has an old
  // and a new number, and the new one is the PR's.
  const own = ancestorMatching<HTMLTableCellElement>(node, "td[data-line-number]");
  const cells = own && own.closest("tr") === row ? [own] : [];
  cells.push(...Array.from(row.querySelectorAll<HTMLTableCellElement>(NUM_CELL_SEL)).reverse());
  for (const cell of cells) {
    const v = cell.getAttribute("data-line-number") ?? cell.textContent?.trim() ?? "";
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      return { file, line: n, side: sideOf(cell) };
    }
  }
  return null;
}

/** The rendered diff container for `file`, if GitHub has mounted it. */
export function fileContainer(file: string, root: ParentNode = globalThis.document): HTMLElement | null {
  return (
    Array.from(root.querySelectorAll<HTMLElement>(FILE_CONTAINER_SEL)).find(
      (el) => filePathOf(el) === file,
    ) ?? null
  );
}

/**
 * Make GitHub draw `file`'s diff. A layout may leave files away from the
 * viewport undrawn, so effects targeting them fail with `file_not_in_view`.
 * Asks each layout to reveal the file, then waits for its rows. Resolves
 * `true` when they exist.
 */
export async function ensureFileRendered(
  file: string,
  root: Document = globalThis.document,
): Promise<boolean> {
  if (fileContainer(file, root)) return true;
  // ponytail: this moves the reviewer's viewport to the file; acceptable for a
  // companion that is about to point at it anyway.
  if (!DIFFS.some((d) => d.reveal?.(file, root))) return false;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    if (fileContainer(file, root)) return true;
  }
  return false;
}

/** The row's code cell on `side`, in a layout that tells them apart. */
function codeCellOn(row: Element, side: "left" | "right"): HTMLElement | null {
  for (const d of DIFFS) {
    if (!d.codeCellOn) continue;
    const cell = row.querySelector<HTMLElement>(`:is(${d.codeCell})${d.codeCellOn(side)}`);
    if (cell) return cell;
  }
  return null;
}

/** The code text of `file`'s lines `start..=end` as rendered in the diff,
 *  without our caption chips; undefined when nothing is rendered. Capped so a
 *  huge drag never bloats the question payload. */
export function textOfLines(
  file: string,
  start: number,
  end: number,
  root: ParentNode = globalThis.document,
  side?: "left" | "right",
): string | undefined {
  const out: string[] = [];
  for (let l = start; l <= Math.min(end, start + 120); l++) {
    // The side matters for the row too: a deleted and an added line can carry
    // the same number, in different rows.
    const row = findRow(file, l, root, side && (side === "left" ? "L" : "R"));
    // And one row can hold both, where the first match would be the deleted.
    const cell = (side && row && codeCellOn(row, side)) || row?.querySelector<HTMLElement>(CODE_CELL_SEL);
    if (!cell) continue;
    const clone = codeOf(cell).cloneNode(true) as HTMLElement;
    clone.querySelectorAll(".libre-cr-label").forEach((c) => c.remove());
    out.push(clone.textContent ?? "");
  }
  if (out.length === 0) return undefined;
  const text = out.join("\n");
  return text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
}

/**
 * Scroll `el` into view and make sure it stayed there. A `smooth` scroll is
 * cancelled by any other scroll or layout shift, and GitHub's virtualized diff
 * shifts layout as rows mount — so scroll instantly, then re-check the
 * element's position a few times and re-scroll if it moved.
 */
export async function scrollIntoViewSettled(
  el: Element,
  block: ScrollLogicalPosition = "center",
): Promise<void> {
  if (typeof el.scrollIntoView !== "function") return; // jsdom
  const win = el.ownerDocument.defaultView;
  for (let attempt = 0; attempt < 4; attempt++) {
    el.scrollIntoView({ behavior: "auto", block });
    await new Promise((r) => setTimeout(r, 150));
    const rect = el.getBoundingClientRect();
    const vh = win?.innerHeight ?? 0;
    if (!vh || (rect.top >= 0 && rect.bottom <= vh)) return;
  }
}

/**
 * The `<tr>`s for every line in `start..=end`, as a line → row map.
 *
 * One container resolve and one scan for the whole range: calling `findRow`
 * per line re-ran a document-wide `querySelectorAll` (plus an `Array.from`
 * and a `filePathOf` map) for every line, so a wide highlight was O(range ×
 * document) synchronous DOM work — enough to hang or kill the tab on a large
 * PR. Lines with no rendered row are simply absent from the map.
 */
export function findRows(
  file: string,
  start: number,
  end: number,
  root: ParentNode = globalThis.document,
): Map<number, HTMLTableRowElement> {
  const out = new Map<number, HTMLTableRowElement>();
  const fileEl = fileContainer(file, root);
  if (!fileEl) return out;
  for (const cell of Array.from(
    fileEl.querySelectorAll<HTMLTableCellElement>("td[data-line-number]"),
  )) {
    if (!cell.matches(NUM_CELL_SEL)) continue;
    const line = Number(cell.getAttribute("data-line-number"));
    if (!Number.isFinite(line) || line < start || line > end) continue;
    const row = cell.closest("tr");
    if (!row) continue;
    // Prefer the right/new side when both sides carry the number (context rows).
    const existing = out.get(line);
    if (existing && sideOf(cell) !== "R") continue;
    out.set(line, row);
  }
  return out;
}

/** Locate the `<tr>` for a given (file, line), on one side when `side` is
 *  given. Without it, the right/new side wins when both carry the number. */
export function findRow(
  file: string,
  line: number,
  root: ParentNode = globalThis.document,
  side?: "L" | "R",
): HTMLTableRowElement | null {
  const fileEl = fileContainer(file, root);
  if (!fileEl) return null;
  const cells = Array.from(
    fileEl.querySelectorAll<HTMLTableCellElement>(`td[data-line-number="${line}"]`),
  ).filter((c) => c.matches(NUM_CELL_SEL));
  const cell = side
    ? cells.find((c) => sideOf(c) === side)
    : (cells.find((c) => sideOf(c) === "R") ?? cells[0]);
  return cell?.closest("tr") ?? null;
}

/** Regex-pick the identifier under a `(line, column)` for symbol selection. */
export function pickIdentifier(text: string, column: number): string | null {
  if (column < 0 || column >= text.length) return null;
  const re = /[A-Za-z_$][\w$]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    if (column >= start && column <= end) return m[0];
    if (start > column) break;
  }
  return null;
}
