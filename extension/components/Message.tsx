import { useState } from "react";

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
import { selectionLabel } from "../utils/selection";
import { Markdown } from "./Markdown";

export interface MessageViewProps {
  message: Message;
  onSaveAsNote?: (
    sourceMessageId: string,
    text: string,
    severity: NoteSeverity,
  ) => Promise<void> | void;
  onEditNote?: (
    noteId: string,
    text: string,
    severity: NoteSeverity,
  ) => Promise<void> | void;
  onDeleteNote?: (noteId: string) => Promise<void> | void;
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

const SEVERITY_GLYPHS: Record<NoteSeverity, string> = {
  info: "ⓘ", // ⓘ
  suggestion: "◆", // ◆
  warning: "⚠", // ⚠
  critical: "✕", // ✕
};

const SEVERITY_COLORS: Record<NoteSeverity, string> = {
  info: "#0969da",
  suggestion: "#8250df",
  warning: "#9a6700",
  critical: "#cf222e",
};

export function severityGlyph(s: NoteSeverity): string {
  return SEVERITY_GLYPHS[s];
}

export function MessageView(props: MessageViewProps) {
  switch (props.message.role) {
    case "user":
      return <UserMessage message={props.message} />;
    case "assistant":
      return <Answer {...props} />;
    case "note":
      return <NoteView {...props} />;
  }
}

function UserMessage({ message }: { message: Message }) {
  const selection = messageSelection(message);
  return (
    <div className="libre-cr-turn" data-testid="user-message">
      <div className="q">
        {messageText(message)}
        {selection ? <span className="libre-cr-ref">{selectionLabel(selection)}</span> : null}
      </div>
    </div>
  );
}

function NoteView({ message, onEditNote, onDeleteNote }: MessageViewProps) {
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [editSeverity, setEditSeverity] = useState<NoteSeverity>("info");
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const content = messageText(message);
  const sev: NoteSeverity = message.severity ?? "info";
  const color = SEVERITY_COLORS[sev];
  if (editing) {
    return (
      <div className="libre-cr-turn note" data-kind="note" data-testid="note-turn">
        <div style={{ display: "flex", gap: 6, marginBottom: 4 }}>
          <select
            value={editSeverity}
            onChange={(e) => setEditSeverity(e.target.value as NoteSeverity)}
            data-testid="edit-severity"
          >
            <option value="info">Info</option>
            <option value="suggestion">Suggestion</option>
            <option value="warning">Warning</option>
            <option value="critical">Critical</option>
          </select>
        </div>
        <textarea
          value={editText}
          onChange={(e) => setEditText(e.target.value)}
          style={{ width: "100%", minHeight: 60 }}
          data-testid="edit-textarea"
        />
        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginTop: 4 }}>
          <button onClick={() => setEditing(false)}>Cancel</button>
          <button
            className="primary"
            onClick={() => {
              if (message.id && onEditNote) {
                void Promise.resolve(onEditNote(message.id, editText, editSeverity)).then(() =>
                  setEditing(false),
                );
              } else {
                setEditing(false);
              }
            }}
          >
            Save
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="libre-cr-turn note" data-kind="note" data-testid="note-turn">
      <span
        aria-label={`severity ${sev}`}
        title={sev}
        style={{ color, marginRight: 6, fontWeight: 600 }}
      >
        {SEVERITY_GLYPHS[sev]}
      </span>
      <span style={{ color: "#57606a" }}>Note:</span> {content}
      {message.id ? (
        <div style={{ marginTop: 4, display: "flex", gap: 6, justifyContent: "flex-end" }}>
          <button
            onClick={() => {
              setEditText(content);
              setEditSeverity(sev);
              setEditing(true);
            }}
            data-testid="edit-note"
          >
            Edit
          </button>
          {deleteConfirm ? (
            <button
              onClick={() => {
                if (message.id && onDeleteNote) {
                  void Promise.resolve(onDeleteNote(message.id));
                }
                setDeleteConfirm(false);
              }}
              style={{ color: "#cf222e" }}
              data-testid="confirm-delete"
            >
              Confirm delete
            </button>
          ) : (
            <button onClick={() => setDeleteConfirm(true)} data-testid="delete-note">
              Delete
            </button>
          )}
        </div>
      ) : null}
    </div>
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

function ToolTrace({ calls }: { calls: LiveToolPart[] }) {
  return (
    <details className="libre-cr-thinking">
      <summary>
        {calls.length} tool call{calls.length === 1 ? "" : "s"}
        {calls.some((c) => c.status === "running") ? "…" : ""}
      </summary>
      <ul>
        {calls.map((c) => (
          <li key={c.call_id}>
            <code>{c.name}</code>
            {c.preview ? ` — ${c.preview.slice(0, 80)}` : ""}
            {c.truncated_from !== undefined ? (
              <span className="libre-cr-trunc" title="Shortened to fit the context limits">
                {" "}
                ⚠ truncated from {c.truncated_from.toLocaleString()} chars
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

function Answer({
  message,
  onSaveAsNote,
  onShowPresentation,
  presentationActive,
}: MessageViewProps) {
  const [showing, setShowing] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveText, setSaveText] = useState("");
  const [saveSeverity, setSaveSeverity] = useState<NoteSeverity>("info");
  const steps = placedSteps(message);
  const streaming = message.status === "streaming";

  // Truncated tool results mean the model answered from less than it asked
  // for, so the reviewer has to be told rather than left guessing.
  const truncated = toolParts(message).flatMap((t) => t.truncated_from ?? []);
  const largestTruncation = Math.max(0, ...truncated);
  return (
    <div className="libre-cr-turn" data-testid="answer" data-status={message.status}>
      {answerBlocks(message).map((block, i) =>
        typeof block === "string" ? (
          <Markdown key={i} text={block} />
        ) : (
          <ToolTrace key={i} calls={block} />
        ),
      )}
      {streaming && message.parts.length === 0 ? <div className="a">…</div> : null}
      {message.status === "stopped" ? <div className="hint">Stopped</div> : null}
      {message.error ? <div className="libre-cr-error">{message.error}</div> : null}
      {truncated.length > 0 ? (
        <div className="libre-cr-notice" data-testid="truncation-notice">
          ⚠ {truncated.length} tool result{truncated.length === 1 ? "" : "s"} hit the context
          limits and {truncated.length === 1 ? "was" : "were"} shortened (largest:{" "}
          {largestTruncation.toLocaleString()} chars) — this answer may be missing detail. Raise the
          caps in the daemon's config page (the popup's "Configure daemon" link), under Context
          limits.
        </div>
      ) : null}
      {!streaming && steps.length > 0 ? (
        <div className="libre-cr-presentation-restore">
          <button
            type="button"
            data-testid="show-presentation"
            disabled={showing}
            onClick={() => {
              const result = onShowPresentation?.(message.key, steps);
              if (!result) return;
              setShowing(true);
              void Promise.resolve(result)
                .then(({ applied, total }) => {
                  // Saying "shown" when a third of it landed is the failure
                  // the presentation rules exist to prevent, so partial
                  // replays report what the diff could still take.
                  setShown(applied === total ? "on the diff" : `${applied} of ${total} shown`);
                })
                .catch(() => setShown("could not be shown"))
                .finally(() => setShowing(false));
            }}
          >
            {showing
              ? "Showing…"
              : presentationActive
                ? `On the diff (${steps.length})`
                : `Show on diff (${steps.length})`}
          </button>
          {shown && presentationActive ? <span className="hint">{shown}</span> : null}
          {!presentationActive && shown ? (
            // Another answer took the diff since: what this one reported is no
            // longer what is on screen, so it is not left standing as if it were.
            <span className="hint">replaced by another answer</span>
          ) : null}
        </div>
      ) : null}
      {!streaming && messageText(message) && onSaveAsNote ? (
        <div style={{ position: "relative", marginTop: 4, textAlign: "right" }}>
          {saveOpen ? (
            <div
              data-testid="save-as-note-overlay"
              style={{
                position: "absolute",
                right: 0,
                bottom: "100%",
                background: "#fff",
                border: "1px solid #d0d7de",
                borderRadius: 4,
                padding: 6,
                width: 260,
                boxShadow: "0 4px 12px rgba(0,0,0,0.1)",
                zIndex: 10,
              }}
            >
              <select
                value={saveSeverity}
                onChange={(e) => setSaveSeverity(e.target.value as NoteSeverity)}
                data-testid="save-severity"
                style={{ marginBottom: 4, width: "100%" }}
              >
                <option value="info">Info</option>
                <option value="suggestion">Suggestion</option>
                <option value="warning">Warning</option>
                <option value="critical">Critical</option>
              </select>
              <textarea
                value={saveText}
                onChange={(e) => setSaveText(e.target.value)}
                style={{ width: "100%", minHeight: 60 }}
                data-testid="save-textarea"
              />
              <div style={{ display: "flex", gap: 4, justifyContent: "flex-end", marginTop: 4 }}>
                <button onClick={() => setSaveOpen(false)}>Cancel</button>
                <button
                  className="primary"
                  data-testid="save-as-note-confirm"
                  onClick={() => {
                    if (onSaveAsNote) {
                      void Promise.resolve(
                        onSaveAsNote(message.id, saveText, saveSeverity),
                      ).then(() => {
                        setSaveOpen(false);
                      });
                    }
                  }}
                >
                  Save
                </button>
              </div>
            </div>
          ) : null}
          <button
            onClick={() => {
              setSaveText(messageText(message));
              setSaveSeverity("info");
              setSaveOpen((v) => !v);
            }}
            data-testid="save-as-note"
            style={{ fontSize: 11 }}
          >
            Save as note ▼
          </button>
        </div>
      ) : null}
    </div>
  );
}
