import { FileCodeIcon, MessageSquareTextIcon, XIcon } from "lucide-react";
import { cn } from "cn";

import type { Selection } from "../utils/selection";
import { selectionLabel } from "../utils/selection";

/** The code a message is about. */
export function SelectionChip({
  selection,
  onClear,
  className,
}: {
  selection: Selection;
  onClear?: () => void;
  className?: string;
}) {
  const label = selectionLabel(selection);
  const code =
    selection.kind === "comment" ? selection.comments[0]?.body : selection.text;
  // The folder gives way first; the name and the line stay readable.
  const nameAt = selection.file.lastIndexOf("/") + 1;
  const Icon = selection.kind === "comment" ? MessageSquareTextIcon : FileCodeIcon;
  return (
    <span
      title={code ? `${label}\n\n${code}` : label}
      data-testid="selection"
      className={cn(
        "inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md border bg-background px-1.5 font-mono text-xs text-foreground",
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="flex min-w-0">
        <span className="truncate text-muted-foreground">{label.slice(0, nameAt)}</span>
        <span className="max-w-60 shrink-0 truncate">{label.slice(nameAt)}</span>
      </span>
      {onClear ? (
        <button
          type="button"
          onClick={onClear}
          aria-label="clear selection"
          className="-mr-0.5 rounded-sm p-0.5 text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-3" />
        </button>
      ) : null}
    </span>
  );
}
