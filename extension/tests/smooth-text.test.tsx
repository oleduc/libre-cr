import { afterEach, expect, it, vi } from "vitest";
import { cleanup, renderHook, waitFor } from "@testing-library/react";

import { useSmoothText } from "../utils/smooth-text";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const reveal = (text: string, live: boolean) =>
  renderHook(({ text, live }) => useSmoothText(text, live), { initialProps: { text, live } });

const motion = (reduced: boolean) => vi.stubGlobal("matchMedia", () => ({ matches: reduced }));

it("reveals text that is being written bit by bit, and all of it in the end", async () => {
  motion(false);
  const long = "word ".repeat(100);
  const { result, rerender } = reveal("", true);
  rerender({ text: long, live: true });
  expect(result.current.length).toBeLessThan(long.length);
  // Also when the answer ends before the reveal does.
  rerender({ text: long, live: false });
  expect(result.current.length).toBeLessThan(long.length);
  await waitFor(() => expect(result.current).toBe(long), { timeout: 5000 });
});

it("shows text from the history at once", () => {
  expect(reveal("all of it", false).result.current).toBe("all of it");
});

it("shows it as it comes to whoever asks for less motion", () => {
  motion(true);
  expect(reveal("all of it", true).result.current).toBe("all of it");
});
