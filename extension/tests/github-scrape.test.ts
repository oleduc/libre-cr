import { beforeEach, describe, expect, it } from "vitest";

import { scrapePr } from "../utils/github/scrape";
import { diffFile } from "./helpers/diff";

const FIXTURE = diffFile("src/auth.ts", { 1: "x" });

describe("scrapePr", () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE;
    // Patch location.pathname for owner/repo/number resolution.
    history.replaceState(null, "", "/octocat/repo/pull/42");
  });

  it("yields nulls for missing fields without throwing", () => {
    document.body.innerHTML = "<div></div>";
    const out = scrapePr();
    expect(out.data.title).toBeNull();
    expect(out.data.description).toBeNull();
    expect(out.warnings.length).toBeGreaterThan(0);
  });

  it("warns when only one branch can be read", () => {
    // The daemon cannot compute a diff without the base branch.
    document.body.innerHTML = '<a class="x__branchName__y" href="/octocat/repo/tree/main">main</a>';
    expect(scrapePr().warnings.some((w) => w.includes("missing base/head"))).toBe(true);
  });
});

describe("review-comment warnings", () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE;
  });

  it("does not warn about comments on a page that cannot carry them", () => {
    // The Conversation tab's payload has no `pullRequestsChangesRoute`, so
    // there is nothing to read and nothing wrong. Warning there is a false
    // alarm the reviewer cannot tell from a real one.
    history.replaceState(null, "", "/octocat/repo/pull/42");
    expect(scrapePr().warnings.some((w) => w.includes("review comments"))).toBe(false);
  });

  it("warns on the diff view, where the payload should have carried them", () => {
    history.replaceState(null, "", "/octocat/repo/pull/42/files");
    expect(scrapePr().warnings.some((w) => w.includes("review comments"))).toBe(true);
  });
});
