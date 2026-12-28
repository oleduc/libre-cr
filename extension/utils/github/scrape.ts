// Scrape PR metadata from the DOM.
//
// A missing element becomes a soft `null`, never an exception, and surfaces
// in the `warnings` array on the result for the UI to render.

import type { ScrapedPRData } from "../daemon/client";
import { type ScrapedComments, extractComments } from "./comments";
import { type PRLocation, isPullRequestPage } from "./detect";
import { FILE_CONTAINER_SEL, filePathOf } from "./diff";
import type { PagePayload } from "./ui/types";
import { pageFacts } from "./ui";

/** GitHub's React pages ship their data as JSON. */
const EMBEDDED_DATA = 'script[type="application/json"][data-target="react-app.embeddedData"]';

export interface ScrapeOutput {
  data: ScrapedPRData;
  warnings: string[];
  /** The page has GitHub's data but not the part with review comments, so
   *  they are worth fetching (`fetchComments`). */
  commentsElsewhere: boolean;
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

/** The page's data by route, or `{}` when there is none we can read. */
function parsePayload(json: string | null): PagePayload {
  try {
    return (JSON.parse(json ?? "{}") as { payload?: PagePayload }).payload ?? {};
  } catch {
    return {};
  }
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

  const embedded = doc.querySelector(EMBEDDED_DATA)?.textContent ?? null;
  const payload = parsePayload(embedded);
  const shown = pageFacts(doc, payload);
  const meta = metaFromPayload(embedded);
  const head_sha =
    meta?.head_sha ??
    shown.head_sha ??
    embedded?.match(/"head(?:Oid|Sha)":"([0-9a-f]{40})"/)?.[1] ??
    null;
  // Comment threads are virtualized in the React diff UI, so the DOM shows
  // only what is on screen; the embedded payload has all of them.
  const comments = extractComments(embedded);
  // GitHub embeds the data once, for the page first loaded. Moving from the
  // Overview to the diff without a reload leaves the Overview's data in place.
  const commentsElsewhere = !!loc && !!embedded && !payload.pullRequestsChangesRoute;

  const files: string[] = [];
  for (const el of Array.from(doc.querySelectorAll(FILE_CONTAINER_SEL))) {
    const path = filePathOf(el);
    if (path) files.push(path);
  }

  const data: ScrapedPRData = {
    owner: loc?.owner ?? null,
    repo: loc?.repo ?? null,
    number: loc?.number ?? null,
    // Payload first, page second: the payload survives class-name churn.
    title: meta?.title ?? shown.title ?? null,
    description: shown.description ?? null,
    author: meta?.author ?? shown.author ?? null,
    base_branch: meta?.base_branch ?? shown.base_branch ?? null,
    head_branch: meta?.head_branch ?? shown.head_branch ?? null,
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
  // Only the diff view's payload carries review threads. Without it there is
  // nothing wrong with this page, so saying the shape may have changed is a
  // false alarm — and the reviewer cannot tell it from a real one.
  if (loc && isDiffView() && !comments && !commentsElsewhere) {
    // The classic page (which GitHub still serves signed out) has no payload.
    warnings.push(
      embedded
        ? "could not read review comments — payload shape may have changed"
        : "review comments can't be read on this version of GitHub's page",
    );
  }

  return { data, warnings, commentsElsewhere };
}

/**
 * Review comments from the PR's diff page, for when this page's data doesn't
 * have them. The whole page is about 2 MB on a large PR, so call this only
 * once the reviewer is using the panel. `null` means they couldn't be read.
 */
export async function fetchComments(pr: PRLocation): Promise<ScrapedComments | null> {
  const page = await fetchPage(`/${pr.owner}/${pr.repo}/pull/${pr.number}/changes`);
  return page && extractComments(page.querySelector(EMBEDDED_DATA)?.textContent);
}

/** One of GitHub's pages as its server sends it. `null` if it can't be read. */
export async function fetchPage(path: string = location.pathname): Promise<Document | null> {
  try {
    const res = await fetch(location.origin + path, { headers: { accept: "text/html" } });
    if (!res.ok) return null;
    return new DOMParser().parseFromString(await res.text(), "text/html");
  } catch {
    return null;
  }
}

export function prUrl(data: ScrapedPRData): string | null {
  if (!data.owner || !data.repo || !data.number) return null;
  return `https://github.com/${data.owner}/${data.repo}/pull/${data.number}`;
}
