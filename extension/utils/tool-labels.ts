// What a tool call says it is doing, for the reviewer.

import type { LiveToolPart } from "./chat";

export interface ToolLabel {
  /** "Reading", then "Read". */
  running: string;
  done: string;
  /** What it is about: a file, a pattern. Shown as code. */
  subject?: string;
}

const VERBS: Record<string, [running: string, done: string]> = {
  read_file: ["Reading", "Read"],
  list_dir: ["Listing", "Listed"],
  stat_file: ["Checking", "Checked"],
  grep: ["Searching for", "Searched for"],
  ast_search: ["Searching for", "Searched for"],
  list_symbols: ["Listing the symbols of", "Listed the symbols of"],
  find_definition: ["Finding the definition at", "Found the definition at"],
  find_references: ["Finding the references at", "Found the references at"],
  git_log: ["Reading the history of", "Read the history of"],
  git_blame: ["Checking who changed", "Checked who changed"],
  git_show: ["Reading commit", "Read commit"],
  get_pr_diff: ["Reading the changes in", "Read the changes in"],
  git_diff: ["Comparing", "Compared"],
  scroll_to: ["Scrolling to", "Scrolled to"],
  highlight_lines: ["Highlighting", "Highlighted"],
  annotate_line: ["Annotating", "Annotated"],
};

/** Calls that read well without a subject, or that never have one. */
const WHOLE: Record<string, [running: string, done: string]> = {
  list_dir: ["Listing the files", "Listed the files"],
  git_log: ["Reading the history", "Read the history"],
  get_pr_diff: ["Reading the PR's changes", "Read the PR's changes"],
  git_diff: ["Comparing versions", "Compared versions"],
  get_pr_comments: ["Reading the review comments", "Read the review comments"],
  get_pr_metadata: ["Reading the PR's details", "Read the PR's details"],
  get_selection: ["Looking at the selection", "Looked at the selection"],
  detect_languages: ["Detecting the languages", "Detected the languages"],
  session_history_search: ["Searching this conversation", "Searched this conversation"],
  add_note: ["Saving a note", "Saved a note"],
  open_link: ["Sharing a link", "Shared a link"],
  clear_presentation: ["Clearing the diff", "Cleared the diff"],
};

function subjectOf(input: Record<string, unknown>): string | undefined {
  const { pattern, sha, paths } = input;
  if (typeof pattern === "string") return pattern;
  if (typeof sha === "string") return sha.slice(0, 8);
  const file = input.file ?? input.dir;
  if (typeof file === "string" && file) {
    const name = file.split("/").pop() || file;
    const line = input.start_line ?? input.line;
    return typeof line === "number" ? `${name}:${line}` : name;
  }
  if (Array.isArray(paths) && typeof paths[0] === "string") {
    return paths.length === 1 ? paths[0].split("/").pop() : `${paths.length} files`;
  }
  return undefined;
}

export function toolLabel({ name, input }: Pick<LiveToolPart, "name" | "input">): ToolLabel {
  const subject = subjectOf((input ?? {}) as Record<string, unknown>);
  const verb = subject ? VERBS[name] : undefined;
  if (verb) return { running: verb[0], done: verb[1], subject };
  const whole = WHOLE[name] ?? VERBS[name];
  // A tool this list doesn't know yet.
  return whole
    ? { running: whole[0], done: whole[1] }
    : { running: "Running", done: "Ran", subject: name };
}
