// Which theme the panel is in: GitHub's, unless the options say otherwise.

import type { StorageShape } from "./daemon/storage";

export interface Theme {
  dark: boolean;
  /** Take the colours from the page's own variables. */
  fromPage: boolean;
}

type ThemeOverride = StorageShape["ui.theme_override"];

const darkSystem = () => window.matchMedia?.("(prefers-color-scheme: dark)");

export function currentTheme(override: ThemeOverride): Theme {
  if (override === "light" || override === "dark") {
    return { dark: override === "dark", fromPage: false };
  }
  // GitHub: `data-color-mode` is light, dark or auto, and names which of the
  // two chosen themes is on. The one for the day can be a dark one.
  const html = document.documentElement;
  const { colorMode, lightTheme, darkTheme } = html.dataset;
  const mode =
    colorMode === "light" || colorMode === "dark"
      ? colorMode
      : darkSystem()?.matches
        ? "dark"
        : "light";
  const theme = (mode === "dark" ? darkTheme : lightTheme) ?? mode;
  return {
    dark: theme.startsWith("dark"),
    fromPage: getComputedStyle(html).getPropertyValue("--bgColor-default") !== "",
  };
}

/** Call `onChange` whenever the page's theme may have changed. */
export function watchTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributeFilter: ["data-color-mode", "data-light-theme", "data-dark-theme"],
  });
  const system = darkSystem();
  system?.addEventListener("change", onChange);
  return () => {
    observer.disconnect();
    system?.removeEventListener("change", onChange);
  };
}
