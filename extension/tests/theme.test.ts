import { afterEach, expect, it, vi } from "vitest";

import { currentTheme, watchTheme } from "../utils/theme";

const html = document.documentElement;
const page = (colorMode: string, lightTheme: string, darkTheme: string) =>
  Object.assign(html.dataset, { colorMode, lightTheme, darkTheme });
const system = (dark: boolean) =>
  vi.stubGlobal("matchMedia", () => ({
    matches: dark,
    addEventListener() {},
    removeEventListener() {},
  }));

afterEach(() => {
  vi.unstubAllGlobals();
  html.removeAttribute("style");
  for (const key of Object.keys(html.dataset)) delete html.dataset[key];
});

it("follows the page's theme", () => {
  page("light", "light", "dark");
  expect(currentTheme("system").dark).toBe(false);
  page("dark", "light", "dark_dimmed");
  expect(currentTheme(undefined).dark).toBe(true);
  // A dark theme can be chosen for the day.
  page("light", "dark_high_contrast", "dark");
  expect(currentTheme("system").dark).toBe(true);
});

it("follows the system when the page does", () => {
  page("auto", "light", "dark");
  system(true);
  expect(currentTheme("system").dark).toBe(true);
  system(false);
  expect(currentTheme("system").dark).toBe(false);
});

it("takes the page's colours if it has them, unless the options choose the theme", () => {
  page("dark", "light", "dark");
  expect(currentTheme("system")).toEqual({ dark: true, fromPage: false });
  html.style.setProperty("--bgColor-default", "#000");
  expect(currentTheme("system")).toEqual({ dark: true, fromPage: true });
  expect(currentTheme("light")).toEqual({ dark: false, fromPage: false });
});

it("notices a change of theme", async () => {
  const onChange = vi.fn();
  const stop = watchTheme(onChange);
  page("dark", "light", "dark");
  await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
  stop();
  onChange.mockClear();
  page("light", "light", "dark");
  await new Promise((r) => setTimeout(r, 10));
  expect(onChange).not.toHaveBeenCalled();
});
