import type { LiveToolPart, Message } from "../../utils/chat";
import type { ChatMessage } from "../../utils/daemon/frames";

export function answer(parts: Message["parts"], over: Partial<Message> = {}): Message {
  return { key: "a1", id: "t_1", role: "assistant", status: "complete", parts, created_at: 0, ...over };
}

export const text = (t: string) => ({ type: "text" as const, text: t });

export function call(name: string, over: Partial<LiveToolPart> = {}): LiveToolPart {
  return { type: "tool", call_id: `c_${name}`, name, input: {}, status: "ok", ...over };
}

export function note(content: string, severity: Message["severity"], id = "n1"): Message {
  return { key: id, id, role: "note", status: "complete", parts: [text(content)], created_at: 0, severity };
}

/** The `message_done` frame of an answer that only wrote `t`. */
export function done(t = "", over: Partial<ChatMessage> = {}) {
  const message: ChatMessage = {
    id: "t_1",
    role: "assistant",
    status: "complete",
    parts: t ? [text(t)] : [],
    created_at: 0,
    ...over,
  };
  return { type: "message_done" as const, message };
}
