// The settings page must open in a tab: Chrome's embedded options dialog
// closes as soon as it loses focus, which loses a half-typed pairing code.
// WXT reads this from a <meta> tag in options/index.html and silently ignores
// `options_ui` in wxt.config.ts, so check the built manifest.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test, expect } from "@playwright/test";
import { BUILT_EXT_PATH } from "../helpers/browser";

test("the built manifest opens the settings page in a tab", () => {
  const manifest = JSON.parse(readFileSync(resolve(BUILT_EXT_PATH, "manifest.json"), "utf8"));
  expect(manifest.options_ui).toEqual({ page: "options.html", open_in_tab: true });
});

test("only a development build can reload itself", () => {
  const built = (name: string) => resolve(BUILT_EXT_PATH, name);
  const canReload = readFileSync(built("background.js"), "utf8").includes("libre-cr:check-build");
  expect(existsSync(built("build-id.txt"))).toBe(canReload);
  // A developer's own build may have the flag on; CI builds what users get.
  if (process.env.CI) expect(canReload).toBe(false);
});
