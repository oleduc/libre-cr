// The conversation of one PR: its messages, and what can be done with them.

import { useCallback, useEffect, useRef, useState } from "react";

import {
  type Message,
  type NoteSeverity,
  applyFrame,
  failAnswer,
  newExchange,
} from "../utils/chat";
import type { DaemonClient } from "../utils/daemon/client";
import type { MessageFrame } from "../utils/daemon/frames";
import { daemonWsFactory } from "../utils/daemon/proxy";
import { ChatSession } from "../utils/daemon/ws";
import type { Selection } from "../utils/selection";

let sent = 0;

export interface OutgoingMessage {
  text: string;
  selection: Selection | null;
  action?: string;
  mutePresentations: boolean;
}

export function useConversation(
  client: DaemonClient,
  sessionId: string,
  /** From the daemon. It can come after the first render. */
  history: Message[] | undefined,
) {
  const [messages, setMessages] = useState<Message[]>(history ?? []);
  const [answering, setAnswering] = useState(false);
  /** The answer being written, if any. */
  const sessionRef = useRef<ChatSession | null>(null);

  // A late history only fills an untouched conversation.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !history?.length) return;
    restored.current = true;
    setMessages((all) => (all.length === 0 ? history : all));
  }, [history]);

  /** Send a message. `onStart` gets the key of its answer and the connection it
   *  comes over. One at a time: false if an answer is still being written. */
  const send = useCallback(
    (
      { text, selection, action, mutePresentations }: OutgoingMessage,
      onStart: (answerKey: string, session: ChatSession) => void,
    ): boolean => {
      if (sessionRef.current) return false;
      const session = new ChatSession(client.auth.endpoint, client.auth.token, sessionId, {
        wsFactory: daemonWsFactory(),
      });
      sessionRef.current = session;
      setAnswering(true);
      const key = `sent_${++sent}`;
      setMessages((all) => [...all, ...newExchange(key, text, selection, action)]);
      onStart(key, session);
      session.onAny((frame) => setMessages((all) => applyFrame(all, key, frame)));
      const parts: MessageFrame["parts"] = [{ type: "text", text }];
      if (selection) parts.unshift({ type: "context", selection });
      void session
        .send({ parts, action, mute_presentations: mutePresentations || undefined })
        .catch((e: Error) => setMessages((all) => failAnswer(all, key, e.message)))
        .finally(() => {
          session.close();
          sessionRef.current = null;
          setAnswering(false);
        });
      return true;
    },
    [client, sessionId],
  );

  const stop = useCallback(() => sessionRef.current?.stop(), []);

  /** Start over: only the notes stay. */
  const clear = useCallback(async () => {
    await client.clearConversation(sessionId);
    setMessages((all) => all.filter((m) => m.role === "note"));
  }, [client, sessionId]);

  const addNote = useCallback(
    async (
      text: string,
      selection: Selection | null,
      severity: NoteSeverity = "info",
      sourceMessageId?: string,
    ) => {
      const { note_id: id } = await client.addNote(
        sessionId,
        text,
        selection ?? undefined,
        severity,
        sourceMessageId,
      );
      const parts: Message["parts"] = [{ type: "text", text }];
      if (selection) parts.unshift({ type: "context", selection });
      setMessages((all) => [
        ...all,
        { key: id, id, role: "note", status: "complete", parts, created_at: Date.now(), severity },
      ]);
    },
    [client, sessionId],
  );

  const editNote = useCallback(
    async (id: string, text: string, severity: NoteSeverity) => {
      await client.updateNote(sessionId, id, { content: text, severity });
      setMessages((all) =>
        all.map((m) =>
          m.role === "note" && m.id === id
            ? {
                ...m,
                severity,
                parts: [...m.parts.filter((p) => p.type === "context"), { type: "text", text }],
              }
            : m,
        ),
      );
    },
    [client, sessionId],
  );

  const deleteNote = useCallback(
    async (id: string) => {
      await client.deleteNote(sessionId, id);
      setMessages((all) => all.filter((m) => !(m.role === "note" && m.id === id)));
    },
    [client, sessionId],
  );

  return { messages, answering, send, stop, clear, addNote, editNote, deleteNote };
}
