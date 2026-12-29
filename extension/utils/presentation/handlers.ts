// Presentation tool handlers. Per `09-presentation-tools.md`.
//
// All effects are tagged with `data-libre-cr-effect-id` and `data-libre-cr-tag`
// for scoped removal. Annotation text uses `textContent`, never `innerHTML`.

import {
  CODE_CELL_SEL,
  codeOf,
  ensureFileRendered,
  fileContainer,
  findRow,
  findRows,
  scrollIntoViewSettled,
} from "../github/diff";

export type PresentationColor = "red" | "yellow" | "green" | "blue" | "purple";
export type PresentationSeverity = "info" | "suggestion" | "warning" | "critical";
export type PresentationScope = "all" | "highlights" | "annotations";

export type PresentationResult =
  | { ok: true; effect_id: string; note?: string }
  | { ok: false; error: string; message?: string };

export interface PresentationContext {
  /** Auto-increment counter for fresh effect_ids in this session. */
  nextEffectId: () => string;
  /** Document root we apply to — overridable for tests. */
  root: Document;
  /** Whether `open_link` to a new tab is allowed (default: true). */
  allowOpenLinkTab: boolean;
  /** Whether `open_link` to embedded panel is allowed (default: false). */
  allowOpenLinkPanel: boolean;
}

export function makeContext(overrides: Partial<PresentationContext> = {}): PresentationContext {
  let n = 0;
  return {
    nextEffectId: () => `e_${++n}`,
    root: overrides.root ?? globalThis.document,
    allowOpenLinkTab: overrides.allowOpenLinkTab ?? true,
    allowOpenLinkPanel: overrides.allowOpenLinkPanel ?? false,
    ...overrides,
  };
}

/**
 * Most lines one `highlight_lines` call may paint. A caption is meant to mark
 * the specific lines an answer talks about; a model asking for a whole class
 * (a 479-line span crashed a tab during manual testing) gets the head of the
 * range and is told it was clamped, rather than the page being frozen while
 * hundreds of rows are mutated under React.
 */
export const MAX_HIGHLIGHT_LINES = 80;

const VALID_COLORS: PresentationColor[] = ["red", "yellow", "green", "blue", "purple"];
const VALID_SEVERITIES: PresentationSeverity[] = [
  "info",
  "suggestion",
  "warning",
  "critical",
];

function colorClass(color: PresentationColor): string {
  return `libre-cr-hl-${color}`;
}

function severityClass(sev: PresentationSeverity): string {
  return `libre-cr-sev-${sev}`;
}

/**
 * highlight_lines — overlay a colored background on a range of diff lines.
 */
export function highlightLines(
  ctx: PresentationContext,
  input: {
    file: string;
    start_line: number;
    end_line?: number;
    color?: PresentationColor;
    label?: string;
    /** The model's explanation for this part; shown in the tour widget. */
    detail?: string;
  },
): PresentationResult {
  if (!input?.file || typeof input.start_line !== "number") {
    return { ok: false, error: "validation_failed", message: "missing file/start_line" };
  }
  const start = input.start_line;
  const requestedEnd = Math.max(input.end_line ?? input.start_line, start);
  const end = Math.min(requestedEnd, start + MAX_HIGHLIGHT_LINES - 1);
  const clamped = end < requestedEnd;
  const color: PresentationColor = VALID_COLORS.includes(input.color as PresentationColor)
    ? (input.color as PresentationColor)
    : "blue";
  const effectId = ctx.nextEffectId();
  let applied = 0;
  // One DOM scan for the whole range (see findRows): the per-line lookup this
  // replaces was what made a wide highlight freeze the page.
  const rows = findRows(input.file, start, end, ctx.root);
  for (let l = start; l <= end; l++) {
    const row = rows.get(l);
    if (!row) continue;
    // Attributes, not classes: GitHub's React rewrites `className` on hover /
    // selection re-renders and would wipe a class; unknown `data-*` survive.
    row.classList.add("libre-cr-effect", colorClass(color));
    row.setAttribute("data-libre-cr-effect-id", effectId);
    row.setAttribute("data-libre-cr-tag", "highlight");
    row.setAttribute("data-libre-cr-color", color);
    if (input.label) {
      row.setAttribute("title", input.label);
      // Caption chip at the right end of the range's first code line, so the
      // reviewer can tie the highlight to the answer without hovering.
      if (applied === 0) {
        const cell = row.querySelector<HTMLElement>(CODE_CELL_SEL);
        if (cell && !cell.querySelector(".libre-cr-label")) {
          const chip = ctx.root.createElement("span");
          chip.className = "libre-cr-label";
          chip.textContent = input.label; // never innerHTML
          // Before the code: it floats right, and after the code's block it
          // would drop to a line of its own.
          const code = codeOf(cell);
          if (code === cell) cell.appendChild(chip);
          else code.before(chip);
        }
      }
    }
    applied++;
  }
  if (applied === 0) {
    return { ok: false, error: "file_not_in_view", message: `no rows for ${input.file}:${start}` };
  }
  if (clamped) {
    return {
      ok: true,
      effect_id: effectId,
      note:
        `range clamped to ${start}-${end} (${MAX_HIGHLIGHT_LINES} lines max); ` +
        "highlight the specific lines you are describing, not a whole class or file",
    };
  }
  return { ok: true, effect_id: effectId };
}

