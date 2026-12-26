import { editorChanges } from "./editorChanges.ts";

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

const patchMappers = new WeakMap<object, LineMapper>();
export function workingLineMapper(patch: { text: string; truncated: boolean }): LineMapper {
  if (patch.truncated) throw new Error("The unstaged diff is too large to locate this staged line in the working file.");
  const cached = patchMappers.get(patch);
  if (cached) return cached;
  const blocks: EditBlock[] = [];
  let block: EditBlock | undefined, shift = 0;
  for (const row of parseDiffLines(patch)) {
    if (row.kind !== "added" && row.kind !== "deleted") {
      if (!row.line.startsWith("\\")) block = undefined;
      continue;
    }
    if (!block) {
      const start = row.oldNumber ?? (row.newNumber === null ? null : row.newNumber - shift);
      if (start === null) continue;
      block = { start, removed: 0, added: 0, shift };
      blocks.push(block);
    }
    if (row.kind === "added") { block.added++; shift++; }
    else { block.removed++; shift--; }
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
  let shift = 0;
  const blocks = editorChanges(source, draft.text).map(change => {
    const start = change.removed?.startLine ?? change.startLine - shift;
    const removed = change.removed?.lines.length ?? 0;
    const added = change.kind === "removed" ? 0 : change.endLine - change.startLine + 1;
    const block = { start, removed, added, shift };
    shift += added - removed;
    return block;
  });
  const map = lineMapper(blocks);
  draftMappers.set(draft, { source, map });
  return map;
}
