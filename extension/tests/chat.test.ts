import { describe, expect, it } from "vitest";

import {
  applyFrame,
  failAnswer,
  fromHistory,
  type Message,
  messageText,
  newExchange,
  placedSteps,
} from "../utils/chat";
import type { ServerFrame } from "../utils/daemon/frames";
import { answer, call, done, text } from "./helpers/messages";

const line = { kind: "line" as const, file: "a.rs", line: 3 };
const run = (messages: Message[], ...frames: ServerFrame[]) =>
  frames.reduce((all, f) => applyFrame(all, "k", f), messages);
const result = (call_id: string, status: "ok" | "error" = "ok"): ServerFrame => ({
  type: "tool_result",
  call_id,
  status,
  preview: "{}",
  result_chars: 2,
  duration_ms: 1,
});

describe("a message being answered", () => {
  it("is there at once, with what it is about", () => {
    const [user, reply] = newExchange("k", "why?", line, "explain");
    expect(user.parts).toEqual([{ type: "context", selection: line }, text("why?")]);
    expect(user.action).toBe("explain");
    expect(reply.status).toBe("streaming");
    expect(newExchange("k", "why?", null)[0].parts).toEqual([text("why?")]);
  });

  it("grows in the order things happen", () => {
    const [, reply] = run(
      newExchange("k", "why?", null),
      { type: "message_start", user_message_id: "t_9.user", message_id: "t_9" },
      { type: "text_delta", text: "Let me " },
      { type: "text_delta", text: "look." },
      { type: "tool_call", call_id: "c1", name: "grep", input: {} },
      { type: "tool_call", call_id: "c2", name: "read_file", input: {} },
      result("c1"),
      { type: "text_delta", text: "Found it." },
    );
    expect(reply!.parts.map((p) => (p.type === "text" ? p.text : p.type === "tool" ? p.status : ""))).toEqual(
      ["Let me look.", "ok", "running", "Found it."],
    );
  });

  it("ends as the daemon's copy, under the same key", () => {
    const all = run(
      newExchange("k", "why?", null),
      { type: "message_start", user_message_id: "t_9.user", message_id: "t_9" },
      { type: "text_delta", text: "partial" },
      done("the stored text", { id: "t_9", status: "stopped" }),
    );
    expect(all[0]).toMatchObject({ key: "k.user", id: "t_9.user", status: "complete" });
    expect(all[1]).toMatchObject({ key: "k", id: "t_9", status: "stopped", parts: [text("the stored text")] });
  });

  it("leaves other messages alone", () => {
    const earlier = answer([text("before")], { key: "old" });
    const all = run([earlier, ...newExchange("k", "q", null)], { type: "text_delta", text: "x" });
    expect(all[0]).toBe(earlier);
  });

  it("keeps what arrived when the connection is lost, but not over a finished answer", () => {
    const partial = run(newExchange("k", "q", null), { type: "text_delta", text: "half" });
    expect(failAnswer(partial, "k", "gone")[1]).toMatchObject({
      status: "error",
      error: "gone",
      parts: [text("half")],
    });
    const finished = run(partial, done("all"));
    expect(failAnswer(finished, "k", "gone")).toEqual(finished);
  });
});

it("history keeps the daemon's ids as keys", () => {
  const { message } = done("a");
  expect(fromHistory([message])).toEqual([{ ...message, key: "t_1" }]);
});

it("the text of a message leaves out its tool calls", () => {
  expect(messageText(answer([text("One.\n"), call("grep"), text("\nTwo.")]))).toBe("One.\n\nTwo.");
});

describe("what an answer left on the diff", () => {
  const at = (n: number) => ({ file: "a.rs", start_line: n, end_line: n });
  it("is its successful presentation calls, in order", () => {
    const m = answer([
      call("get_pr_diff"),
      call("highlight_lines", { input: at(1) }),
      call("highlight_lines", { input: at(2), status: "error" }),
      call("open_link", { input: { url: "https://example.com" } }),
      call("scroll_to", { input: { file: "a.rs", line: 1 } }),
    ]);
    expect(placedSteps(m).map((s) => s.tool)).toEqual(["highlight_lines", "scroll_to"]);
  });

  it("does not include what it cleared again", () => {
    const parts = (scope?: string) => [
      call("highlight_lines", { input: at(1) }),
      call("annotate_line", { input: { file: "a.rs", line: 1 } }),
      call("clear_presentation", { input: scope ? { scope } : {} }),
      call("highlight_lines", { input: at(2) }),
    ];
    const tools = (scope?: string) => placedSteps(answer(parts(scope))).map((s) => s.tool);
    expect(tools()).toEqual(["highlight_lines"]);
    expect(tools("highlights")).toEqual(["annotate_line", "highlight_lines"]);
    expect(tools("annotations")).toEqual(["highlight_lines", "highlight_lines"]);
  });
});
