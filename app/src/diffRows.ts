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
function anchors(lines: string[], shared: Set<string>) {
  const positions: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (shared.size ? shared.has(line) : structural.test(line)) positions.push(i);
  }
  return positions;
}
function createAlignment(blocks: EditBlock[], budget = { remaining: 20_000 }) {
  const trim = (line: string) => line.trim();
  return function append(before: string[], after: string[], offset = 0, initialShift = 0, exact = true) {
    let shift = 0;
    type Pending = EditBlock & { merged?: boolean };
    const pending: Pending[] = [];
    const oldLines = (b: EditBlock) => before.slice(b.start - 1, b.start - 1 + b.removed).map(trim);
    const newLines = (b: EditBlock) => after.slice(b.start - 1 + b.shift, b.start - 1 + b.shift + b.added).map(trim);
    // A reindented statement can span multiple brace-separated edits. Remember
    // its block so we merge only the intervening boundaries, in linear time.
    const deleted = new Map<string, number>(), inserted = new Map<string, number>();
    function track(block: EditBlock) {
      let first = block.start;
      for (const line of oldLines(block)) if (!structural.test(line)) {
        first = Math.min(first, inserted.get(line) ?? first);
        deleted.set(line, block.start);
      }
      for (const line of newLines(block)) if (!structural.test(line)) {
        first = Math.min(first, deleted.get(line) ?? first);
        inserted.set(line, block.start);
      }
      return first;
    }
    function flush(block: Pending) {
      const { start, shift, removed, added } = block;
      if (!removed || !added || (removed === 1 && added === 1)) {
        blocks.push({ start: start + offset, removed, added, shift: initialShift + shift });
        return;
      }
      const left = oldLines(block), right = newLines(block);
      // Prefer ordered statements over ambiguous braces when joining edits
      // or when the bounded comparison left repeated lines unmatched.
      if (block.merged || !exact) {
        const old = new Set(left);
        const shared = new Set(right.filter(line => old.has(line) && !structural.test(line)));
        const a = anchors(left, shared), b = anchors(right, shared);
        if (a.length && a.length === b.length && a.every((x, i) => left[x] === right[b[i]])) {
          let x = 0, y = 0;
          for (let i = 0; i <= a.length; i++) {
            const endX = a[i] ?? removed, endY = b[i] ?? added;
            if (x !== endX || y !== endY) blocks.push({ start: start + offset + x, removed: endX - x, added: endY - y, shift: initialShift + shift + y - x });
            x = endX + 1;
            y = endY + 1;
          }
          return;
        }
      }
      if (exact) append(left, right, offset + start - 1, initialShift + shift, false);
      else blocks.push({ start: start + offset, removed, added, shift: initialShift + shift });
    }
    for (const change of editorLineChanges(before, after, budget)) {
      const start = change.removed?.startLine ?? change.startLine - shift;
      const removed = change.removed?.lines.length ?? 0;
      const added = change.kind === "removed" ? 0 : change.endLine - change.startLine + 1;
      let current: Pending = { start, removed, added, shift };
      const previous = pending[pending.length - 1];
      if (exact && previous && structuralGap(before, previous.start - 1 + previous.removed, start - 1)) {
        if (!deleted.size && !inserted.size) track(previous);
        const first = track(current);
        if (first < start) {
          while (current.start > first) current = pending.pop()!;
          current.merged = true;
          current.removed = start + removed - current.start;
          current.added = start + shift + added - current.start - current.shift;
        }
      } else if (previous) {
        pending.forEach(flush);
        pending.length = 0;
        deleted.clear();
        inserted.clear();
      }
      pending.push(current);
      shift += added - removed;
    }
    pending.forEach(flush);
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