/** annotate_line — inject a row under the target line with summary text. */
export function annotateLine(
  ctx: PresentationContext,
  input: {
    file: string;
    line: number;
    summary: string;
    detail?: string;
    severity?: PresentationSeverity;
  },
): PresentationResult {
  if (!input?.file || typeof input.line !== "number" || !input.summary) {
    return { ok: false, error: "validation_failed" };
  }
  const sev: PresentationSeverity = VALID_SEVERITIES.includes(input.severity as PresentationSeverity)
    ? (input.severity as PresentationSeverity)
    : "info";
  const row = findRow(input.file, input.line, ctx.root);
  if (!row) return { ok: false, error: "file_not_in_view" };
  const effectId = ctx.nextEffectId();
  const tr = ctx.root.createElement("tr");
  tr.setAttribute("data-libre-cr-effect-id", effectId);
  tr.setAttribute("data-libre-cr-tag", "annotation");
  tr.classList.add("libre-cr-effect", "libre-cr-annotation", severityClass(sev));
  const td = ctx.root.createElement("td");
  td.colSpan = 99;
  td.classList.add("libre-cr-annotation-cell");
  const strong = ctx.root.createElement("strong");
  strong.textContent = input.summary; // never innerHTML
  td.appendChild(strong);
  if (input.detail) {
    td.appendChild(ctx.root.createElement("br"));
    const span = ctx.root.createElement("span");
    span.textContent = input.detail; // never innerHTML
    td.appendChild(span);
  }
  tr.appendChild(td);
  row.parentNode?.insertBefore(tr, row.nextSibling);
  return { ok: true, effect_id: effectId };
}

/** Rows flashing now, with the timer that ends each flash. */
const flashes = new WeakMap<Element, ReturnType<typeof setTimeout>>();

/** scroll_to — scroll to the row + brief flash highlight. */
export function scrollTo(
  ctx: PresentationContext,
  input: { file: string; line?: number },
  opts: { scroll?: boolean } = {},
): PresentationResult {
  if (!input?.file) return { ok: false, error: "validation_failed" };
  const mayScroll = opts.scroll !== false;
  if (typeof input.line !== "number") {
    // No line: bring the file itself into view (line 1 is rarely in a hunk).
    const container = fileContainer(input.file, ctx.root);
    if (!container) return { ok: false, error: "file_not_in_view", message: `no diff rendered for ${input.file}` };
    if (mayScroll) void scrollIntoViewSettled(container, "start");
    return { ok: true, effect_id: ctx.nextEffectId() };
  }
  const row = findRow(input.file, input.line, ctx.root);
  if (!row) return { ok: false, error: "file_not_in_view", message: `no row ${input.file}:${input.line}` };
  if (mayScroll) void scrollIntoViewSettled(row, "center");
  const effectId = ctx.nextEffectId();
  // Its own attribute: the row may already be highlighted, and overwriting
  // that tag would strip the highlight's colour and its caption's style.
  clearTimeout(flashes.get(row));
  row.removeAttribute("data-libre-cr-flash");
  void row.offsetWidth; // so a second flash starts over
  row.setAttribute("data-libre-cr-flash", "");
  flashes.set(row, setTimeout(() => row.removeAttribute("data-libre-cr-flash"), 1400));
  return { ok: true, effect_id: effectId };
}

