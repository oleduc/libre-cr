// GitHub DOM selectors, isolated in one place so a refresh can edit a
// single file. None of these are stable contracts; PRs from upstream may
// require a tweak.
//
// Two DOMs are supported side by side: the classic server-rendered PR page
// (`.gh-header-*`, `td.blob-num`, `[data-tagsearch-path]`) and the React
// "changes" UI GitHub redirects `/files` to since 2026 (`h1 .markdown-title`,
// `td[data-line-number][data-diff-side]`, `table[aria-label="Diff for: …"]`).

export const SELECTORS = {
  prHeaderTitle: ".gh-header-title .js-issue-title, h1.gh-header-title bdi, h1 .markdown-title",
  /** React UI fallback: base then head, in document order (no per-role
   *  class). The class is build-hashed and has already churned once
   *  (`PullRequestBranchName-module__branchName` → `branchName__a15saO
   *  prc-BranchName-BranchName-CMTaU`), so match the stable word only — and
   *  prefer the embedded payload, which `scrape.ts` reads first. */
  branchRefs: 'a[class*="branchName"], a[class*="BranchName"]',
  prHeaderMeta: ".gh-header-meta",
  prDescription: ".pull-discussion-timeline .markdown-body, .pull-discussion-timeline .comment-body",
  prAuthor: ".gh-header-meta .author, .gh-header-meta a.author",
  // The classic diff page may mark only the head ref; the base is the other
  // one. On a PR from a fork a ref reads `owner:branch`, one element for each,
  // so take the last.
  baseBranch:
    ".base-ref .css-truncate-target:last-child, .gh-header-meta .commit-ref:not(.head-ref) .css-truncate-target:last-child",
  headBranch:
    ".commit-ref.head-ref .css-truncate-target:last-child, .head-ref .css-truncate-target:last-child",
  filesChangedTab: "a#files_tab .Counter, a.js-pull-request-tab[href*='/files'] .Counter",
  fileRowsInDiff: '.file[data-tagsearch-path], table[aria-label^="Diff for: "]',
  diffTableRow: "tr.js-file-line-container > tr, table.diff-table tr",
  diffLineNumber: "td.blob-num.js-line-number, td.blob-num, td[data-line-number]",
  diffLineCode: 'td.blob-code, td.diff-text-cell, td[data-diff-cell="text"]',
  /** React UI ships page data as JSON; the head SHA lives in `headOid`. */
  embeddedData: 'script[type="application/json"][data-target="react-app.embeddedData"]',
  // PR head ref SHA. GitHub injects this as a meta tag on PR pages; we read
  // it so the daemon can detect when the PR's commits have changed across
  // reopens.
  headShaMeta:
    "meta[name='octolytics-dimension-pull_request_head_sha'], meta[name='octolytics-pull_request_head_sha']",
};

/** On the classic diff page each file links to itself at the PR's head commit
 *  (a deleted file, to the base). The meta tag above is gone from it. */
export const HEAD_FILE_LINK =
  '[data-tagsearch-path][data-file-deleted="false"] a[href*="/blob/"]';

export const SELECTOR_VERSION = 4;
