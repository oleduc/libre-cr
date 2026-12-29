import { expect, it } from "vitest";

import { toolLabel } from "../utils/tool-labels";

it.each([
  ["read_file", { file: "src/a/b.ts", start_line: 4 }, "Read b.ts:4"],
  ["get_pr_diff", {}, "Read the PR's changes"],
  ["get_pr_diff", { paths: ["src/a.ts"] }, "Read the changes in a.ts"],
  ["get_pr_diff", { paths: ["a", "b"] }, "Read the changes in 2 files"],
  ["grep", { pattern: "fo+" }, "Searched for fo+"],
  ["git_show", { sha: "0123456789abcdef" }, "Read commit 01234567"],
  // The model can leave out an argument; the call then fails, but it shows.
  ["read_file", null, "Read"],
  ["a_new_tool", { x: 1 }, "Ran a_new_tool"],
])("%s %j", (name, input, expected) => {
  const { done, subject } = toolLabel({ name, input });
  expect([done, subject].filter(Boolean).join(" ")).toBe(expected);
});
