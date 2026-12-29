import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { DaemonClient } from "../utils/daemon/client";
import { ChatPanel } from "../components/ChatPanel";
import { answer, done, note, text } from "./helpers/messages";

const VERBS = [
  {
    id: "find_callers",
    label: "Find callers",
    required_selection: "symbol" as const,
    description: "",
    suggested_tools: [],
  },
  {
    id: "explain",
    label: "Explain",
    required_selection: "file" as const,
    description: "What does this do?",
    suggested_tools: [],
  },
];

const actionsReady = () =>
  waitFor(() => {
    const button = screen.getByTestId<HTMLButtonElement>("open-actions");
    expect(button.disabled).toBe(false);
    return button;
  });

async function openActions(): Promise<HTMLElement[]> {
  fireEvent.click(await actionsReady());
  return screen.findAllByRole("menuitem");
}

function mockClient(): DaemonClient {
  const fetchFn = vi.fn().mockImplementation((url: string) => {
    if (url.endsWith("/v1/verbs")) {
      return Promise.resolve(
        new Response(JSON.stringify(VERBS), {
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

// Fake WS transport: captures the frames each message sends and lets tests
// answer with server frames.
interface FakeWs {
  url: string;
  readyState: number;
  sent: string[];
  onopen?: () => void;
  onmessage?: (ev: { data: string }) => void;
  onerror?: () => void;
  onclose?: (ev: { reason?: string }) => void;
  send(s: string): void;
  close(): void;
}
const fakeSockets = vi.hoisted(() => [] as FakeWs[]);
vi.mock("../utils/daemon/proxy", () => ({
  daemonWsFactory: () => (url: string) => {
    const ws: FakeWs = {
      url,
      readyState: 0,
      sent: [],
      send(s: string) {
        this.sent.push(s);
      },
      close() {},
    };
    fakeSockets.push(ws);
    return ws;
  },
}));

describe("ChatPanel", () => {
  afterEach(() => cleanup());

  it("keeps captions hidden across renders until they are switched back on", async () => {
    render(
      <ChatPanel
        client={mockClient()}
        sessionId="s"
        prSlug="o/r#1"
        selection={null}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    await actionsReady();
    const hidden = () => document.documentElement.classList.contains("libre-cr-hide-labels");
    fireEvent.click(screen.getByTestId("open-menu"));
    fireEvent.click(await screen.findByTestId("toggle-captions"));
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "re-render" } });
    expect(hidden()).toBe(true);
    fireEvent.click(screen.getByTestId("toggle-captions"));
    expect(hidden()).toBe(false);
  });

  it("lists the actions of /v1/verbs, and says what one still needs", async () => {
    const client = mockClient();
    render(
      <ChatPanel
        client={client}
        sessionId="s"
        prSlug="x/y#1"
        selection={{ kind: "line", file: "src/a.ts", line: 7 }}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    const actions = await openActions();
    expect(actions.map((a) => a.textContent)).toEqual([
      "Find callersCmd/Ctrl-click a name in the diff first",
      "ExplainWhat does this do?",
    ]);
    expect(actions.map((a) => a.getAttribute("aria-disabled"))).toEqual(["true", null]);
  });

  it("shows selection label when a selection is present", async () => {
    const client = mockClient();
    render(
      <ChatPanel
        client={client}
        sessionId="s"
        prSlug="x/y#1"
        selection={{ kind: "line", file: "src/a.ts", line: 7 }}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    expect((await screen.findByTestId("selection")).textContent).toBe("src/a.ts:7");
  });
});

describe("ChatPanel conversation", () => {
  afterEach(() => cleanup());

  async function askOnce(text: string): Promise<FakeWs> {
    const before = fakeSockets.length;
    const box = screen.getByRole("textbox", { name: "Message" });
    fireEvent.change(box, { target: { value: text } });
    fireEvent.click(screen.getByLabelText("Send"));
    await waitFor(() => expect(fakeSockets.length).toBe(before + 1));
    const ws = fakeSockets[fakeSockets.length - 1]!;
    ws.readyState = 1;
    ws.onopen?.();
    await waitFor(() => expect(ws.sent.length).toBe(1));
    return ws;
  }

  const mount = (props: Partial<Parameters<typeof ChatPanel>[0]> = {}) =>
    render(
      <ChatPanel
        client={mockClient()}
        sessionId="s"
        prSlug="x/y#1"
        selection={null}
        onClearSelection={() => {}}
        onClose={() => {}}
        {...props}
      />,
    );
  const receive = (ws: FakeWs, frame: object) =>
    act(async () => ws.onmessage?.({ data: JSON.stringify(frame) }));

  it("sends only the new message with its context, and shows the answer under the history", async () => {
    fakeSockets.length = 0;
    const selection = { kind: "line" as const, file: "src/a.ts", line: 7 };
    mount({
      selection,
      initialMessages: [answer([text("an earlier answer")], { key: "t_0", id: "t_0" })],
    });
    await actionsReady();

    const ws = await askOnce("why?");
    expect(ws.url).toContain("/v1/sessions/s/chat");
    expect(JSON.parse(ws.sent[0]!)).toEqual({
      type: "message",
      parts: [
        { type: "context", selection },
        { type: "text", text: "why?" },
      ],
    });
    expect(screen.getByTestId("user-message").textContent).toContain("src/a.ts:7");
    await receive(ws, { type: "text_delta", text: "Beca" });
    expect(await screen.findByText("Beca")).toBeTruthy();
    await receive(ws, done("Because."));
    expect(await screen.findByText("Because.")).toBeTruthy();
    expect(screen.getByText("an earlier answer")).toBeTruthy();
    expect(screen.getByLabelText("Send")).toBeTruthy();
  });

  it("Stop ends the answer, keeps what it wrote and frees the box", async () => {
    mount();
    await actionsReady();
    const ws = await askOnce("explain");
    await receive(ws, { type: "text_delta", text: "So far" });
    fireEvent.click(screen.getByLabelText("Stop"));
    expect(JSON.parse(ws.sent[1]!)).toEqual({ type: "stop" });
    await receive(ws, done("So far", { status: "stopped" }));
    expect(await screen.findByText("So far")).toBeTruthy();
    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.getByLabelText("Send")).toBeTruthy();
  });

  it("says what it is waiting for, and sums it up once the answer goes on", async () => {
    mount();
    await actionsReady();
    const ws = await askOnce("why?");
    const working = () => screen.queryByTestId("working")?.textContent;
    expect(working()).toBe("Thinking…");
    const input = { file: "src/a.ts" };
    await receive(ws, { type: "tool_call", call_id: "c1", name: "read_file", input });
    expect(working()).toBe("Reading a.ts…");
    const result = { status: "ok", preview: "1: x", result_chars: 4, duration_ms: 1 };
    await receive(ws, { type: "tool_result", call_id: "c1", ...result });
    expect(working()).toBe("Read a.ts…");
    await receive(ws, { type: "tool_call", call_id: "c2", name: "grep", input: { pattern: "x" } });
    expect(working()).toBe("Searching for x…");
    await receive(ws, { type: "tool_result", call_id: "c2", ...result });
    await receive(ws, { type: "text_delta", text: "So" });
    expect(working()).toBeUndefined();
    expect(screen.getByText("Used 2 tools")).toBeTruthy();
  });

  it("lets the next message be written, not sent, while an answer comes in", async () => {
    mount();
    await actionsReady();
    const ws = await askOnce("one");
    const box = screen.getByLabelText("Message") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "two" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getAllByTestId("user-message")).toHaveLength(1);
    expect(box.value).toBe("two");
    await receive(ws, done("ok"));
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getAllByTestId("user-message")).toHaveLength(2);
    expect(box.value).toBe("");
  });

  it("keeps the conversation, and the answer coming in, while the panel is closed", async () => {
    const props = {
      client: mockClient(),
      sessionId: "s",
      prSlug: "x/y#1",
      selection: null,
      onClearSelection: () => {},
      onClose: () => {},
    };
    const { rerender } = render(<ChatPanel {...props} open />);
    await actionsReady();
    const ws = await askOnce("one");
    rerender(<ChatPanel {...props} open={false} />);
    await receive(ws, done("Because."));
    rerender(<ChatPanel {...props} open />);
    expect(screen.getByTestId("user-message").textContent).toBe("one");
    expect(await screen.findByText("Because.")).toBeTruthy();
  });

  it("shows a refused message as failed, and a later one still goes out", async () => {
    mount();
    await actionsReady();
    const ws = await askOnce("one");
    await receive(ws, { type: "error", message: "not now", recoverable: false });
    expect(screen.getByText("not now")).toBeTruthy();
    await askOnce("two");
    expect(screen.getAllByTestId("user-message")).toHaveLength(2);
  });

  it("clears the conversation once confirmed, and keeps the notes", async () => {
    const client = mockClient();
    const clear = vi.spyOn(client, "clearConversation").mockRejectedValueOnce(new Error("nope"));
    mount({
      client,
      initialMessages: [answer([text("an old answer")]), note("my finding", "warning")],
    });
    const open = async () => {
      fireEvent.click(screen.getByTestId("open-menu"));
      fireEvent.click(await screen.findByTestId("open-clear"));
      return screen.findByTestId("clear-dialog");
    };
    expect((await open()).textContent).toContain("Your note stays.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("clear-dialog")).toBeNull());
    expect(clear).not.toHaveBeenCalled();

    // A failure leaves everything, and says why.
    await open();
    fireEvent.click(screen.getByTestId("confirm-clear"));
    expect(await screen.findByText("nope")).toBeTruthy();
    expect(screen.getByText("an old answer")).toBeTruthy();

    clear.mockResolvedValueOnce();
    fireEvent.click(screen.getByTestId("confirm-clear"));
    await waitFor(() => expect(screen.queryByText("an old answer")).toBeNull());
    expect(screen.getByText("my finding")).toBeTruthy();
    expect(clear).toHaveBeenCalledWith("s");
    await waitFor(() => expect(screen.queryByTestId("clear-dialog")).toBeNull());

    // Only the note is left: nothing to clear.
    fireEvent.click(screen.getByTestId("open-menu"));
    const item = await screen.findByTestId("open-clear");
    expect(item.getAttribute("aria-disabled")).toBe("true");
  });
});
