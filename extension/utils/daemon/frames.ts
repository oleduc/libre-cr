// Mirror of `libre-cr-common::{chat, ws_frames, http_api}` and `libre-cr-common::error`.
//
// The Rust side is the source of truth; these TypeScript shapes simply
// describe what comes over the wire.

import type { Selection } from "../selection";

/**
 * Mirror of `libre-cr-common::PROTOCOL_VERSION`. The daemon reports its own
 * value in `GET /v1/health` (`protocol_version`). They have to be the same:
 * the panel refuses to start on a mismatch and says which side is behind.
 */
export const PROTOCOL_VERSION = 2;

export interface UsageTally {
  input_tokens: number;
  output_tokens: number;
}

/** One tool call together with what it returned. */
export interface ToolPart {
  type: "tool";
  call_id: string;
  name: string;
  input: unknown;
  status: "ok" | "error";
  /** The head of the serialized result, for display. */
  preview: string;
  /** Size of the whole result in chars. */
  result_chars: number;
  /** Original char count when the daemon shortened what it gave the model to
   *  fit the context caps (absent when nothing was cut). */
  truncated_from?: number;
  duration_ms: number;
}

export type MessagePart =
  | { type: "text"; text: string }
  /** What the reviewer was pointing at when they sent the message. */
  | { type: "context"; selection: Selection }
  | ToolPart;

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "note";
  status: "complete" | "stopped" | "error";
  /** In the order they happened: text and tool calls interleave. */
  parts: MessagePart[];
  created_at: number;
  /** The quick action (verb) a user message was sent with. */
  action?: string;
  /** Why an assistant message has status `error`. */
  error?: string;
  usage?: UsageTally;
  /** Notes only. */
  severity?: "info" | "suggestion" | "warning" | "critical";
  /** Notes only: the answer the note was saved from. */
  source_message_id?: string;
}

export type ServerFrame =
  | { type: "message_start"; user_message_id: string; message_id: string }
  | { type: "text_delta"; text: string }
  | { type: "tool_call"; call_id: string; name: string; input: unknown }
  | ({ type: "tool_result" } & Omit<ToolPart, "type" | "name" | "input">)
  | {
      type: "presentation_call";
      call_id: string;
      tool: string;
      input: Record<string, unknown>;
    }
  /** The answer as stored, whatever way it ended (`message.status`). */
  | { type: "message_done"; message: ChatMessage }
  /** The message was refused; there is no answer. */
  | { type: "error"; message: string; recoverable: boolean };

/** The first frame of a connection. The daemon holds the conversation, so only
 *  the new message goes out. */
export interface MessageFrame {
  type: "message";
  /** Text, and at most one context part. */
  parts: Exclude<MessagePart, ToolPart>[];
  action?: string;
  /**
   * When `true`, the daemon excludes presentation tools for this answer. The
   * extension *also* gates locally: a muted session answers any stray
   * `presentation_call` with `{ok: false, error: "presentation_muted"}`
   * instead of executing it (see `utils/presentation/index.ts`).
   */
  mute_presentations?: boolean;
}

export type ClientFrame =
  | MessageFrame
  | {
      type: "presentation_result";
      call_id: string;
      ok: boolean;
      result?: Record<string, unknown>;
      error?: string;
      message?: string;
    }
  | { type: "stop" };

export const SERVER_FRAME_TYPES = new Set<string>([
  "message_start",
  "text_delta",
  "tool_call",
  "tool_result",
  "presentation_call",
  "message_done",
  "error",
] satisfies ServerFrame["type"][]);

/**
 * Runtime validator. Returns `null` for unknown / malformed frames so the
 * caller can drop them with a warning rather than crashing the panel.
 */
export function parseServerFrame(raw: string): ServerFrame | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof obj !== "object" || obj === null) return null;
  const t = (obj as { type?: unknown }).type;
  if (typeof t !== "string" || !SERVER_FRAME_TYPES.has(t)) return null;
  return obj as ServerFrame;
}

export type ErrorCategory =
  | "unauthorized"
  | "origin_rejected"
  | "validation_failed"
  | "code_daemon_unavailable"
  | "unknown_repo"
  | "unknown_ref"
  | "worktree_busy"
  | "worktree_pending"
  | "worktree_failed"
  | "not_in_workspace"
  | "unsupported_language"
  | "provider_unauthorized"
  | "provider_rate_limited"
  | "provider_timeout"
  | "internal";

export interface ErrorEnvelope {
  error: ErrorCategory;
  message: string;
  recoverable?: boolean;
  details?: unknown;
}

export interface VerbDescriptor {
  id: string;
  label: string;
  required_selection: "any" | "file" | "range" | "symbol";
  description: string;
  suggested_tools: string[];
}

export interface SessionSummary {
  session_id: string;
  pr_url: string;
  pr_number?: number;
  updated_at?: number | string;
  worktree_path?: string | null;
}

export interface CreateSessionResponse {
  session_id: string;
  worktree_ready: boolean;
  repo_local_path: string | null;
  pending_action?: string | null;
  pr_diff_changed?: boolean;
  head_sha?: string | null;
}

export interface GetSessionResponse {
  session: SessionSummary & { pr_data?: unknown; head_sha?: string | null };
  /** The whole conversation, oldest first, notes included. */
  messages: ChatMessage[];
  worktree_ready: boolean;
  /** Worktree orchestration status; `error` is set when `state` is `failed`. */
  status?: { state?: unknown; error?: string | null; pending_action?: string | null } | null;
  head_sha?: string | null;
  last_seen_at?: number | null;
}

export interface PairResponse {
  token: string;
  extension_origin: string;
}
