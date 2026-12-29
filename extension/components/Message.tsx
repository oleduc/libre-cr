import { type ReactNode, memo, useEffect, useState } from "react";
import {
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  HighlighterIcon,
  StickyNoteIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { cn } from "cn";

import { IconButton } from "@/components/IconButton";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Marker, MarkerContent } from "@/components/ui/marker";
import { Message as MessageRow, MessageContent } from "@/components/ui/message";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import {
  type LiveToolPart,
  type Message,
  type NoteSeverity,
  type PresentationStep,
  messageSelection,
  messageText,
  placedSteps,
  toolParts,
} from "../utils/chat";
import { copyToClipboard } from "../utils/clipboard";
import { useSmoothText } from "../utils/smooth-text";
import { Markdown } from "./Markdown";
import { type NoteActions, NoteEditor, NoteView } from "./Note";
import { SelectionChip } from "./SelectionChip";
import { ToolActivity, Working } from "./ToolActivity";

export interface MessageViewProps extends NoteActions {
  message: Message;
  /** The newest message. Its actions show without pointing at it. */
  last?: boolean;
  onSaveAsNote?: (
    sourceMessageId: string,
    text: string,
    severity: NoteSeverity,
  ) => Promise<void> | void;
  /** Whether the diff is currently showing *this* answer's effects. Only one
   *  answer's are ever on the page: every path clears before it paints, and
   *  this is how the panel says which one won. */
  presentationActive?: boolean;
  /** Put this answer's effects back on the diff. Resolves with how many of its
   *  calls actually landed, since the diff may have moved on. */
  onShowPresentation?: (
    messageKey: string,
    steps: PresentationStep[],
  ) => Promise<{ applied: number; total: number }> | void;
}

// Only the answer being written changes from one frame to the next.
export const MessageView = memo(function MessageView(props: MessageViewProps) {
  switch (props.message.role) {
    case "user":
      return <UserMessage message={props.message} />;
    case "assistant":
      return <Answer {...props} />;
    case "note":
      return <NoteView {...props} />;
  }
});

function UserMessage({ message }: { message: Message }) {
  const selection = messageSelection(message);
  return (
    <MessageRow align="end" data-testid="user-message">
      <MessageContent className="gap-1.5">
        {selection ? <SelectionChip selection={selection} className="max-w-[85%] self-end" /> : null}
        <Bubble variant="muted" align="end" className="max-w-[85%]">
          <BubbleContent className="rounded-2xl rounded-br-md whitespace-pre-wrap">
            {messageText(message)}
          </BubbleContent>
        </Bubble>
      </MessageContent>
    </MessageRow>
  );
}

/** An answer's parts in order, with tool calls in a row taken together. */
function answerBlocks(message: Message): (string | LiveToolPart[])[] {
  const blocks: (string | LiveToolPart[])[] = [];
  for (const part of message.parts) {
    if (part.type === "text") {
      if (part.text.trim()) blocks.push(part.text);
    } else if (part.type === "tool") {
      const last = blocks.at(-1);
      if (Array.isArray(last)) last.push(part);
      else blocks.push([part]);
    }
  }
  return blocks;
}

function AnswerText({ text, live }: { text: string; live: boolean }) {
  return <Markdown text={useSmoothText(text, live)} />;
}

