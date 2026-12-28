/** One file's diff as GitHub's current page draws it, each line unchanged and
 *  with one number on both sides. For tests that need a diff but aren't about
 *  how a page lays it out; those are in `github-ui/`. */
export function diffFile(path: string, lines: Record<number, string>): string {
  const rows = Object.entries(lines).map(
    ([n, code]) => `<tr>
      <td data-diff-side="left" data-line-number="${n}">${n}</td>
      <td data-diff-side="right" data-line-number="${n}">${n}</td>
      <td data-diff-cell="text" data-diff-side="right" data-line-number="${n}"><code>${code}</code></td>
    </tr>`,
  );
  return `<table aria-label="Diff for: ${path}"><tbody>${rows.join("")}</tbody></table>`;
}
