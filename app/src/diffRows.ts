export function parseDiffLines(value: { text: string } | null, target?: string) {
  let hunk = -1;
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  return (value?.text ?? "").split("\n").map((line, index, lines) => {
    // An untracked file is raw content, even when the file itself is a patch.
    if (target === "untracked") {
      const newNumber = index < lines.length - 1 || line ? index + 1 : null;
      return { line, hunkIndex: -1, kind: "", oldNumber: null, newNumber };
    }
    if (line.startsWith("diff --git ")) inHunk = false;
    if (line.startsWith("@@ ")) {
      const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      inHunk = Boolean(header);
      if (header) {
        oldLine = Number(header[1]);
        // A zero-length range names the line just before the deletion.
        newLine = Number(header[2]) + (header[3] === "0" ? 1 : 0);
      }
      return { line, hunkIndex: ++hunk, kind: "hunk", oldNumber: null, newNumber: null };
    }
    let oldNumber: number | null = null;
    let newNumber: number | null = null;
    let kind = !inHunk && line ? "metadata" : "";
    if (inHunk) {
      if (line.startsWith(" ")) { oldNumber = oldLine++; newNumber = newLine++; }
      else if (line.startsWith("-")) {
        // All removals in this block point to its first replacement or the next surviving line.
        return { line, hunkIndex: hunk, kind: "deleted", oldNumber: oldLine++, newNumber: null, deletionLine: newLine };
      }
      else if (line.startsWith("+")) { newNumber = newLine++; kind = "added"; }
    }
    return { line, hunkIndex: inHunk ? hunk : -1, kind, oldNumber, newNumber };
  });
}

// Map sorted index positions through the unstaged patch in one pass per list.
// Outside hunks only the accumulated line count changes matter.
export function workingLineMapper(patch: { text: string; truncated: boolean }) {
  if (patch.truncated) throw new Error("The unstaged diff is too large to locate this staged line in the working file.");
  const rows = parseDiffLines(patch);
  return (positions: readonly number[]) => {
    let cursor = 0, shift = 0;
    return positions.map(line => {
      while (cursor < rows.length) {
        const row = rows[cursor];
        if (row.deletionLine !== undefined && row.oldNumber !== null) {
          if (row.oldNumber > line) break;
          if (row.oldNumber === line) return row.deletionLine;
          shift--;
        } else if (row.kind === "added" && row.newNumber !== null) {
          if (row.newNumber > line + shift) break;
          shift++;
        }
        cursor++;
      }
      return line + shift;
    });
  };
}
