// A tool result over a context limit reaches the model shortened, with a note
// saying how to read the rest, and it usually does. So the answer carries no
// warning: the call itself says it was cut, for a reviewer who looks into it.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { MessageView } from "../components/Message";
import type { LiveToolPart } from "../utils/chat";
import { answer, call, text } from "./helpers/messages";

describe("a shortened tool result", () => {
  afterEach(() => cleanup());

  const show = (calls: LiveToolPart[]) =>
    render(<MessageView message={answer([...calls, text("It does the thing.")])} />);

  it("is marked on its call and nowhere else", () => {
    show([call("get_pr_diff", { truncated_from: 589499 }), call("read_file")]);
    expect(screen.getByTestId("answer").textContent).not.toMatch(/limit|shortened|589,499/);

    fireEvent.click(screen.getByText("Used 2 tools"));
    expect(screen.getAllByLabelText("shortened")).toHaveLength(1);
    fireEvent.click(screen.getByText("Read the PR's changes"));
    expect(screen.getByText(/truncated from 589,499 chars/)).toBeTruthy();
  });

  it("has no mark when it went through whole", () => {
    show([call("grep"), call("read_file")]);
    fireEvent.click(screen.getByText("Used 2 tools"));
    expect(screen.queryByLabelText("shortened")).toBeNull();
  });
});
