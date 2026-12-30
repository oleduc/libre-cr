// Fixture page interception helper.
//
// We don't run an actual HTTP(S) server. Instead, we use Playwright's
// `BrowserContext.route()` to fulfill requests to `https://github.com/**`
// with the fixture HTML/CSS that ship in `e2e-browser/fixtures/`. This is
// the cleanest way to satisfy the extension manifest's
// `matches: ["*://github.com/*"]` content-script pattern without touching the
// build.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext } from "@playwright/test";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "../fixtures");

/** One page per GitHub layout we read. The two diff pages show the same files
 *  and lines, so a test can run on both. */
const PAGES = {
  "/foo/bar/pulls": "pr-list.html",
  "/foo/bar/pull/1/files": "classic.html",
  "/foo/bar/pull/2/changes": "changes.html",
  "/foo/bar/pull/3": "overview.html",
  // Where the extension looks for the comments the Overview doesn't carry.
  "/foo/bar/pull/3/changes": "changes.html",
};

/** What our github.com answers for `path`, or null for a 404. */
export function fixture(path: string): { type: string; body: string } | null {
  const css = path === "/__fixture__/page.css";
  const file = css ? "page.css" : PAGES[path as keyof typeof PAGES];
  if (!file) return null;
  return {
    type: `${css ? "text/css" : "text/html"}; charset=utf-8`,
    body: readFileSync(resolve(FIXTURES, file), "utf8"),
  };
}

const at = (path: keyof typeof PAGES) => `https://github.com${path}`;

export const DIFF_PAGES = {
  classic: at("/foo/bar/pull/1/files"),
  changes: at("/foo/bar/pull/2/changes"),
};
export const OVERVIEW_URL = at("/foo/bar/pull/3");
export const PR_LIST_URL = at("/foo/bar/pulls");
/** For tests that need a PR page but don't care which layout. */
export const FIXTURE_PR_URL = DIFF_PAGES.changes;

/**
 * Install request interception so navigating to one of the `PAGES`
 * serves the fixture page, and `<link href="/__fixture__/page.css">`
 * loads the local stylesheet. Anything else under github.com 404s — tests
 * that need a real subresource should add their own routes.
 */
export async function interceptGithub(context: BrowserContext): Promise<void> {
  await context.route("https://github.com/**", async (route) => {
    const url = new URL(route.request().url());
    const page = fixture(url.pathname);
    if (page) {
      await route.fulfill({ status: 200, contentType: page.type, body: page.body });
      return;
    }
    // Default — return an empty 404 so we don't accidentally touch the
    // real internet during a test run.
    await route.fulfill({ status: 404, body: "fixture not handled" });
  });
}
