import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatSession, type WSLike } from "../utils/daemon/ws";
import { done } from "./helpers/messages";

const say = (text: string) => ({ parts: [{ type: "text" as const, text }] });

class MockWS implements WSLike {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  sent: string[] = [];
  send(s: string) {
    this.sent.push(s);
  }
  close() {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close"));
  }
  // Test helpers
  fireOpen() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  fireMessage(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

describe("ChatSession", () => {
  let mock: MockWS | null = null;
  afterEach(() => {
    mock?.close();
    mock = null;
  });

  it("sends the message frame after open and dispatches events", async () => {
    mock = new MockWS();
    const factory = () => mock!;
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", { wsFactory: factory });
    const seen: string[] = [];
    sess.onAny((f) => seen.push(f.type));
    const p = sess.send(say("why?"));
    // Open + stream a few frames, then the final one.
    mock.fireOpen();
    expect(mock.sent.length).toBe(1);
    const init = JSON.parse(mock.sent[0]!);
    expect(init).toEqual({ type: "message", parts: [{ type: "text", text: "why?" }] });
    mock.fireMessage({ type: "text_delta", text: "hello" });
    mock.fireMessage({
      type: "tool_call",
      call_id: "c1",
      name: "find_references",
      input: {},
    });
    mock.fireMessage(done("hi"));
    expect(await p).toEqual(done("hi").message);
    expect(seen).toEqual(["text_delta", "tool_call", "message_done"]);
  });

  it("rejects when the server emits an error frame", async () => {
    mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", {
      wsFactory: () => mock!,
    });
    const p = sess.send(say("boom"));
    mock.fireOpen();
    mock.fireMessage({ type: "error", message: "provider down", recoverable: false });
    await expect(p).rejects.toThrow("provider down");
  });

  it("ignores unknown frame shapes without crashing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", {
      wsFactory: () => mock!,
    });
    const seen: string[] = [];
    sess.onAny((f) => seen.push(f.type));
    const p = sess.send(say("ok"));
    mock.fireOpen();
    mock.fireMessage({ type: "not_a_real_frame", text: "garbage" });
    mock.fireMessage(done("hi"));
    await p;
    expect(seen).toEqual(["message_done"]);
    warn.mockRestore();
  });

  it("sends presentation_result when asked", async () => {
    mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", {
      wsFactory: () => mock!,
    });
    const p = sess.send(say("hi"));
    mock.fireOpen();
    sess.sendPresentationResult("p1", true, { effect_id: "e1" });
    expect(mock.sent.length).toBe(2);
    const second = JSON.parse(mock.sent[1]!);
    expect(second.type).toBe("presentation_result");
    expect(second.call_id).toBe("p1");
    expect(second.ok).toBe(true);
    mock.fireMessage(done("hi"));
    await p;
  });

  it("stop asks the daemon to end the answer, and what it wrote comes back", async () => {
    mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", { wsFactory: () => mock! });
    const p = sess.send(say("explain"));
    mock.fireOpen();
    sess.stop();
    expect(JSON.parse(mock.sent[1]!)).toEqual({ type: "stop" });
    mock.fireMessage(done("so far", { status: "stopped" }));
    expect((await p).status).toBe("stopped");
  });

  it("a stop pressed before the connection is open is not lost", async () => {
    mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", { wsFactory: () => mock! });
    const p = sess.send(say("explain"));
    sess.stop();
    expect(mock.sent).toEqual([]);
    mock.fireOpen();
    expect(mock.sent.map((f) => JSON.parse(f).type)).toEqual(["message", "stop"]);
    mock.fireMessage(done());
    await p;
  });

  it("a close after open but before the final message rejects instead of looking finished", async () => {
    mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", { wsFactory: () => mock! });
    const opening = sess.send(say("q"));
    mock.fireOpen();
    mock.fireMessage({ type: "text_delta", text: "partial…" });
    mock.close(); // daemon died mid-stream
    await expect(opening).rejects.toThrow(/closed before the answer completed/);
  });
});
