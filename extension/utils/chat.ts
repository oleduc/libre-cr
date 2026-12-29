// The conversation as the panel holds it: the daemon's messages, plus the one
// being written right now. Pure functions; the panel keeps the list.

import type { ChatMessage, MessagePart, ServerFrame, ToolPart } from "./daemon/frames";
import type { Selection } from "./selection";

export type NoteSeverity = "info" | "suggestion" | "warning" | "critical";

/** A tool call the panel knows about. `running` until its result arrives. */
export type LiveToolPart = Omit<ToolPart, "status" | "preview" | "result_chars" | "duration_ms"> & {
  status: "running" | ToolPart["status"];
} & Partial<Pick<ToolPart, "preview" | "result_chars" | "duration_ms">>;

export type LivePart = Exclude<MessagePart, ToolPart> | LiveToolPart;

export type Message = Omit<ChatMessage, "status" | "parts"> & {
  /** Stable for as long as the panel lives, while `id` is only known once the
   *  daemon has accepted the message. */
  key: string;
  status: "streaming" | ChatMessage["status"];
  parts: LivePart[];
};

/** One recorded presentation call: what an answer put on the diff. */
export interface PresentationStep {
  tool: string;
  input: Record<string, unknown>;
}

export function fromHistory(messages: ChatMessage[]): Message[] {
  return messages.map((m) => ({ ...m, key: m.id }));
}

/** What the panel shows the moment a message is sent. */
export function newExchange(
  key: string,
  text: string,
  selection: Selection | null,
  action?: string,
): [Message, Message] {
  const created_at = Date.now();
  const parts: LivePart[] = [{ type: "text", text }];
  if (selection) parts.unshift({ type: "context", selection });
  return [
    { key: `${key}.user`, id: "", role: "user", status: "complete", parts, created_at, action },
    { key, id: "", role: "assistant", status: "streaming", parts: [], created_at },
  ];
}

/** Apply a frame of the answer `key` to the conversation. */
export function applyFrame(messages: Message[], key: string, frame: ServerFrame): Message[] {
  return messages.map((m) => {
    if (frame.type === "message_start" && m.key === `${key}.user`) {
      return { ...m, id: frame.user_message_id };
    }
    return m.key === key ? applyToAnswer(m, frame) : m;
  });
}

function applyToAnswer(m: Message, frame: ServerFrame): Message {
  switch (frame.type) {
    case "message_start":
      return { ...m, id: frame.message_id };
    case "text_delta": {
      const last = m.parts.at(-1);
      return last?.type === "text"
        ? { ...m, parts: [...m.parts.slice(0, -1), { ...last, text: last.text + frame.text }] }
        : { ...m, parts: [...m.parts, { type: "text", text: frame.text }] };
    }
    case "tool_call": {
      const { call_id, name, input } = frame;
      return { ...m, parts: [...m.parts, { type: "tool", call_id, name, input, status: "running" }] };
    }
    case "tool_result": {
      const { type: _, ...result } = frame;
      return {
        ...m,
        parts: m.parts.map((p) =>
          p.type === "tool" && p.call_id === frame.call_id && p.status === "running"
            ? { ...p, ...result }
            : p,
        ),
      };
    }
    case "message_done":
      // The daemon's copy replaces what the deltas added up to.
      return { ...frame.message, key: m.key };
    default:
      return m;
  }
}

/** The answer `key` will not be finished: the daemon refused the message, or
 *  the connection went away. What had arrived stays. */
export function failAnswer(messages: Message[], key: string, error: string): Message[] {
  return messages.map((m) =>
    m.key === key && m.status === "streaming" ? { ...m, status: "error", error } : m,
  );
}

export function messageText(m: Message): string {
  return m.parts
    .flatMap((p) => (p.type === "text" ? [p.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n");
}

export function messageSelection(m: Message): Selection | null {
  return m.parts.find((p) => p.type === "context")?.selection ?? null;
}

export function toolParts(m: Message): LiveToolPart[] {
  return m.parts.filter((p) => p.type === "tool");
}

/** What an answer left on the diff: its successful calls, in order, without
 *  those it cleared again. `open_link` is not among them: replaying an answer
 *  must not open tabs. */
export function placedSteps(m: Message): PresentationStep[] {
  let steps: PresentationStep[] = [];
  for (const { name: tool, input, status } of toolParts(m)) {
    if (status !== "ok") continue;
    if (tool === "clear_presentation") {
      const scope = (input as { scope?: string } | null)?.scope ?? "all";
      steps = steps.filter(
        (s) =>
          (scope === "annotations" && s.tool !== "annotate_line") ||
          (scope === "highlights" && s.tool !== "highlight_lines"),
      );
    } else if (["highlight_lines", "annotate_line", "scroll_to"].includes(tool)) {
      steps.push({ tool, input: input as Record<string, unknown> });
    }
  }
  return steps;
}
