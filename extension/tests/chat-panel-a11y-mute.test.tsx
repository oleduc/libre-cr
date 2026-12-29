import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { DaemonClient } from "../utils/daemon/client";
import { diffFile } from "./helpers/diff";
import { ChatPanel } from "../components/ChatPanel";
import { ExportDialog } from "../components/ExportDialog";
import { getKey } from "../utils/daemon/storage";

// Controllable stand-in for `ChatSession` so tests can feed server frames
// (e.g. `presentation_call`) into a mounted ChatPanel.
const { fakeSessions } = vi.hoisted(() => ({
  fakeSessions: [] as Array<{
    init: unknown;
    sent: Array<{ call_id: string; ok: boolean; error?: string }>;
    emit: (frame: { type: string; [k: string]: unknown }) => void;
    finish: () => void;
  }>,
}));

vi.mock("../utils/daemon/ws", async (importOriginal) => {
  const original = await importOriginal<typeof import("../utils/daemon/ws")>();
  class FakeChatSession {
    handlers = new Map<string, Set<(f: unknown) => void>>();
    sent: Array<{ call_id: string; ok: boolean; error?: string }> = [];
    init: unknown = null;
    private resolveOpen: (() => void) | null = null;

    on(type: string, h: (f: unknown) => void) {
      let set = this.handlers.get(type);
      if (!set) {
        set = new Set();
        this.handlers.set(type, set);
      }
      set.add(h);
      return () => set!.delete(h);
    }
    onAny() {
      return () => {};
    }
    stop() {}
    onClose() {
      return () => {};
    }
    send(init: unknown): Promise<void> {
      this.init = init;
      fakeSessions.push({
        init,
        sent: this.sent,
        emit: (frame) => {
          for (const h of this.handlers.get(frame.type) ?? []) h(frame);
        },
        finish: () => this.resolveOpen?.(),
      });
      return new Promise<void>((r) => {
        this.resolveOpen = r;
      });
    }
    sendPresentationResult(call_id: string, ok: boolean, _result?: unknown, error?: string) {
      this.sent.push({ call_id, ok, error });
    }
    close() {}
  }
  return { ...original, ChatSession: FakeChatSession };
});

function mockClient(): DaemonClient {
  const fetchFn = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/v1/verbs")) {
      return Promise.resolve(
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response("{}", { status: 200 }));
  });
  return new DaemonClient(
    { endpoint: "http://127.0.0.1:1", token: "t" },
    { fetch: fetchFn as unknown as typeof fetch },
  );
}

describe("ChatPanel — aria-live + mute toggle (I16/I18)", () => {
  afterEach(() => cleanup());

  it("conversation pane is annotated as a polite live region", async () => {
    const { container } = render(
      <ChatPanel
        client={mockClient()}
        sessionId="s"
        prSlug="x/y#1"
        selection={null}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    const conv = container.querySelector('[data-testid="conversation"]');
    expect(conv).not.toBeNull();
    expect(conv!.getAttribute("aria-live")).toBe("polite");
    expect(conv!.getAttribute("role")).toBe("log");
  });

  it("clicking the mute toggle persists the per-session preference", async () => {
    render(
      <ChatPanel
        client={mockClient()}
        sessionId="sess-mute"
        prSlug="x/y#1"
        selection={null}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByTestId("open-menu"));
    const item = await screen.findByTestId("toggle-mute-presentations");
    expect(item.getAttribute("aria-checked")).toBe("true"); // answers may mark the diff

    fireEvent.click(item);
    expect(item.getAttribute("aria-checked")).toBe("false");

    await waitFor(async () => {
      const map = (await getKey("session.presentations_muted")) ?? {};
      expect(map["sess-mute"]).toBe(true);
    });
  });

  it("muted session receiving a presentation_call applies no DOM effect (E1)", async () => {
    fakeSessions.length = 0;
    // Page-DOM diff fixture that `highlight_lines` would tag if executed.
    const container = document.createElement("div");
    container.innerHTML = diffFile("src/main.rs", { 1: "fn main() {}" });
    document.body.appendChild(container);

    render(
      <ChatPanel
        client={mockClient()}
        sessionId="sess-mute-gate"
        prSlug="x/y#1"
        selection={null}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );

    // Mute, then ask a question.
    fireEvent.click(screen.getByTestId("open-menu"));
    fireEvent.click(await screen.findByTestId("toggle-mute-presentations"));
    const textarea = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(textarea, { target: { value: "highlight something" } });
    fireEvent.click(screen.getByLabelText("Send"));

    await waitFor(() => expect(fakeSessions.length).toBe(1));
    const sess = fakeSessions[0]!;
    // The message frame carries the daemon-side flag too.
    expect((sess.init as { mute_presentations?: boolean }).mute_presentations).toBe(true);

    // Daemon misbehaves (ignores the flag) and emits a presentation call.
    sess.emit({
      type: "presentation_call",
      call_id: "c1",
      tool: "highlight_lines",
      input: { file: "src/main.rs", start_line: 1, end_line: 1 },
    });

    // Local gate: no DOM effect applied, call answered with presentation_muted.
    expect(document.querySelectorAll("[data-libre-cr-effect-id]").length).toBe(0);
    expect(sess.sent).toEqual([
      { call_id: "c1", ok: false, error: "presentation_muted" },
    ]);

    await act(async () => sess.finish());
    container.remove();
  });
});

describe("ExportDialog — focus trap & dialog semantics (I18)", () => {
  afterEach(() => cleanup());

  it("has role=dialog and is named by its title", () => {
    const client = new DaemonClient(
      { endpoint: "http://127.0.0.1:1", token: "t" },
      { fetch: (() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch },
    );
    render(<ExportDialog client={client} sessionId="s1" open onOpenChange={() => {}} />);
    expect(screen.getByRole("dialog", { name: "Export review draft" })).toBeTruthy();
  });

  it("closes when Escape is pressed", () => {
    const client = new DaemonClient(
      { endpoint: "http://127.0.0.1:1", token: "t" },
      { fetch: (() => Promise.resolve(new Response("{}", { status: 200 }))) as unknown as typeof fetch },
    );
    const onOpenChange = vi.fn();
    render(<ExportDialog client={client} sessionId="s1" open onOpenChange={onOpenChange} />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange.mock.calls[0]![0]).toBe(false);
  });
});
