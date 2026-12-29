// Scrape PR metadata from the DOM.
//
// All queries are defensively wrapped so a missing selector becomes a soft
// `null`, never an exception. Selector mismatches surface as a `warnings`
// array on the result for the UI to render.

import type { ScrapedPRData } from "../daemon/client";
import { extractComments } from "./comments";
import { isPullRequestPage } from "./detect";
import { filePathOf } from "./diff";
import { HEAD_FILE_LINK, SELECTORS } from "./selectors";

export interface ScrapeOutput {
  data: ScrapedPRData;
  warnings: string[];
}

function safeQuery<T extends Element>(
  doc: ParentNode,
  selector: string,
  warnings: string[],
  label: string,
): T | null {
  try {
    return doc.querySelector<T>(selector);
  } catch (e) {
    warnings.push(`${label}: ${(e as Error).message}`);
    return null;
  }
}

function safeQueryAll<T extends Element>(
  doc: ParentNode,
  selector: string,
  warnings: string[],
  label: string,
): T[] {
  try {
    return Array.from(doc.querySelectorAll<T>(selector));
  } catch (e) {
    warnings.push(`${label}: ${(e as Error).message}`);
    return [];
  }
}

function textOrNull(el: Element | null): string | null {
  if (!el) return null;
  const t = (el.textContent ?? "").trim();
  return t.length ? t : null;
}

/**
 * PR facts read from the page's embedded JSON payload.
 *
 * Why not the DOM: GitHub's React UI names branch refs with build-hashed
 * CSS-module classes (`a.branchName__a15saO.prc-BranchName-BranchName-CMTaU`),
 * so any selector pinned to them dies at GitHub's next deploy — which is how
 * `base_branch`/`head_branch` silently went null and left `get_pr_diff` with
 * nothing to diff against. The payload field names have outlived two UI
 * rewrites.
 *
 * The route key differs per view (`pullRequestsChangesRoute` on the diff,
 * `pullRequestsLayoutRoute` on the conversation tab), so the object is found
 * by shape instead: the only one carrying both refs. A sibling `stack` object
 * also has `baseBranch`, hence requiring `headBranch` too.
 */
interface PayloadMeta {
  title?: string;
  author?: string;
  base_branch?: string;
  head_branch?: string;
  head_sha?: string;
}

function findPullRequest(node: unknown, depth: number): Record<string, unknown> | null {
  if (!node || typeof node !== "object" || depth > 6) return null;
  const o = node as Record<string, unknown>;
  if (typeof o.baseBranch === "string" && typeof o.headBranch === "string") return o;
  for (const v of Object.values(o)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const hit = findPullRequest(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length ? v.trim() : undefined;
}

export function metaFromPayload(payloadJson: string | null | undefined): PayloadMeta | null {
  if (!payloadJson) return null;
  let root: unknown;
  try {
    root = JSON.parse(payloadJson);
  } catch {
    return null;
  }
  const pr = findPullRequest((root as Record<string, unknown>)?.payload ?? root, 0);
  if (!pr) return null;
  // `author` is `{ login }` on both routes today; tolerate a bare string.
  const author = pr.author;
  return {
    title: str(pr.title),
    author: str(typeof author === "string" ? author : (author as Record<string, unknown>)?.login),
    base_branch: str(pr.baseBranch),
    head_branch: str(pr.headBranch),
    head_sha: str(pr.headSha),
  };
}

/** Whether this is the diff view (`/files`, which GitHub serves as
 *  `/changes`) — the only place the embedded payload carries review threads. */
function isDiffView(pathname: string = globalThis.location?.pathname ?? ""): boolean {
  return /\/(files|changes)(\/|$)/.test(pathname);
}

export function scrapePr(doc: ParentNode = globalThis.document): ScrapeOutput {
  const warnings: string[] = [];
  const loc = isPullRequestPage();

  const titleEl = safeQuery<HTMLElement>(doc, SELECTORS.prHeaderTitle, warnings, "title");
  const descEl = safeQuery<HTMLElement>(doc, SELECTORS.prDescription, warnings, "description");
  const authorEl = safeQuery<HTMLElement>(doc, SELECTORS.prAuthor, warnings, "author");
  let baseEl = safeQuery<HTMLElement>(doc, SELECTORS.baseBranch, warnings, "base_branch");
  let headEl = safeQuery<HTMLElement>(doc, SELECTORS.headBranch, warnings, "head_branch");
  if (!baseEl && !headEl) {
    // React UI: same class on both refs; base precedes head.
    const refs = safeQueryAll<HTMLElement>(doc, SELECTORS.branchRefs, warnings, "branch_refs");
    baseEl = refs[0] ?? null;
    headEl = refs[1] ?? null;
  }
  const headShaEl = safeQuery<HTMLMetaElement>(doc, SELECTORS.headShaMeta, warnings, "head_sha");
  const embedded =
    safeQuery<HTMLScriptElement>(doc, SELECTORS.embeddedData, warnings, "embedded_data")
      ?.textContent ?? null;
  const meta = metaFromPayload(embedded);
  const fileLink = safeQuery(doc, HEAD_FILE_LINK, warnings, "head_sha");
  const head_sha =
    meta?.head_sha ??
    headShaEl?.getAttribute("content") ??
    embedded?.match(/"head(?:Oid|Sha)":"([0-9a-f]{40})"/)?.[1] ??
    fileLink?.getAttribute("href")?.match(/\/blob\/([0-9a-f]{40})\//)?.[1] ??
    null;
  // Comment threads are virtualized in the React diff UI, so the DOM shows
  // only what is on screen; the embedded payload has all of them.
  const comments = extractComments(embedded);

  const files: string[] = [];
  for (const el of safeQueryAll<HTMLElement>(
    doc,
    SELECTORS.fileRowsInDiff,
    warnings,
    "files_changed",
  )) {
    const path = filePathOf(el);
    if (path) files.push(path);
  }

  const data: ScrapedPRData = {
    owner: loc?.owner ?? null,
    repo: loc?.repo ?? null,
    number: loc?.number ?? null,
    // Payload first, DOM second: the payload survives class-name churn.
    title: meta?.title ?? textOrNull(titleEl),
    description: textOrNull(descEl),
    author: meta?.author ?? textOrNull(authorEl),
    base_branch: meta?.base_branch ?? textOrNull(baseEl),
    head_branch: meta?.head_branch ?? textOrNull(headEl),
    head_sha,
    files_changed: files,
    ...(comments ? { comments } : {}),
  };

  // Soft-warn on a few high-value missing fields.
  if (!data.title) warnings.push("missing title — selectors may need refresh");
  // Either one missing leaves the daemon unable to compute the PR diff.
  if (loc && (data.base_branch === null || data.head_branch === null)) {
    warnings.push("missing base/head — selectors may need refresh");
  }
  // Only the diff view's payload carries review threads. On the Conversation
  // tab there is nothing to read and nothing wrong, so saying the shape may
  // have changed there is a false alarm — and the reviewer cannot tell it from
  // a real one.
  if (loc && isDiffView() && !comments) {
    // The classic page (which GitHub still serves signed out) has no payload.
    warnings.push(
      embedded
        ? "could not read review comments — payload shape may have changed"
        : "review comments can't be read on this version of GitHub's page",
    );
  }

  return { data, warnings };
}

export function prUrl(data: ScrapedPRData): string | null {
  if (!data.owner || !data.repo || !data.number) return null;
  return `https://github.com/${data.owner}/${data.repo}/pull/${data.number}`;
}
