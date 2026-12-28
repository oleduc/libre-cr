import { describe, expect, it, beforeEach } from "vitest";

import { enumerateDiffLines, findRow, hitTestLine, pickIdentifier } from "../utils/github/diff";
import { diffFile } from "./helpers/diff";

const DIFF_FIXTURE = diffFile("src/auth.ts", {
  10: "function login(user) {}",
  11: "return hashPassword(user.password);",
});

describe("diff utilities", () => {
  beforeEach(() => {
    document.body.innerHTML = DIFF_FIXTURE;
  });

  it("enumerates lines", () => {
    const list = enumerateDiffLines();
    expect(list).toHaveLength(2);
    expect(list[0]?.file).toBe("src/auth.ts");
    expect(list[0]?.line).toBe(10);
  });

  it("hit-tests a click on a code cell", () => {
    const td = document.querySelector("code")!;
    const hit = hitTestLine(td);
    expect(hit?.file).toBe("src/auth.ts");
    expect(hit?.line).toBe(10);
  });

  it("findRow returns the right tr", () => {
    const row = findRow("src/auth.ts", 11);
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("hashPassword");
  });
});

describe("pickIdentifier", () => {
  it("picks the identifier under a cursor", () => {
    expect(pickIdentifier("return hashPassword(user.password);", 10)).toBe("hashPassword");
  });
  it("returns null when there's no identifier under the cursor", () => {
    expect(pickIdentifier("return hashPassword();", 6)).toBe("return");
    expect(pickIdentifier("   ", 1)).toBeNull();
  });
});
