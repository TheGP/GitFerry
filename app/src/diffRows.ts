import { editorLineChanges } from "./editorChanges.ts";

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

// Store one entry per edit block. An insertion begins at the
// first old line it shifts. Deletions point at the next surviving line.
type EditBlock = { start: number; removed: number; added: number; shift: number };
type LineMapper = (positions: readonly number[]) => number[];
function lineMapper(blocks: EditBlock[]): LineMapper {
  return positions => positions.map(line => {
    let low = 0, high = blocks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (blocks[mid].start <= line) low = mid + 1;
      else high = mid;
    }
    if (!low) return line;
    const { start, removed, added, shift } = blocks[low - 1];
    // Preserve the relative position within replacements (e.g. reindentation).
    if (line < start + removed) return start + shift + Math.min(line - start, Math.max(0, added - 1));
    return line + shift + added - removed;
  });
}

// Match exact lines first. Only unmatched replacements may use an indented
// copy as a match. Both passes share one budget for the whole navigation.
function createAlignment(blocks: EditBlock[]) {
  const budget = { remaining: 20_000 };
  const trim = (line: string) => line.trim();
  return function append(before: string[], after: string[], offset = 0, initialShift = 0, exact = true) {
    let shift = 0;
    for (const change of editorLineChanges(before, after, budget)) {
      const start = change.removed?.startLine ?? change.startLine - shift;
      const removed = change.removed?.lines.length ?? 0;
      const added = change.kind === "removed" ? 0 : change.endLine - change.startLine + 1;
      if (exact && change.removed && added && (removed > 1 || added > 1)) {
        const oldLines = change.removed.lines.map(trim);
        const newLines = after.slice(change.startLine - 1, change.endLine).map(trim);
        append(oldLines, newLines, offset + start - 1, initialShift + shift, false);
      } else {
        blocks.push({ start: start + offset, removed, added, shift: initialShift + shift });
      }
      shift += added - removed;
    }
  };
}

const patchMappers = new WeakMap<object, LineMapper>();
export function workingLineMapper(patch: { text: string; truncated: boolean }): LineMapper {
  if (patch.truncated) throw new Error("The unstaged diff is too large to locate this staged line in the working file.");
  const cached = patchMappers.get(patch);
  if (cached) return cached;
  const blocks: EditBlock[] = [];
  const append = createAlignment(blocks);
  const rows = parseDiffLines(patch);
  let shift = 0;
  for (let index = 0; index < rows.length;) {
    const first = rows[index];
    if (first.kind !== "added" && first.kind !== "deleted") { index++; continue; }
    const before: string[] = [], after: string[] = [];
    while (index < rows.length) {
      const row = rows[index];
      if (row.kind === "deleted") before.push(row.line.slice(1).replace(/\r$/, ""));
      else if (row.kind === "added") after.push(row.line.slice(1).replace(/\r$/, ""));
      else if (!row.line.startsWith("\\")) break; // Git's missing-newline marker
      index++;
    }
    const start = first.oldNumber ?? (first.newNumber ?? 1) - shift;
    if (before.length && after.length) append(before, after, start - 1, shift);
    else blocks.push({ start, removed: before.length, added: after.length, shift });
    shift += after.length - before.length;
  }
  const map = lineMapper(blocks);
  patchMappers.set(patch, map);
  return map;
}

// Editor documents are replaced on each edit. Do this work only on navigation.
const draftMappers = new WeakMap<object, { source: string; map: LineMapper }>();
export function draftLineMapper(source: string, draft: { text: string }): LineMapper {
  const cached = draftMappers.get(draft);
  if (cached?.source === source) return cached.map;
  const blocks: EditBlock[] = [];
  const lines = (text: string) => text ? text.split(/\r\n?|\n/) : [];
  if (source !== draft.text) createAlignment(blocks)(lines(source), lines(draft.text));
  const map = lineMapper(blocks);
  draftMappers.set(draft, { source, map });
  return map;
}
