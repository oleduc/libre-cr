import { useState } from "react";
import {
  CircleAlertIcon,
  InfoIcon,
  LightbulbIcon,
  type LucideIcon,
  PencilIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { cn } from "cn";

import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { type Message, type NoteSeverity, messageSelection, messageText } from "../utils/chat";
import { Markdown } from "./Markdown";
import { SelectionChip } from "./SelectionChip";

const SEVERITIES: Record<NoteSeverity, { label: string; icon: LucideIcon; color: string }> = {
  info: { label: "Info", icon: InfoIcon, color: "text-link" },
  suggestion: { label: "Suggestion", icon: LightbulbIcon, color: "text-done" },
  warning: { label: "Warning", icon: TriangleAlertIcon, color: "text-attention" },
  critical: { label: "Critical", icon: CircleAlertIcon, color: "text-destructive" },
};

export interface NoteActions {
  onEditNote?: (noteId: string, text: string, severity: NoteSeverity) => Promise<void> | void;
  onDeleteNote?: (noteId: string) => Promise<void> | void;
}

/** A note is the reviewer's own, not part of the exchange, so it looks like a
 *  card and not like a message. */
export function NoteView({
  message,
  onEditNote,
  onDeleteNote,
}: { message: Message } & NoteActions) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const severity = message.severity ?? "info";
  const { label, icon: Icon, color } = SEVERITIES[severity];
  const selection = messageSelection(message);
  const content = messageText(message);
  return (
    <div
      data-testid="note"
      className="group/note flex flex-col gap-1.5 rounded-xl border border-dashed px-3 py-2 text-sm"
    >
      <div className={cn("flex h-6 items-center gap-1.5 text-xs font-medium", color)}>
        <Icon className="size-3.5" aria-label={`severity ${severity}`} />
        Note · {label}
        {message.id && !editing ? (
          <span
            className={cn(
              "ml-auto flex gap-0.5 text-muted-foreground opacity-0 transition-opacity group-focus-within/note:opacity-100 group-hover/note:opacity-100",
              confirming && "opacity-100",
            )}
            onMouseLeave={() => setConfirming(false)}
          >
            <IconButton
              label="Edit note"
              size="icon-xs"
              data-testid="edit-note"
              onClick={() => setEditing(true)}
            >
              <PencilIcon />
            </IconButton>
            {confirming ? (
              <Button
                variant="destructive"
                size="xs"
                className="animate-in fade-in-0 slide-in-from-right-2"
                data-testid="confirm-delete"
                onClick={() => {
                  setConfirming(false);
                  void onDeleteNote?.(message.id);
                }}
              >
                Delete?
              </Button>
            ) : (
              <IconButton
                label="Delete note"
                size="icon-xs"
                data-testid="delete-note"
                onClick={() => setConfirming(true)}
              >
                <Trash2Icon />
              </IconButton>
            )}
          </span>
        ) : null}
      </div>
      {editing ? (
        <NoteEditor
          name="edit"
          text={content}
          severity={severity}
          onCancel={() => setEditing(false)}
          onSave={async (text, s) => {
            await onEditNote?.(message.id, text, s);
            setEditing(false);
          }}
        />
      ) : (
        <>
          <Markdown text={content} />
          {selection ? <SelectionChip selection={selection} className="self-start" /> : null}
        </>
      )}
    </div>
  );
}

/** The text and the severity of a note, being written. */
export function NoteEditor({
  name,
  text: initialText,
  severity: initialSeverity = "info",
  onSave,
  onCancel,
}: {
  name: "edit" | "save";
  text: string;
  severity?: NoteSeverity;
  onSave: (text: string, severity: NoteSeverity) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [severity, setSeverity] = useState(initialSeverity);
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        value={text}
        aria-label="Note"
        className="max-h-60 min-h-20 scrollbar-thin"
        data-testid={`${name}-textarea`}
        onChange={(e) => setText(e.target.value)}
      />
      <div className="flex items-center gap-1.5">
        <NativeSelect
          size="sm"
          className="mr-auto"
          aria-label="Severity"
          value={severity}
          data-testid={`${name}-severity`}
          onChange={(e) => setSeverity(e.target.value as NoteSeverity)}
        >
          {Object.entries(SEVERITIES).map(([value, { label }]) => (
            <NativeSelectOption key={value} value={value}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={!text.trim()}
          data-testid={`${name}-note-confirm`}
          onClick={() => void onSave(text, severity)}
        >
          Save
        </Button>
      </div>
    </div>
  );
}