function Answer({
  message,
  last = false,
  onSaveAsNote,
  onShowPresentation,
  presentationActive = false,
}: MessageViewProps) {
  const streaming = message.status === "streaming";
  const blocks = answerBlocks(message);
  const text = messageText(message);
  const steps = placedSteps(message);
  // Truncated tool results mean the model answered from less than it asked
  // for, so the reviewer has to be told rather than left guessing.
  const truncated = toolParts(message).flatMap((t) => t.truncated_from ?? []);
  return (
    <MessageRow data-testid="answer" data-status={message.status}>
      <MessageContent>
        {blocks.map((block, i) =>
          typeof block === "string" ? (
            <AnswerText key={i} text={block} live={streaming} />
          ) : (
            <ToolActivity
              key={i}
              calls={block}
              working={streaming && i === blocks.length - 1}
            />
          ),
        )}
        {streaming && blocks.length === 0 ? (
          <Marker className="text-[0.8125rem]">
            <MarkerContent>
              <Working />
            </MarkerContent>
          </Marker>
        ) : null}
        {message.status === "stopped" ? (
          <Marker variant="separator" className="animate-in text-xs fade-in-0">
            <MarkerContent>Stopped</MarkerContent>
          </Marker>
        ) : null}
        {message.error ? (
          <Callout icon={<CircleAlertIcon />} className="border-destructive/40 text-destructive">
            {message.error}
          </Callout>
        ) : null}
        {truncated.length > 0 ? (
          <Callout
            icon={<TriangleAlertIcon />}
            className="border-attention/40 text-attention"
            data-testid="truncation-notice"
          >
            {truncated.length} tool result{truncated.length === 1 ? "" : "s"} hit the context limits
            and {truncated.length === 1 ? "was" : "were"} shortened (largest:{" "}
            {Math.max(...truncated).toLocaleString()} chars) — this answer may be missing detail.
            Raise the caps in the daemon's config page (the popup's "Configure daemon" link), under
            Context limits.
          </Callout>
        ) : null}
        {!streaming && text ? (
          <div
            className={cn(
              "-ml-1.5 flex h-7 items-center gap-0.5 text-muted-foreground transition-opacity duration-200",
              last || presentationActive
                ? "animate-in fade-in-0"
                : "opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100 has-aria-expanded:opacity-100",
            )}
          >
            <CopyButton text={text} />
            {onSaveAsNote ? (
              <SaveAsNote text={text} onSave={(t, s) => onSaveAsNote(message.id, t, s)} />
            ) : null}
            {steps.length > 0 ? (
              <ShowOnDiff
                count={steps.length}
                active={presentationActive}
                onShow={() => onShowPresentation?.(message.key, steps)}
              />
            ) : null}
          </div>
        ) : null}
      </MessageContent>
    </MessageRow>
  );
}

export function Callout({
  icon,
  className,
  children,
  ...props
}: {
  icon: ReactNode;
  className?: string;
  children: ReactNode;
  "data-testid"?: string;
}) {
  return (
    <div
      className={cn(
        "flex animate-in gap-2 rounded-lg border px-3 py-2 text-[0.8125rem] leading-relaxed duration-300 fade-in-0 slide-in-from-bottom-1 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0",
        className,
      )}
      {...props}
    >
      {icon}
      <div className="min-w-0 flex-1 wrap-break-word">{children}</div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <IconButton
      label={copied ? "Copied" : "Copy"}
      data-testid="copy-answer"
      onClick={() => void copyToClipboard(text).then(setCopied)}
    >
      {copied ? (
        <CheckIcon key="check" className="animate-in duration-200 zoom-in-50" />
      ) : (
        <CopyIcon key="copy" className="animate-in duration-200 zoom-in-50" />
      )}
    </IconButton>
  );
}

function SaveAsNote({
  text,
  onSave,
}: {
  text: string;
  onSave: (text: string, severity: NoteSeverity) => Promise<void> | void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <IconButton label="Save as note" data-testid="save-as-note" render={<PopoverTrigger />}>
        <StickyNoteIcon />
      </IconButton>
      <PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)]">
        <PopoverTitle>Save as note</PopoverTitle>
        <NoteEditor
          name="save"
          text={text}
          onCancel={() => setOpen(false)}
          onSave={async (t, severity) => {
            await onSave(t, severity);
            setOpen(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

function ShowOnDiff({
  count,
  active,
  onShow,
}: {
  count: number;
  active: boolean;
  onShow: () => Promise<{ applied: number; total: number }> | void;
}) {
  const [showing, setShowing] = useState(false);
  const [result, setResult] = useState<{ landed: boolean; text: string } | null>(null);
  const show = () => {
    const replay = onShow();
    if (!replay) return;
    setShowing(true);
    void replay
      .then(({ applied, total }) => {
        // Saying "shown" when a third of it landed is the failure the
        // presentation rules exist to prevent, so partial replays report what
        // the diff could still take.
        setResult({
          landed: applied > 0,
          text: applied === total ? "on the diff" : `${applied} of ${total} shown`,
        });
      })
      .catch(() => setResult({ landed: false, text: "could not be shown" }))
      .finally(() => setShowing(false));
  };
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="show-presentation"
        disabled={showing}
        className={active ? "text-link" : undefined}
        onClick={show}
      >
        {showing ? <Spinner /> : <HighlighterIcon />}
        {active ? "On the diff" : "Show on diff"} ({count})
      </Button>
      {result ? (
        // Another answer may have taken the diff since. What this one reported
        // is then no longer what is on screen, so it is not left standing.
        <span className="truncate text-xs">
          {result.landed && !active ? "replaced by another answer" : result.text}
        </span>
      ) : null}
    </>
  );
}
