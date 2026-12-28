// The classic page as GitHub really serves it (see the fixture's own note).

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { createElement } from "react";

import { SelectionLayer } from "../../components/SelectionLayer";
import { selectionFromThread } from "../../utils/github/comments";
import { codeOf, textOfLines } from "../../utils/github/diff";
import { scrapePr } from "../../utils/github/scrape";

const PAGE = readFileSync("e2e-browser/fixtures/classic.html", "utf8");

describe("GitHub's classic page", () => {
  beforeEach(() => {
    document.body.innerHTML = new DOMParser().parseFromString(PAGE, "text/html").body.innerHTML;
    history.replaceState(null, "", "/foo/bar/pull/1/files");
  });

  it("reads what the page says about the PR", () => {
    const { data } = scrapePr();
    expect(data).toMatchObject({
      owner: "foo",
      repo: "bar",
      number: 1,
      title: "feat: bcrypt migration",
      author: "octocat",
      files_changed: ["src/auth.ts", "src/users.ts"],
    });
    expect(data.description).toContain("md5 to bcrypt");
  });

  it("reads the branch, not the owner, of a PR from a fork", () => {
    const { data } = scrapePr();
    expect(data).toMatchObject({ base_branch: "main", head_branch: "feature/bcrypt" });
  });

  it("reads the branches of a merged PR in the same repository", () => {
    // Merged pages don't mark the base ref, and name no owner.
    document.querySelector(".base-ref")!.classList.remove("base-ref");
    for (const ref of document.querySelectorAll(".commit-ref a")) {
      ref.innerHTML = ref.lastElementChild!.outerHTML;
    }
    const { data } = scrapePr();
    expect(data).toMatchObject({ base_branch: "main", head_branch: "feature/bcrypt" });
  });

  it("reads the head commit from a file's link, never a deleted file's", () => {
    expect(scrapePr().data.head_sha).toBe("23761e53f69b7428f62b2878705ded0c6e8516da");
    document.querySelectorAll(".file").forEach((f) => f.setAttribute("data-file-deleted", "true"));
    expect(scrapePr().data.head_sha).toBeNull();
  });

  it("prefers the head commit the page states", () => {
    // Add a meta tag to <head>.
    const meta = document.createElement("meta");
    meta.setAttribute("name", "octolytics-dimension-pull_request_head_sha");
    meta.setAttribute("content", "deadbeefcafe0000");
    document.head.appendChild(meta);
    const out = scrapePr();
    expect(out.data.head_sha).toBe("deadbeefcafe0000");
    meta.remove();
  });

  it("quotes the side that was asked for when both have the line number", () => {
    expect(textOfLines("src/auth.ts", 11, 11, document, "right")).toBe(
      "  return hashPassword(user.password);",
    );
    expect(textOfLines("src/auth.ts", 11, 11, document, "left")).toBe("const legacy = md5");
    // An unchanged line, by its old number.
    expect(textOfLines("src/auth.ts", 10, 10, document, "left")).toBe("}");
  });

  it("quotes the deleted line that was clicked, and numbers an unchanged one as the PR does", () => {
    const onSelect = vi.fn();
    render(createElement(SelectionLayer, { onSelect }));
    const click = (text: string) => {
      const cells = Array.from(document.querySelectorAll("td.blob-code"));
      fireEvent.click(codeOf(cells.find((c) => c.textContent!.includes(text))!));
      return onSelect.mock.lastCall![0];
    };
    expect(click("legacy")).toMatchObject({ line: 11, text: "const legacy = md5" });
    expect(click("function login")).toMatchObject({ line: 10 });
  });
});

// The classic Conversation-tab DOM, read off a live PR: the thread carries its
// own hunk, and the annotated line is its *last* numbered row.
function timelineThread(comments: { login: string; body: string }[], deletion = false): string {
  const cls = deletion ? "blob-num blob-num-deletion" : "blob-num blob-num-addition";
  return `
  <div class="review-thread-component js-comment-container js-resolvable-timeline-thread-container" data-resolved="false">
    <a class="text-mono" href="/o/r/pull/1/files#diff-abc">src/provider.rs</a>
    <table>
      <tr><td class="${cls} empty-cell"></td><td class="${cls}" data-line-number="34"></td></tr>
      <tr><td class="${cls} empty-cell"></td><td class="${cls}" data-line-number="36"></td></tr>
    </table>
    ${comments
      .map(
        (c) => `<div id="discussion_r${3872880867 + comments.indexOf(c)}" class="timeline-comment-group">
          <a class="author" href="/${c.login}">${c.login}</a>
          <div class="comment-body">${c.body}</div>
        </div>`,
      )
      .join("")}
  </div>`;
}

describe("selectionFromThread — Conversation tab", () => {
  it("reads the path from the header link and the line from the hunk's last row", () => {
    document.body.innerHTML = timelineThread([
      { login: "coderabbitai[bot]", body: "Concern." },
      { login: "oleduc", body: "Addressed." },
    ]);
    const sel = selectionFromThread(
      document.querySelector(".js-resolvable-timeline-thread-container")!,
    );
    expect(sel).toEqual({
      kind: "comment",
      comment_id: "3872880867",
      file: "src/provider.rs",
      line: 36,
      side: "right",
      comments: [
        { author: "coderabbitai[bot]", body: "Concern." },
        { author: "oleduc", body: "Addressed." },
      ],
    });
  });

  it("carries the old side for a deleted-line thread", () => {
    document.body.innerHTML = timelineThread([{ login: "r", body: "gone?" }], true);
    expect(
      selectionFromThread(document.querySelector(".js-resolvable-timeline-thread-container")!),
    ).toMatchObject({ side: "left", line: 36 });
  });

  it("returns null for a collapsed thread whose body has not loaded", () => {
    // A resolved thread on the Conversation tab is deferred: header only.
    document.body.innerHTML =
      '<div class="js-resolvable-timeline-thread-container" data-resolved="true" data-deferred-content-url="/x">' +
      '<a class="text-mono" href="#">src/a.rs</a></div>';
    expect(
      selectionFromThread(document.querySelector(".js-resolvable-timeline-thread-container")!),
    ).toBeNull();
  });
});
