import { describe, expect, it, beforeEach } from "vitest";

import {
  enumerateDiffLines,
  ensureFileRendered,
  findRow,
  hitTestLine,
  textOfLines,
} from "../utils/github/diff";
import { highlightLines } from "../utils/presentation/handlers";
import { scrapePr } from "../utils/github/scrape";

// Trimmed from a live github.com/<owner>/<repo>/pull/<n>/changes page (the
// React UI GitHub redirects /files to). Classic-DOM coverage lives in
// github-diff.test.ts / github-scrape.test.ts.
const REACT_UI_FIXTURE = `
<script type="application/json" data-target="react-app.embeddedData">{"payload":{"comparison":{"fullDiff":{"baseOid":"7525479a9576f1ca4c2d04339d78e47ff5ae9b05","headOid":"bd287d51a90d662518bcc96c9df3835aea0dc75c"}}}}</script>
<h1 class="prc-PageHeader-Title"><span class="f1 text-normal markdown-title">increase pool capacity</span><span class="sr-only">- #3502</span></h1>
<div class="d-flex"><a class="PullRequestBranchName-module__branchName__SCtl2" href="/o/r/tree/master">master</a><a class="PullRequestBranchName-module__branchName__SCtl2" href="/o/r/tree/ag/pool">ag/pool</a></div>
<div id="diff-96dc" role="region">
  <table aria-label="Diff for: crates/globset/Cargo.toml" role="grid">
    <tr class="diff-line-row">
      <td class="focusable-grid-cell new-diff-line-number" data-diff-side="left" data-line-number="35">35</td>
      <td class="focusable-grid-cell new-diff-line-number" data-diff-side="right" data-line-number="35">35</td>
      <td class="diff-text-cell focusable-grid-cell" data-diff-side="right" data-line-number="35">[dependencies.regex-automata]</td>
    </tr>
    <tr class="diff-line-row">
      <td class="focusable-grid-cell new-diff-line-number" data-diff-side="left" data-line-number="36">36</td>
      <td class="focusable-grid-cell new-diff-line-number empty-diff-line"></td>
      <td class="diff-text-cell focusable-grid-cell" data-diff-side="left" data-line-number="36">-version = "0.4.0"</td>
    </tr>
    <tr class="diff-line-row">
      <td class="focusable-grid-cell new-diff-line-number empty-diff-line"></td>
      <td class="focusable-grid-cell new-diff-line-number" data-diff-side="right" data-line-number="36">36</td>
      <td class="diff-text-cell focusable-grid-cell" data-diff-side="right" data-line-number="36">+version = "0.4.18"</td>
    </tr>
  </table>
</div>
`;

