import { describe, expect, it } from "vitest";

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
  fireOpen() {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  fireError() {
    this.onerror?.(new Event("error"));
  }
  fireMessage(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

describe("ChatSession — inflight lifecycle (C7)", () => {
  it("clears inflight on error so the session is reusable", async () => {
    let mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", {
      wsFactory: () => mock,
    });

    const p = sess.send(say("boom"));
    mock.fireOpen();
    // Error before any final frame.
    mock.fireError();
    await expect(p).rejects.toThrow(/websocket error/);

    // Caller may forget the finally — the session must still be reusable.
    // A second `send()` should not throw "already in flight".
    mock = new MockWS();
    const sess2Promise = sess.send(say("retry"));
    mock.fireOpen();
    mock.fireMessage(done());
    await expect(sess2Promise).resolves.toEqual(done().message);
  });

  it("clears inflight on close before open arrives", async () => {
    const mock = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", {
      wsFactory: () => mock,
    });
    const p = sess.send(say("x"));
    // Close before `onopen` ever fired.
    mock.close();
    await expect(p).rejects.toThrow(/could not reach the daemon/);

    // Reusable.
    const mock2 = new MockWS();
    (sess as unknown as { options: { wsFactory: () => WSLike } }).options.wsFactory = () => mock2;
    const p2 = sess.send(say("again"));
    mock2.fireOpen();
    mock2.fireMessage(done());
    await expect(p2).resolves.toEqual(done().message);
  });

  it("a synchronous wsFactory throw resets inflight and allows a retry (C7 residual)", async () => {
    let calls = 0;
    const good = new MockWS();
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", {
      wsFactory: () => {
        calls++;
        if (calls === 1) throw new Error("ctor boom");
        return good;
      },
    });

    await expect(sess.send(say("x"))).rejects.toThrow(/ctor boom/);
    // The session must not be stranded in-flight after the constructor throw.
    expect((sess as unknown as { inflight: boolean }).inflight).toBe(false);
    expect((sess as unknown as { socket: unknown }).socket).toBeNull();

    // A retry works — does not throw "already in flight".
    const p = sess.send(say("retry"));
    good.fireOpen();
    good.fireMessage(done());
    await expect(p).resolves.toEqual(done().message);
  });

  it("close() is idempotent — multiple calls do not throw or re-fire", () => {
    let closeCount = 0;
    const mock: WSLike = {
      readyState: 1,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send() {},
      close() {
        closeCount++;
      },
    };
    const sess = new ChatSession("http://127.0.0.1:5", "tk", "sid", {
      wsFactory: () => mock,
    });
    // Drive send() partly so socket is assigned.
    void sess.send(say("q"));
    sess.close();
    sess.close();
    sess.close();
    expect(closeCount).toBe(1);
  });
});
