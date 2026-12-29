import { useState } from "react";
import { ArrowUpIcon, SquareIcon, StickyNoteIcon } from "lucide-react";

import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import type { VerbDescriptor } from "../utils/daemon/frames";
import type { Selection } from "../utils/selection";
import { selectionSatisfies } from "../utils/selection";
import { SelectionChip } from "./SelectionChip";

const NEEDS: Record<VerbDescriptor["required_selection"], string> = {
  any: "",
  file: "Select a line first",
  range: "Select a range of lines first",
  symbol: "Cmd/Ctrl-click a name in the diff first",
};

export function Composer({
  verbs,
  selection,
  answering,
  onClearSelection,
  onSend,
  onStop,
  onAddNote,
}: {
  verbs: VerbDescriptor[];
  selection: Selection | null;
  answering: boolean;
  onClearSelection: () => void;
  onSend: (text: string, action?: string) => void;
  onStop: () => void;
  onAddNote: (text: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const text = draft.trim();
  const submit = (how: (text: string) => void) => {
    if (!text) return;
    setDraft("");
    how(text);
  };
  // The draft can be written, not sent, while an answer comes in.
  const send = () => {
    if (!answering) submit(onSend);
  };
  return (
    <div className="flex flex-col gap-2 px-3 pt-1 pb-3">
      <div className="flex min-h-6 flex-wrap gap-1.5" data-testid="verbs">
        {verbs.map((v) => {
          const enabled = selectionSatisfies(v.required_selection, selection);
          return (
            <Button
              key={v.id}
              type="button"
              variant="outline"
              size="xs"
              className="animate-in rounded-full px-2.5 font-normal duration-300 fade-in-0"
              disabled={!enabled || answering}
              title={enabled ? v.description : NEEDS[v.required_selection]}
              onClick={() => onSend(v.label, v.id)}
            >
              {v.label}
            </Button>
          );
        })}
      </div>
      <InputGroup className="rounded-2xl bg-background shadow-xs">
        {selection ? (
          <InputGroupAddon align="block-start" className="animate-in duration-200 fade-in-0">
            <SelectionChip selection={selection} onClear={onClearSelection} />
          </InputGroupAddon>
        ) : null}
        <InputGroupTextarea
          value={draft}
          rows={1}
          aria-label="Message"
          placeholder={selection ? "Ask about this code…" : "Ask about this pull request…"}
          className="max-h-48 min-h-10 scrollbar-thin px-3 pt-2.5 pb-1"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // Enter that confirms an IME composition is not a send.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <InputGroupAddon align="block-end" className="pt-0">
          <InputGroupButton
            className="text-muted-foreground"
            disabled={!text}
            title="Keep this text as a note for your review. It isn't sent to the assistant."
            onClick={() => submit(onAddNote)}
          >
            <StickyNoteIcon /> Add note
          </InputGroupButton>
          {answering ? (
            <IconButton
              key="stop"
              label="Stop"
              variant="default"
              className="ml-auto animate-in rounded-full duration-200 zoom-in-75"
              onClick={onStop}
            >
              <SquareIcon className="size-3 fill-current" />
            </IconButton>
          ) : (
            <IconButton
              key="send"
              label="Send"
              variant="default"
              className="ml-auto animate-in rounded-full duration-200 zoom-in-75"
              disabled={!text}
              onClick={send}
            >
              <ArrowUpIcon />
            </IconButton>
          )}
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}
