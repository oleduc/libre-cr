// The classic page as GitHub really serves it (see the fixture's own note).

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { createElement } from "react";

import { SelectionLayer } from "../components/SelectionLayer";
import { codeOf, textOfLines } from "../utils/github/diff";
import { scrapePr } from "../utils/github/scrape";

const PAGE = readFileSync("e2e-browser/fixtures/pr-page.html", "utf8");

describe("GitHub's classic page", () => {
  beforeEach(() => {
    document.body.innerHTML = new DOMParser().parseFromString(PAGE, "text/html").body.innerHTML;
    history.replaceState(null, "", "/foo/bar/pull/1/files");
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
