import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { DaemonClient } from "../utils/daemon/client";
import { QaPanel } from "../components/QaPanel";
import { answer, done, text } from "./helpers/messages";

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
    description: "",
    suggested_tools: [],
  },
];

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

describe("QaPanel", () => {
  afterEach(() => cleanup());

  it("keeps captions hidden across renders until they are switched back on", async () => {
    render(
      <QaPanel
        client={mockClient()}
        sessionId="s"
        prSlug="o/r#1"
        selection={null}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    await screen.findByText("Explain");
    const hidden = () => document.documentElement.classList.contains("libre-cr-hide-labels");
    fireEvent.click(screen.getByText("Captions on"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "re-render" } });
    expect(hidden()).toBe(true);
    fireEvent.click(screen.getByText("Captions off"));
    expect(hidden()).toBe(false);
  });

  it("renders verbs from /v1/verbs and disables ones the selection doesn't satisfy", async () => {
    const client = mockClient();
    render(
      <QaPanel
        client={client}
        sessionId="s"
        prSlug="x/y#1"
        selection={null}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    // Verbs are async; wait for them.
    const findCallers = await screen.findByText("Find callers");
    const explain = await screen.findByText("Explain");
    expect((findCallers as HTMLButtonElement).disabled).toBe(true);
    expect((explain as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows selection label when a selection is present", async () => {
    const client = mockClient();
    render(
      <QaPanel
        client={client}
        sessionId="s"
        prSlug="x/y#1"
        selection={{ kind: "line", file: "src/a.ts", line: 7 }}
        onClearSelection={() => {}}
        onClose={() => {}}
      />,
    );
    expect(await screen.findByText(/Selection: src\/a\.ts:7/)).toBeTruthy();
  });
});

describe("QaPanel conversation", () => {
  afterEach(() => cleanup());

  async function askOnce(text: string): Promise<FakeWs> {
    const before = fakeSockets.length;
    const box = screen.getByPlaceholderText(/Ask a question/);
    fireEvent.change(box, { target: { value: text } });
    fireEvent.click(screen.getByText(/Ask ▶/));
    await waitFor(() => expect(fakeSockets.length).toBe(before + 1));
    const ws = fakeSockets[fakeSockets.length - 1]!;
    ws.readyState = 1;
    ws.onopen?.();
    await waitFor(() => expect(ws.sent.length).toBe(1));
    return ws;
  }

  const mount = (props: Partial<Parameters<typeof QaPanel>[0]> = {}) =>
    render(
      <QaPanel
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
    await screen.findByText("Explain"); // verbs loaded → panel settled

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
    expect(screen.getByText("Beca")).toBeTruthy();
    await receive(ws, done("Because."));
    expect(screen.getByText("Because.")).toBeTruthy();
    expect(screen.getByText("an earlier answer")).toBeTruthy();
    expect(screen.getByText(/Ask ▶/)).toBeTruthy();
  });

  it("Stop ends the answer, keeps what it wrote and frees the box", async () => {
    mount();
    await screen.findByText("Explain");
    const ws = await askOnce("explain");
    await receive(ws, { type: "text_delta", text: "So far" });
    fireEvent.click(screen.getByText("Stop"));
    expect(JSON.parse(ws.sent[1]!)).toEqual({ type: "stop" });
    await receive(ws, done("So far", { status: "stopped" }));
    expect(screen.getByText("So far")).toBeTruthy();
    expect(screen.getByText("Stopped")).toBeTruthy();
    expect(screen.getByText(/Ask ▶/)).toBeTruthy();
  });

  it("shows a refused message as failed, and a later one still goes out", async () => {
    mount();
    await screen.findByText("Explain");
    const ws = await askOnce("one");
    await receive(ws, { type: "error", message: "not now", recoverable: false });
    expect(screen.getByText("not now")).toBeTruthy();
    await askOnce("two");
    expect(screen.getAllByTestId("user-message")).toHaveLength(2);
  });
});