describe("GitHub React 'changes' UI", () => {
  beforeEach(() => {
    document.body.innerHTML = REACT_UI_FIXTURE;
    history.replaceState(null, "", "/o/r/pull/3502/changes");
  });

  it("scrapes title, base/head, head SHA, and files", () => {
    const { data, warnings } = scrapePr();
    expect(data.title).toBe("increase pool capacity");
    expect(data.base_branch).toBe("master");
    expect(data.head_branch).toBe("ag/pool");
    expect(data.head_sha).toBe("bd287d51a90d662518bcc96c9df3835aea0dc75c");
    expect(data.files_changed).toEqual(["crates/globset/Cargo.toml"]);
    expect(warnings.filter((w) => /selectors may need refresh/.test(w))).toEqual([]);
  });

  // GitHub's Nov 2026 markup: branch-ref classes rehashed
  // (`PullRequestBranchName-module__branchName__SCtl2` →
  // `branchName__a15saO prc-BranchName-BranchName-CMTaU`), which nulled
  // base/head and left `get_pr_diff` with nothing to diff. The payload
  // carries the refs regardless of how the classes are spelled.
  it("reads base/head/author from the embedded payload, not the class names", () => {
    document.body.innerHTML = `
<script type="application/json" data-target="react-app.embeddedData">{"payload":{"pullRequestsChangesRoute":{"pullRequest":{"author":{"login":"marcaube"},"baseBranch":"POKA-30119/token-endpoint-rate-limit","headBranch":"POKA-33407/user-delegated-rate-limit","headSha":"21d5eb9c0ffee0ddba11facade0123456789abcd","number":565,"title":"Per-user rate limit"},"repository":{"defaultBranch":"main"}}}}</script>
<div><a class="branchName__a15saO prc-BranchName-BranchName-CMTaU">POKA-30119/token-endpoint-rate-limit</a></div>`;
    const { data, warnings } = scrapePr();
    expect(data.base_branch).toBe("POKA-30119/token-endpoint-rate-limit");
    expect(data.head_branch).toBe("POKA-33407/user-delegated-rate-limit");
    expect(data.head_sha).toBe("21d5eb9c0ffee0ddba11facade0123456789abcd");
    expect(data.author).toBe("marcaube");
    expect(data.title).toBe("Per-user rate limit");
    expect(warnings.filter((w) => /selectors may need refresh/.test(w))).toEqual([]);
  });

  // The conversation tab serves the same facts under a different route key,
  // next to a `stack` object that also has a `baseBranch` — the wrong one.
  it("picks the pull request over a sibling that only has a base ref", () => {
    document.body.innerHTML = `
<script type="application/json" data-target="react-app.embeddedData">{"payload":{"pullRequestsLayoutRoute":{"stack":{"baseBranch":"main","number":565},"pullRequest":{"baseBranch":"release/2026","headBranch":"fix/thing"}}}}</script>`;
    const { data } = scrapePr();
    expect(data.base_branch).toBe("release/2026");
    expect(data.head_branch).toBe("fix/thing");
  });

  it("enumerates lines with sides and hit-tests / finds rows", () => {
    const lines = enumerateDiffLines();
    expect(lines.map((l) => [l.line, l.side])).toEqual([
      [35, "R"],
      [36, "L"],
      [36, "R"],
    ]);
    expect(lines[0]!.file).toBe("crates/globset/Cargo.toml");

    const delCode = document.querySelectorAll(".diff-text-cell")[1]!.firstChild;
    expect(hitTestLine(delCode)).toEqual({ file: "crates/globset/Cargo.toml", line: 36, side: "L" });

    // Prefers the right/new side when both carry the number.
    const row = findRow("crates/globset/Cargo.toml", 36)!;
    expect(row.textContent).toContain("0.4.18");
    expect(findRow("crates/globset/Cargo.toml", 35)?.textContent).toContain("regex-automata");
    expect(findRow("nope.rs", 35)).toBeNull();
  });

  it("forces a virtualized file to render before targeting it", async () => {
    document.body.innerHTML = `
      <h3 id="heading-x">\u200eCargo.lock\u200e</h3>
      <div id="diff-abc" role="region" aria-labelledby="heading-x" data-estimated-height="4067"></div>`;
    const region = document.getElementById("diff-abc")!;
    // jsdom has no scrollIntoView; GitHub mounts the table once the region is scrolled to.
    (region as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {
      setTimeout(() => {
        region.innerHTML =
          '<table aria-label="Diff for: Cargo.lock"><tr class="diff-line-row"><td data-diff-side="right" data-line-number="3">3</td></tr></table>';
      }, 50);
    };
    expect(findRow("Cargo.lock", 3)).toBeNull();
    expect(await ensureFileRendered("Cargo.lock")).toBe(true);
    expect(findRow("Cargo.lock", 3)).not.toBeNull();
    expect(await ensureFileRendered("nope.txt")).toBe(false);
  });
});

// Read off a live page on 2026-12-28: every class name is hashed now, and a
// review thread is rendered inside the code cell of the line it annotates.
describe("GitHub React UI with hashed class names", () => {
  const FILE = "src/models.rs";
  const code = (marker: string, text: string) =>
    `<code class="diffText__zi7oZU"><span data-diff-text-marker="true">${marker}</span>` +
    `<div data-diff-text-inner="true">${text}</div></code>`;

  beforeEach(() => {
    document.body.innerHTML = `
      <table aria-label="Diff for: ${FILE}" role="grid"><tbody>
        <tr class="diffLineRow__K43czL">
          <td class="newDiffLineNumber__zAip2k" data-diff-cell="line-number" data-diff-side="left" data-line-number="36">36</td>
          <td class="diffTextCell__iDACzF" data-diff-cell="text" data-diff-side="left" data-line-number="36">${code("-", "old_name")}</td>
          <td class="newDiffLineNumber__zAip2k" data-diff-cell="line-number" data-diff-side="right" data-line-number="36">36</td>
          <td class="diffTextCell__iDACzF" data-diff-cell="text" data-diff-side="right" data-line-number="36">${code("+", "new_name")}<div
            data-inline-markers="true"><div data-testid="review-thread"><div id="r1000"><div class="markdown-body">Rename this</div></div></div></div></td>
        </tr>
      </tbody></table>`;
  });

  it("quotes the chosen side's code, without the review thread", () => {
    expect(textOfLines(FILE, 36, 36, document, "right")).toBe("+new_name");
    expect(textOfLines(FILE, 36, 36, document, "left")).toBe("-old_name");
  });

  it("finds the row by side when the numbers have drifted apart", () => {
    const row = (l: number, r: number) => `<tr>
      <td data-diff-cell="text" data-diff-side="left" data-line-number="${l}">${code("-", `old_${l}`)}</td>
      <td data-diff-cell="text" data-diff-side="right" data-line-number="${r}">${code("+", `new_${r}`)}</td></tr>`;
    document.body.innerHTML = `<table aria-label="Diff for: ${FILE}"><tbody>${row(4, 5)}${row(5, 6)}</tbody></table>`;
    expect(textOfLines(FILE, 5, 5, document, "left")).toBe("-old_5");
    expect(textOfLines(FILE, 5, 5, document, "right")).toBe("+new_5");
  });

  it("puts a highlight's caption just before the code", () => {
    const ctx = { root: document, nextEffectId: () => "e1" };
    highlightLines(ctx as never, { file: FILE, start_line: 36, end_line: 36, label: "Renamed" });
    const chip = document.querySelector(".libre-cr-label")!;
    expect(chip.textContent).toBe("Renamed");
    expect(chip.nextElementSibling?.tagName).toBe("CODE");
  });
});
