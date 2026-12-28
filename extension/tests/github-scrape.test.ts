import { beforeEach, describe, expect, it } from "vitest";

import { scrapePr } from "../utils/github/scrape";

const FIXTURE = `
<div class="gh-header">
  <h1 class="gh-header-title"><span class="js-issue-title">feat: bcrypt migration</span></h1>
  <div class="gh-header-meta">
    <a class="author">octocat</a>
    <span class="commit-ref"><span class="css-truncate-target">main</span></span>
    <span class="commit-ref head-ref"><span class="css-truncate-target">feature/bcrypt</span></span>
  </div>
</div>
<div class="pull-discussion-timeline">
  <div class="markdown-body">Migrate from md5 to bcrypt for password hashing.</div>
</div>
<div class="file" data-tagsearch-path="src/auth.ts"></div>
<div class="file" data-tagsearch-path="src/users.ts"></div>
`;

describe("scrapePr", () => {
  beforeEach(() => {
    document.body.innerHTML = FIXTURE;
    // Patch location.pathname for owner/repo/number resolution.
    history.replaceState(null, "", "/octocat/repo/pull/42");
  });

  it("extracts title, description, author, branches, and files", () => {
    const out = scrapePr();
    expect(out.data.title).toBe("feat: bcrypt migration");
    expect(out.data.description).toContain("md5 to bcrypt");
    expect(out.data.author).toBe("octocat");
    expect(out.data.head_branch).toBe("feature/bcrypt");
    expect(out.data.base_branch).toBe("main");
    expect(out.data.files_changed).toEqual(["src/auth.ts", "src/users.ts"]);
    expect(out.data.owner).toBe("octocat");
    expect(out.data.repo).toBe("repo");
    expect(out.data.number).toBe(42);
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
    document.querySelector(".commit-ref:not(.head-ref)")!.remove();
    const out = scrapePr();
    expect(out.data.head_branch).toBe("feature/bcrypt");
    expect(out.warnings.some((w) => w.includes("missing base/head"))).toBe(true);
  });

  it("extracts head_sha from the octolytics meta tag", () => {
    // Add a meta tag to <head>.
    const meta = document.createElement("meta");
    meta.setAttribute("name", "octolytics-dimension-pull_request_head_sha");
    meta.setAttribute("content", "deadbeefcafe0000");
    document.head.appendChild(meta);
    const out = scrapePr();
    expect(out.data.head_sha).toBe("deadbeefcafe0000");
    meta.remove();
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