/** open_link — validate + open. */
export function openLink(
  ctx: PresentationContext,
  input: { url: string; target?: "tab" | "panel" },
): PresentationResult {
  if (!input?.url || typeof input.url !== "string") {
    return { ok: false, error: "url_rejected", message: "missing url" };
  }
  if (!isSafeUrl(input.url)) {
    return { ok: false, error: "url_rejected", message: "scheme not allowed" };
  }
  const target = input.target ?? "tab";
  if (target === "panel" && !ctx.allowOpenLinkPanel) {
    return { ok: false, error: "url_rejected", message: "panel target disabled" };
  }
  if (target === "tab" && !ctx.allowOpenLinkTab) {
    return { ok: false, error: "url_rejected", message: "tab target disabled" };
  }
  const effectId = ctx.nextEffectId();
  if (target === "tab") {
    try {
      (globalThis as unknown as { window?: Window }).window?.open?.(input.url, "_blank");
    } catch {
      // ignore
    }
  }
  return { ok: true, effect_id: effectId };
}

/** clear_presentation — remove tagged elements by scope. */
export function clearPresentation(
  ctx: PresentationContext,
  scope: PresentationScope = "all",
): PresentationResult {
  const tagsToClear: string[] =
    scope === "highlights"
      ? ["highlight"]
      : scope === "annotations"
        ? ["annotation"]
        : ["highlight", "annotation"];
  let count = 0;
  for (const tag of tagsToClear) {
    const els = ctx.root.querySelectorAll<HTMLElement>(`[data-libre-cr-tag="${tag}"]`);
    for (const el of Array.from(els)) {
      if (tag === "annotation") {
        // Annotation rows are elements *we* inserted — removal is correct.
        el.parentNode?.removeChild(el);
      } else {
        // Highlights sit on GitHub's own rows: only strip the markers and
        // classes, never remove the row.
        el.removeAttribute("data-libre-cr-effect-id");
        el.removeAttribute("data-libre-cr-tag");
        el.removeAttribute("data-libre-cr-color");
        el.removeAttribute("title");
        el.querySelectorAll(".libre-cr-label").forEach((c) => c.remove());
        el.classList.remove(
          "libre-cr-effect",
          ...Array.from(el.classList).filter((c) => c.startsWith("libre-cr-hl-")),
        );
      }
      count++;
    }
  }
  return { ok: true, effect_id: `cleared:${count}` };
}

export function isSafeUrl(u: string): boolean {
  if (u.startsWith("/")) return !u.startsWith("//"); // relative GitHub paths
  try {
    const parsed = new URL(u);
    return parsed.protocol === "https:" || parsed.protocol === "http:" && parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

/** Single dispatch entry point. */
export async function dispatchPresentationCall(
  ctx: PresentationContext,
  tool: string,
  input: Record<string, unknown>,
  opts: { scroll?: boolean } = {},
): Promise<PresentationResult> {
  // GitHub virtualizes the diff; give the target file a chance to mount first.
  if (
    typeof input?.file === "string" &&
    (tool === "highlight_lines" || tool === "annotate_line" || tool === "scroll_to")
  ) {
    await ensureFileRendered(input.file, ctx.root);
  }
  switch (tool) {
    case "highlight_lines":
      return highlightLines(ctx, input as Parameters<typeof highlightLines>[1]);
    case "annotate_line":
      return annotateLine(ctx, input as Parameters<typeof annotateLine>[1]);
    case "scroll_to":
      return scrollTo(ctx, input as Parameters<typeof scrollTo>[1], opts);
    case "open_link":
      return openLink(ctx, input as Parameters<typeof openLink>[1]);
    case "clear_presentation":
      return clearPresentation(
        ctx,
        (input?.scope as PresentationScope | undefined) ?? "all",
      );
    default:
      return { ok: false, error: "unknown_tool", message: tool };
  }
}
