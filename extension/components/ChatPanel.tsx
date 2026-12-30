import { type ReactNode, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  CaptionsIcon,
  CircleAlertIcon,
  EllipsisVerticalIcon,
  GitCommitHorizontalIcon,
  HighlighterIcon,
  MessagesSquareIcon,
  RouteIcon,
  ScanTextIcon,
  ShareIcon,
  SettingsIcon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { cn } from "cn";

import { IconButton } from "@/components/IconButton";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { Spinner } from "@/components/ui/spinner";
import type { Message, NoteSeverity } from "../utils/chat";
import type { DaemonClient } from "../utils/daemon/client";
import type { VerbDescriptor } from "../utils/daemon/frames";
import { openSettings } from "../utils/open-settings";
import { getKey, setKey } from "../utils/daemon/storage";
import type { Selection } from "../utils/selection";
import { ClearDialog } from "./ClearDialog";
import { Composer } from "./Composer";
import { ExportDialog } from "./ExportDialog";
import { MessageView } from "./Message";
import { usePortalContainer } from "./portal";
import { TitleBar } from "./Shell";
import { TourWidget } from "./TourWidget";
import { useConversation } from "./use-conversation";
import { usePresentation } from "./use-presentation";

export interface ChatPanelProps {
  client: DaemonClient;
  sessionId: string;
  /** Conversation restored from the daemon (page reload / reopened PR). */
  initialMessages?: Message[];
  prSlug: string;
  selection: Selection | null;
  onClearSelection: () => void;
  /** Closed, the panel is hidden but stays mounted: the conversation goes on. */
  open?: boolean;
  onClose: () => void;
  warnings?: string[];
  /** Re-run the scrape and the session setup. The page is not always finished
   *  when the panel loads, and a scrape that read it too early — or read a
   *  view whose markup we do not support — leaves the session without the
   *  fields the daemon needs. */
  onRescan?: () => Promise<void> | void;
  rescanning?: boolean;
  /** If true, the daemon detected a new head_sha since this session was last seen. */
  prDiffChanged?: boolean;
  /** The current head_sha for this PR (used to scope dismissal). */
  headSha?: string | null;
}

export function ChatPanel(props: ChatPanelProps) {
  const { client, sessionId, selection, open = true } = props;
  const [verbs, setVerbs] = useState<VerbDescriptor[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [muted, toggleMuted] = useMuted(sessionId);
  const [diffChange, dismissDiffChange] = useDiffChange(props);
  const [firstPair, dismissFirstPair] = useFirstPair();
  const container = usePortalContainer();

  const chat = useConversation(client, sessionId, props.initialMessages);
  const diff = usePresentation({ muted, open });
  const notes = chat.messages.filter((m) => m.role === "note").length;
  const marks = diff.effects.highlights + diff.effects.annotations;
  // What is restored was there before; only what comes after it moves in.
  const [openedAt] = useState(() => Date.now());

  useEffect(() => {
    let cancelled = false;
    client
      .getVerbs()
      .then((v) => !cancelled && setVerbs(v))
      .catch((e: Error) => !cancelled && setError(`Could not load the actions: ${e.message}`));
    return () => {
      cancelled = true;
    };
  }, [client]);

  const send = (text: string, action?: string) => {
    setError(null);
    chat.send({ text, selection, action, mutePresentations: muted }, diff.begin);
  };

  /** Run a note action, and say so if it fails. */
  const report = useCallback(
    (what: string, action: Promise<void>) =>
      action.catch((e: Error) => setError(`${what} failed: ${e.message}`)),
    [],
  );
  const { addNote, editNote, deleteNote } = chat;
  const onSaveAsNote = useCallback(
    (source: string, text: string, severity: NoteSeverity) =>
      report("Save as note", addNote(text, selection, severity, source)),
    [addNote, report, selection],
  );
  const onEditNote = useCallback(
    (id: string, text: string, severity: NoteSeverity) =>
      report("Edit note", editNote(id, text, severity)),
    [editNote, report],
  );
  const onDeleteNote = useCallback(
    (id: string) => report("Delete note", deleteNote(id)),
    [deleteNote, report],
  );

  return (
    <>
      <TitleBar title={props.prSlug} onClose={props.onClose}>
        <IconButton
          label="Export review draft"
          data-testid="open-export"
          onClick={() => setExportOpen(true)}
        >
          <ShareIcon />
        </IconButton>
        <DropdownMenu>
          <IconButton label="More" data-testid="open-menu" render={<DropdownMenuTrigger />}>
            <EllipsisVerticalIcon />
          </IconButton>
          <DropdownMenuContent align="end" className="w-60">
            <DropdownMenuCheckboxItem
              checked={!muted}
              onCheckedChange={() => void toggleMuted()}
              title="Answers can highlight and annotate the diff. For this PR only."
              data-testid="toggle-mute-presentations"
            >
              <HighlighterIcon /> Let answers mark the diff
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={diff.captions}
              onCheckedChange={diff.toggleCaptions}
              title="The captions next to highlights"
              data-testid="toggle-captions"
            >
              <CaptionsIcon /> Show captions
            </DropdownMenuCheckboxItem>
            {props.onRescan ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={props.rescanning}
                  title="Read this page again and redo the session setup — use it when the panel loaded before the page finished, or after switching view"
                  data-testid="rescan-menu"
                  onClick={() => void props.onRescan?.()}
                >
                  <ScanTextIcon /> {props.rescanning ? "Re-scanning…" : "Re-scan page"}
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={chat.answering || notes === chat.messages.length}
              data-testid="open-clear"
              onClick={() => setClearOpen(true)}
            >
              <Trash2Icon /> Clear conversation…
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid="open-settings" onClick={openSettings}>
              <SettingsIcon /> Settings
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </TitleBar>

      {diffChange ? (
        <Notice
          icon={<GitCommitHorizontalIcon />}
          data-testid="diff-changed-banner"
          action="Dismiss"
          onAction={dismissDiffChange}
        >
          PR diff changed since your last review · review your notes
        </Notice>
      ) : null}
      {firstPair ? (
        <Notice
          icon={<SparklesIcon />}
          data-testid="first-pair-banner"
          action="Got it"
          onAction={dismissFirstPair}
        >
          Paired! Write a message, or pick one under Actions.
        </Notice>
      ) : null}
      {props.warnings?.length ? (
        <Notice
          icon={<TriangleAlertIcon className="text-attention" />}
          data-testid="warnings"
          action={
            props.rescanning ? (
              <>
                <Spinner /> Re-scanning…
              </>
            ) : (
              "Re-scan page"
            )
          }
          disabled={props.rescanning}
          onAction={props.onRescan && (() => void props.onRescan?.())}
        >
          {props.warnings.slice(0, 3).map((w, i) => (
            <div key={i}>{w}</div>
          ))}
        </Notice>
      ) : null}

      <MessageScrollerProvider autoScroll>
        <MessageScroller className="h-auto flex-1">
          {chat.messages.length === 0 ? <EmptyState /> : null}
          <MessageScrollerViewport aria-label="Conversation">
            <MessageScrollerContent
              data-testid="conversation"
              aria-live="polite"
              // Read out the answer once, not as it is being written.
              aria-busy={chat.answering}
              className="gap-5 px-4 py-4"
            >
              {chat.messages.map((m, i) => (
                <MessageScrollerItem
                  key={m.key}
                  messageId={m.key}
                  scrollAnchor={m.role === "user"}
                  className={cn(
                    m.created_at >= openedAt &&
                      "animate-in duration-300 ease-out fade-in-0 slide-in-from-bottom-2",
                  )}
                >
                  <MessageView
                    message={m}
                    last={i === chat.messages.length - 1}
                    onSaveAsNote={onSaveAsNote}
                    onEditNote={onEditNote}
                    onDeleteNote={onDeleteNote}
                    // One answer at a time: the one being written has the diff.
                    onShowPresentation={chat.answering ? undefined : diff.show}
                    presentationActive={marks > 0 && diff.shownAnswer === m.key}
                  />
                </MessageScrollerItem>
              ))}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageScrollerButton className="rounded-full shadow-md" />
        </MessageScroller>
      </MessageScrollerProvider>

      {error ? (
        <Notice
          icon={<CircleAlertIcon className="text-destructive" />}
          data-testid="panel-error"
          action="Dismiss"
          onAction={() => setError(null)}
        >
          {error}
        </Notice>
      ) : null}
      {marks > 0 || diff.effects.steps > 0 ? (
        <div
          data-testid="diff-bar"
          className="mx-3 mb-1 flex h-8 animate-in items-center gap-1 rounded-lg bg-muted pr-1 pl-2.5 text-xs text-muted-foreground duration-200 fade-in-0 slide-in-from-bottom-1"
        >
          <HighlighterIcon className="mr-1 size-3.5" aria-hidden />
          <span className="mr-auto truncate">
            {marks > 0 ? describe(diff.effects) : "Nothing on the diff"}
          </span>
          {diff.effects.steps > 0 ? (
            <Button
              variant="ghost"
              size="xs"
              className="hover:bg-background"
              data-testid="start-tour"
              title="Step through what the assistant highlighted, with its explanation"
              onClick={() => diff.showStep(0)}
            >
              <RouteIcon /> Tour ({diff.effects.steps})
            </Button>
          ) : null}
          {marks > 0 ? (
            <IconButton
              label="Clear the diff"
              tooltip="Remove highlights and annotations from the diff"
              size="icon-xs"
              className="hover:bg-background"
              data-testid="clear-effects"
              onClick={diff.clear}
            >
              <XIcon />
            </IconButton>
          ) : null}
        </div>
      ) : null}
      <Composer
        verbs={verbs}
        selection={selection}
        answering={chat.answering}
        onClearSelection={props.onClearSelection}
        onSend={send}
        onStop={chat.stop}
        onAddNote={(text) => void report("Note", addNote(text, selection))}
      />

      {diff.tour
        ? createPortal(
            <TourWidget
              steps={diff.tour.steps}
              index={diff.tour.index}
              armed={diff.tour.armed}
              onStart={() => diff.showStep(0)}
              onStep={diff.showStep}
              onShowAll={diff.showAllSteps}
              onClose={diff.closeTour}
            />,
            container ?? document.body,
          )
        : null}
      <ExportDialog
        client={client}
        sessionId={sessionId}
        open={exportOpen}
        onOpenChange={setExportOpen}
      />
      <ClearDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        notes={notes}
        onClear={async () => {
          await chat.clear();
          diff.reset();
        }}
      />
    </>
  );
}

function describe({ highlights, annotations }: { highlights: number; annotations: number }) {
  const count = (n: number, what: string) => (n > 0 ? [`${n} ${what}${n === 1 ? "" : "s"}`] : []);
  return [...count(highlights, "highlight"), ...count(annotations, "annotation")].join(" · ");
}

function EmptyState() {
  return (
    <div
      data-testid="empty-state"
      className="absolute inset-0 flex animate-in flex-col items-center justify-center gap-2 px-8 text-center duration-500 fade-in-0"
    >
      <span className="mb-1 grid size-10 place-items-center rounded-xl bg-muted text-muted-foreground">
        <MessagesSquareIcon className="size-5" aria-hidden />
      </span>
      <p className="font-medium">Ask about this pull request</p>
      <p className="max-w-72 text-[0.8125rem] leading-relaxed text-balance text-muted-foreground">
        The assistant reads the code in your local checkout. Click a line in the diff to ask about
        it, or just write a message.
      </p>
    </div>
  );
}

function Notice({
  icon,
  children,
  action,
  onAction,
  disabled,
  "data-testid": testId,
}: {
  icon: ReactNode;
  children: ReactNode;
  action: ReactNode;
  onAction?: () => void;
  disabled?: boolean;
  "data-testid": string;
}) {
  return (
    <div
      data-testid={testId}
      className="mx-3 mt-2 flex animate-in items-center gap-2 rounded-lg border py-1.5 pr-1.5 pl-2.5 text-xs leading-relaxed duration-300 fade-in-0 slide-in-from-top-1 [&>svg]:size-4 [&>svg]:shrink-0"
    >
      {icon}
      <div className="min-w-0 flex-1 wrap-break-word">{children}</div>
      {onAction ? (
        <Button
          variant="ghost"
          size="xs"
          disabled={disabled}
          data-testid={`${testId}-action`}
          onClick={onAction}
        >
          {action}
        </Button>
      ) : null}
    </div>
  );
}

/** Whether presentations are muted for this session. Remembered. */
function useMuted(sessionId: string) {
  const [muted, setMuted] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void getKey("session.presentations_muted").then((map) => {
      if (!cancelled && map?.[sessionId]) setMuted(true);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);
  const toggle = useCallback(async () => {
    setMuted(!muted);
    const map = (await getKey("session.presentations_muted")) ?? {};
    if (muted) delete map[sessionId];
    else map[sessionId] = true;
    await setKey("session.presentations_muted", map);
  }, [muted, sessionId]);
  return [muted, toggle] as const;
}

/** Whether to say that the PR has new commits. Dismissed per head commit. */
function useDiffChange({
  sessionId,
  headSha,
  prDiffChanged,
}: Pick<ChatPanelProps, "sessionId" | "headSha" | "prDiffChanged">) {
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void getKey("ui.diff_change_dismissed").then((map) => {
      if (!cancelled && headSha && map?.[sessionId] === headSha) setDismissed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionId, headSha]);
  const dismiss = () => {
    setDismissed(true);
    if (!headSha) return;
    void getKey("ui.diff_change_dismissed").then((map) =>
      setKey("ui.diff_change_dismissed", { ...map, [sessionId]: headSha }),
    );
  };
  return [prDiffChanged === true && !dismissed, dismiss] as const;
}

/** The welcome after pairing. Shown once. */
function useFirstPair() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void getKey("onboarding.first_pair_seen").then((seen) => {
      if (!cancelled && !seen) setShow(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const dismiss = () => {
    setShow(false);
    void setKey("onboarding.first_pair_seen", true);
  };
  return [show, dismiss] as const;
}
