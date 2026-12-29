// Observes diff line-number clicks and maintains a current `Selection`.

import { useEffect, useRef } from "react";
import type { Selection } from "../utils/selection";
import {
  CODE_CELL_SEL,
  FILE_CONTAINER_SEL,
  NUM_CELL_SEL,
  codeOf,
  hitTestLine,
  pickIdentifier,
  textOfLines,
} from "../utils/github/diff";
import { THREAD_SEL } from "../utils/github/comments";
import {
  installCommentAffordance,
  watchGithubLineSelection,
} from "../utils/github/gh-selection";

export interface SelectionLayerProps {
  onSelect: (sel: Selection | null) => void;
  enabled?: boolean;
}

/** Which character of the line was clicked. Past its end this is the text's
 *  length, which names no identifier. */
function columnAt(code: Element, ev: MouseEvent): number {
  const doc = code.ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const pos = doc.caretPositionFromPoint?.(ev.clientX, ev.clientY);
  // Chrome before 128 has only the older call.
  const range = pos ? null : doc.caretRangeFromPoint?.(ev.clientX, ev.clientY);
  const node = pos?.offsetNode ?? range?.startContainer;
  if (!node) return 0;
  if (!code.contains(node)) return code.textContent?.length ?? 0;
  const before = doc.createRange();
  before.selectNodeContents(code);
  before.setEnd(node, pos?.offset ?? range?.startOffset ?? 0);
  const column = before.toString().length;
  // The right half of the last character and the space after the line both
  // give the end of the text; only the first is on a word.
  if (column > 0 && column === code.textContent?.length && node.nodeType === Node.TEXT_NODE) {
    before.setStart(node, Math.max(0, before.endOffset - 1));
    if (ev.clientX <= before.getBoundingClientRect().right) return column - 1;
  }
  return column;
}

export function SelectionLayer({ onSelect, enabled = true }: SelectionLayerProps) {
  // The handler is read through a ref so this effect depends on `enabled`
  // alone. Depending on the callback's identity made a caller that builds it
  // inline — the normal way to write one — re-attach these document listeners
  // on every render; `watchGithubLineSelection` re-reads the URL hash when it
  // attaches, which emitted the same selection again, which re-rendered. That
  // loop ran until Chrome killed the tab.
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    const onSelect = (sel: Selection | null) => onSelectRef.current(sel);
    if (!enabled) return;
    const click = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      // I14: although this listener is document-wide (capture), only clicks
      // that land on diff-table cells inside a per-file diff container (either
      // GitHub DOM — see `utils/github/selectors.ts`) may mutate the
      // selection. Never hijack links, buttons or GitHub's own interactive
      // affordances inside a diff row.
      let el: Element | null = target instanceof Element ? target : null;
      if (!el && target) el = target.parentElement;
      if (!el) return;
      if (el.closest("a, button, input, select, textarea, summary, [role='button']")) return;
      if (!el.closest(FILE_CONTAINER_SEL)) return;
      if (!el.closest(`${NUM_CELL_SEL}, ${CODE_CELL_SEL}`)) return;
      // The React UI renders review threads inside the code cell; clicking in
      // one is not clicking the line. They have their own control.
      if (el.closest(THREAD_SEL)) return;
      const hit = hitTestLine(target);
      if (!hit) return;
      // Which side of a split/replacement row the click landed on — text
      // extraction must quote that side, not the row's first code cell.
      const side = hit.side === "L" ? "left" : "right";
      // Cmd-click → symbol; shift-click → range start/end; plain click → line.
      if (ev.metaKey || ev.ctrlKey) {
        // Try to pick the identifier from the line text — from the *clicked*
        // code cell when there is one (a React replacement row has a left and
        // a right code cell; the row's first match would read deleted text).
        const td =
          el.closest(CODE_CELL_SEL) ??
          (target as Element | null)?.closest?.("tr")?.querySelector?.(CODE_CELL_SEL);
        if (td) {
          const code = codeOf(td);
          const text = code.textContent ?? "";
          const col = columnAt(code, ev);
          const ident = pickIdentifier(text, col);
          if (ident) {
            onSelect({
              kind: "symbol",
              file: hit.file,
              line: hit.line,
              column: col,
              identifier: ident,
              text: textOfLines(hit.file, hit.line, hit.line, document, side),
            });
            return;
          }
        }
      }
      // Shift-click is GitHub's range gesture; the hash watcher below turns
      // it into a real range — a local {n,n} pseudo-range would overwrite it.
      if (ev.shiftKey) return;
      onSelect({
        kind: "line",
        file: hit.file,
        line: hit.line,
        text: textOfLines(hit.file, hit.line, hit.line, document, side),
      });
    };
    document.addEventListener("click", click, true);
    // GitHub's own gesture: line-number click = one line, shift-click = a
    // range, both published through the URL hash. Riding it gives multi-line
    // selection for free, with GitHub's native row highlight as feedback.
    const unwatch = watchGithubLineSelection(onSelect);
    // Review threads get their own gesture: a hover affordance, not a click —
    // their bodies are interactive (links, Reply, Resolve).
    const uninstall = installCommentAffordance(onSelect);
    return () => {
      document.removeEventListener("click", click, true);
      unwatch();
      uninstall();
    };
  }, [enabled]);
  return null;
}
