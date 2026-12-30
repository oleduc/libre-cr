import { useState } from "react";
import { ArrowUpIcon, SquareIcon, StickyNoteIcon, ZapIcon } from "lucide-react";
import { cn } from "cn";

import { IconButton } from "@/components/IconButton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
    <div className="px-3 pt-1 pb-3">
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
        <InputGroupAddon align="block-end" className="gap-0.5 pt-0">
          <DropdownMenu>
            <InputGroupButton
              className="text-muted-foreground"
              disabled={answering || verbs.length === 0}
              title="Ready-made questions"
              data-testid="open-actions"
              render={<DropdownMenuTrigger />}
            >
              <ZapIcon /> Actions
            </InputGroupButton>
            <DropdownMenuContent side="top" sideOffset={8} className="w-72">
              {verbs.map((v) => {
                const enabled = selectionSatisfies(v.required_selection, selection);
                return (
                  <DropdownMenuItem
                    key={v.id}
                    disabled={!enabled}
                    className="flex-col items-start gap-0 px-2 py-1.5 data-disabled:opacity-100"
                    onClick={() => onSend(v.label, v.id)}
                  >
                    <span className={cn("font-medium", !enabled && "opacity-50")}>{v.label}</span>
                    <span className="text-xs leading-snug text-muted-foreground">
                      {enabled ? v.description : NEEDS[v.required_selection]}
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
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
