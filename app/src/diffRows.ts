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

// A brace or blank line between two edits can belong to a different nesting level.
const structural = /^[\s{}()\[\],;]*$/;
function structuralGap(lines: string[], from: number, to: number) {
  for (let i = from; i < to; i++) if (!structural.test(lines[i])) return false;
  return true;
}
// The bounded diff can return a single replacement when none of its separators
// are unique. Retain the boundaries if the entire separator sequence agrees.
function separators(lines: string[], start: number, count: number) {
  const positions: number[] = [];
  for (let i = 0; i < count; i++) if (structural.test(lines[start + i])) positions.push(i);
  return positions;
}
function createAlignment(blocks: EditBlock[], budget = { remaining: 20_000 }) {
  const trim = (line: string) => line.trim();
  return function append(before: string[], after: string[], offset = 0, initialShift = 0, exact = true) {
    let shift = 0, pending: EditBlock | undefined;
    const oldLines = (b: EditBlock) => before.slice(b.start - 1, b.start - 1 + b.removed).map(trim);
    const newLines = (b: EditBlock) => after.slice(b.start - 1 + b.shift, b.start - 1 + b.shift + b.added).map(trim);
    // Keep exact boundaries unless a statement crosses one when reindented.
    // Extend the sets incrementally so long chains of edits stay linear.
    let deleted: Set<string> | undefined, inserted: Set<string> | undefined;
    function crossesBoundary(left: EditBlock, right: EditBlock) {
      const removed = oldLines(right), added = newLines(right);
      deleted ??= new Set(oldLines(left));
      inserted ??= new Set(newLines(left));
      const matches = (lines: string[], other: Set<string>) => lines.some(line => other.has(line) && !structural.test(line));
      if (!matches(removed, inserted) && !matches(added, deleted)) return false;
      for (const line of removed) deleted.add(line);
      for (const line of added) inserted.add(line);
      return true;
    }
    function flush(block: EditBlock) {
      const { start, shift, removed, added } = block;
      if (exact && removed && added && (removed > 1 || added > 1)) {
        append(oldLines(block), newLines(block), offset + start - 1, initialShift + shift, false);
        return;
      }
      if (!exact && removed > 1 && added > 1) {
        const a = start - 1, b = a + shift;
        const left = separators(before, a, removed), right = separators(after, b, added);
        if (left.length && left.length === right.length && left.every((x, i) => before[a + x] === after[b + right[i]])) {
          let x = 0, y = 0;
          for (let i = 0; i <= left.length; i++) {
            const endX = left[i] ?? removed, endY = right[i] ?? added;
            if (x !== endX || y !== endY) blocks.push({ start: start + offset + x, removed: endX - x, added: endY - y, shift: initialShift + shift + y - x });
            x = endX + 1;
            y = endY + 1;
          }
          return;
        }
      }
      blocks.push({ start: start + offset, removed, added, shift: initialShift + shift });
    }
    for (const change of editorLineChanges(before, after, budget)) {
      const start = change.removed?.startLine ?? change.startLine - shift;
      const removed = change.removed?.lines.length ?? 0;
      const added = change.kind === "removed" ? 0 : change.endLine - change.startLine + 1;
      const current = { start, removed, added, shift };
      if (exact && pending && structuralGap(before, pending.start - 1 + pending.removed, start - 1)
        && crossesBoundary(pending, current)) {
        const gap = start - pending.start - pending.removed;
        pending.removed += gap + removed;
        pending.added += gap + added;
      } else {
        if (pending) flush(pending);
        pending = current;
        deleted = inserted = undefined;
      }
      shift += added - removed;
    }
    if (pending) flush(pending);
  };
}

const patchMappers = new WeakMap<object, LineMapper>();
export function workingLineMapper(patch: { text: string; truncated: boolean }, budget?: { remaining: number }): LineMapper {
  if (patch.truncated) throw new Error("The unstaged diff is too large to locate this staged line in the working file.");
  const cached = !budget && patchMappers.get(patch);
  if (cached) return cached;
  const blocks: EditBlock[] = [];
  const append = createAlignment(blocks, budget);
  const rows = parseDiffLines(patch);
  let shift = 0;
  for (let index = 0; index < rows.length;) {
    const first = rows[index];
    if (first.kind !== "added" && first.kind !== "deleted") { index++; continue; }
    const before: string[] = [], after: string[] = [];
    let trailingContext = 0;
    while (index < rows.length) {
      const row = rows[index];
      if (row.kind === "deleted" || row.kind === "added") {
        (row.kind === "deleted" ? before : after).push(row.line.slice(1).replace(/\r$/, ""));
        trailingContext = 0;
      } else if (row.oldNumber !== null && row.newNumber !== null && structural.test(row.line)) {
        const context = row.line.slice(1).replace(/\r$/, "");
        before.push(context);
        after.push(context);
        trailingContext++;
      } else if (!row.line.startsWith("\\")) break; // Git's missing-newline marker
      index++;
    }
    // Only bridge context between edits. Git already locates the trailing lines.
    before.length -= trailingContext;
    after.length -= trailingContext;
    const start = first.oldNumber ?? (first.newNumber ?? 1) - shift;
    if (before.length && after.length) append(before, after, start - 1, shift);
    else blocks.push({ start, removed: before.length, added: after.length, shift });
    shift += after.length - before.length;
  }
  const map = lineMapper(blocks);
  if (!budget) patchMappers.set(patch, map);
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
