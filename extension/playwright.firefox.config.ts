// The Firefox check. Playwright can't load an extension into Firefox, so it is
// only the test runner here; see `e2e-firefox/firefox.ts` for the browser.
//
// Run with `pnpm test:firefox`, which builds the extension first.

import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e-firefox",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: process.env.CI ? [["list"], ["github"]] : [["list"]],
});
