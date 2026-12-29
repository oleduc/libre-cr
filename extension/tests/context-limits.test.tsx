// Exceeding a context cap deliberately does NOT fail the answer — the daemon
// truncates the tool result and reports it — so this visible notice is the only
// thing that stops a shortened answer from looking complete.
//
// The caps themselves are edited in the daemon's own config UI (/config-ui),
// not here: the daemon enforces them and must keep them without the extension.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { MessageView } from "../components/Message";
import type { LiveToolPart } from "../utils/chat";
import { answer, call, text } from "./helpers/messages";

describe("truncation notice", () => {
  afterEach(() => cleanup());

  const answerWith = (calls: LiveToolPart[]) => answer([...calls, text("It does the thing.")]);

  it("tells the reviewer when a result was shortened, and by how much", () => {
    render(
      <MessageView
        message={answerWith([
          call("get_pr_diff", { truncated_from: 589499 }),
          call("read_file"),
        ])}
      />,
    );
    const notice = screen.getByTestId("truncation-notice");
    expect(notice.textContent).toMatch(/1 tool result hit the context limits/);
    expect(notice.textContent).toMatch(/589,499 chars/);
    // And the call itself is marked, so it's clear which one was cut.
    fireEvent.click(screen.getByText("Used 2 tools"));
    fireEvent.click(screen.getByText("Read the PR's changes"));
    expect(screen.getByText(/truncated from 589,499 chars/)).toBeTruthy();
    expect(screen.getAllByLabelText("shortened")).toHaveLength(1);
  });

  it("stays silent when everything fit", () => {
    render(<MessageView message={answerWith([call("grep")])} />);
    expect(screen.queryByTestId("truncation-notice")).toBeNull();
  });

  it("counts every shortened result", () => {
    render(
      <MessageView
        message={answerWith([
          call("get_pr_diff", { truncated_from: 500000 }),
          call("grep", { truncated_from: 31259 }),
        ])}
      />,
    );
    expect(screen.getByTestId("truncation-notice").textContent).toMatch(
      /2 tool results hit the context limits and were shortened/,
    );
  });
});
