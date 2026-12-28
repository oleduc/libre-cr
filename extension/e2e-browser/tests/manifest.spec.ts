// The options page must open in a tab: Chrome's embedded options dialog
// closes as soon as it loses focus, which loses a half-typed pairing code.
// WXT reads this from a <meta> tag in options/index.html and silently ignores
// `options_ui` in wxt.config.ts, so check the built manifest.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test, expect } from "@playwright/test";
import { BUILT_EXT_PATH } from "../helpers/browser";

test("the built manifest opens the options page in a tab", () => {
  const manifest = JSON.parse(readFileSync(resolve(BUILT_EXT_PATH, "manifest.json"), "utf8"));
  expect(manifest.options_ui).toEqual({ page: "options.html", open_in_tab: true });
});
