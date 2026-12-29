import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MessageView } from "../components/Message";
import { createPresentationManager } from "../utils/presentation";
import { diffFile } from "./helpers/diff";
import { answer, call, text } from "./helpers/messages";

const FIXTURE = diffFile("src/a.ts", { 1: "a", 2: "b" });

const steps = [1, 2].map((n) => ({
  tool: "highlight_lines",
  input: { file: "src/a.ts", start_line: n, end_line: n },
}));
const answered = () =>
  answer([...steps.map((s) => call(s.tool, { input: s.input })), text("because")]);

describe("restoring an answer's effects", () => {
  it("offers the control only when the answer placed effects", () => {
    render(<MessageView message={answer([text("a")])} />);
    expect(screen.queryByTestId("show-presentation")).toBeNull();
    cleanup();

    render(<MessageView message={answered()} onShowPresentation={() => undefined} />);
    expect(screen.getByTestId("show-presentation").textContent).toContain("(2)");
    cleanup();
  });

  it("reports a partial replay rather than claiming the whole answer is shown", async () => {
    const onShow = vi.fn().mockResolvedValue({ applied: 1, total: 2 });
    const { rerender } = render(
      <MessageView message={answered()} onShowPresentation={onShow} />,
    );

    fireEvent.click(screen.getByTestId("show-presentation"));
    await waitFor(() => expect(onShow).toHaveBeenCalledWith("a1", steps));
    // The parent marks this answer as the one on the diff once the replay lands.
    rerender(
      <MessageView message={answered()} onShowPresentation={onShow} presentationActive={true} />,
    );

    expect(screen.getByText("1 of 2 shown")).toBeTruthy();
    cleanup();
  });

  it("replays recorded steps onto a clean page and counts what landed", async () => {
    document.body.innerHTML = FIXTURE;
    const m = createPresentationManager();

    const result = await m.replaySteps([
      { tool: "highlight_lines", input: { file: "src/a.ts", start_line: 1, end_line: 1 } },
      // A file the diff no longer shows: recorded, but it cannot land now.
      { tool: "highlight_lines", input: { file: "gone.ts", start_line: 1, end_line: 1 } },
    ]);

    expect(result).toEqual({ applied: 1, total: 2 });
    expect(document.querySelectorAll('[data-libre-cr-tag="highlight"]').length).toBe(1);

    // Showing another answer replaces the first — two answers' highlights on
    // one diff cannot be told apart.
    await m.replaySteps([
      { tool: "highlight_lines", input: { file: "src/a.ts", start_line: 2, end_line: 2 } },
    ]);
    const rows = document.querySelectorAll('[data-libre-cr-tag="highlight"]');
    expect(rows.length).toBe(1);
    expect(rows[0]!.querySelector("td")?.getAttribute("data-line-number")).toBe("2");
  });

  it("names the one answer whose effects are on the diff", async () => {
    const onShow = vi.fn().mockResolvedValue({ applied: 2, total: 2 });
    const { rerender } = render(
      <MessageView message={answered()} onShowPresentation={onShow} presentationActive={false} />,
    );
    expect(screen.getByTestId("show-presentation").textContent).toContain("Show on diff");

    fireEvent.click(screen.getByTestId("show-presentation"));
    await waitFor(() => expect(onShow).toHaveBeenCalled());
    rerender(
      <MessageView message={answered()} onShowPresentation={onShow} presentationActive={true} />,
    );
    expect(screen.getByTestId("show-presentation").textContent).toContain("On the diff");
    expect(screen.getByText("on the diff")).toBeTruthy();

    // Another answer takes the page: this one must stop claiming it.
    rerender(
      <MessageView message={answered()} onShowPresentation={onShow} presentationActive={false} />,
    );
    expect(screen.getByText("replaced by another answer")).toBeTruthy();
    expect(screen.queryByText("on the diff")).toBeNull();
    cleanup();
  });
});
