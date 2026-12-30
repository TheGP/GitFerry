import { editorLineChanges } from "./editorChanges.ts";
import { LINE_ALIGNMENT_BUDGET, MAX_MASK_LENGTH, lineSimilarity, maskCode } from "./diffHighlight.ts";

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
const statement = /^(?:(?:await|const|let|var)\s+)?([\p{L}_$][\p{L}\p{N}_$.]*)(\(|\s*=(?![=>]))/u;
const quotedKey = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*[,)]/;
const bareKey = /^\s*(-?\d+(?:\.\d+)?|[\p{L}_$][\p{L}\p{N}_$.]*)\s*,/u;
const inlineCallback = /(?:^|,)\s*(?:async\s*)?(?:\([^()]*\)|[\p{L}_$][\p{L}\p{N}_$]*)\s*=>\s*\{$/u;
const identifier = /^[\p{L}_$][\p{L}\p{N}_$.]*$/u;
const enumMember = /(?:^|\.)\p{Lu}[\p{L}\p{N}_$]*\.[^.]+$/u;
const httpMethod = /^(?:GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH)$/i;
function registrationTail(text: string) {
  // Skip quoted markers and consume each comment once, including globs inside it.
  if (!text.includes("//") && !text.endsWith("*/")) return text;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    // An escaped slash can sit next to the closing slash of a regex literal.
    if (char === "\\") { i++; continue; }
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'" || char === "`") quote = char;
    else if (text.startsWith("//", i)) return text.slice(0, i).trimEnd();
    else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) break;
      if (end === text.length - 2) return text.slice(0, i).trimEnd();
      i = end + 1;
    }
  }
  return text;
}
type Registration = { first: string; path?: string; handler?: string };
// Normalize quote style without equating a literal with a variable of the same name.
function registrationName(token: string) {
  return token.startsWith("'") ? `"${token.slice(1, -1)}"` : token;
}
function callKey(name: string, args: string): string | Registration | undefined {
  const quoted = quotedKey.exec(args);
  if (!/(?:^|\.)(?:set|register)$/.test(name)) return quoted?.[1];
  const match = quoted ?? bareKey.exec(args);
  if (!match) return;
  const key = match[1];
  const rest = name.endsWith("register") && match[0].endsWith(",") ? args.slice(match[0].length).trimStart() : "";
  if (rest) {
    const first = registrationName(key);
    const second = quotedKey.exec(rest) ?? bareKey.exec(rest);
    // The second argument may be a scoped name or a handler. Keep both signals.
    const hasThird = second !== null && second[0].endsWith(",");
    const tail = registrationTail(hasThird ? rest.slice(second[0].length).trimStart() : rest)
      .replace(/\)(?:\s*;)?$/, "").trimEnd();
    if (!hasThird) return { first, handler: tail };
    const path = registrationName(second[1]);
    const handler = inlineCallback.test(tail) ? undefined : tail;
    if (!path.startsWith('"/')) return { first, path, handler };
    const method = quoted ? key.slice(1, -1) : key;
    return { first: httpMethod.test(method) ? method.toUpperCase() : first, path: path.slice(1, -1), handler };
  }
  if (quoted) return key;
  if (/^-?\d/.test(key) || /(?:^|\.)\p{Lu}[\p{Lu}\p{N}_$]*$/u.test(key)) return key;
  if (enumMember.test(key)) return key;
}
function lastHandler(handlers: string) {
  // For a nested call the last comma can belong to its arguments.
  const last = handlers.slice(handlers.lastIndexOf(",") + 1).trimStart();
  return identifier.test(last) ? last : handlers;
}
// Callback parameters are useful for event registrations, but often identical across routes.
function comparisonText(line: string) {
  if (!line.endsWith("{")) return line;
  const call = statement.exec(line);
  if (!call || call[2] !== "(") return line;
  const key = callKey(call[1], line.slice(call[0].length));
  return typeof key === "object" && key.path?.startsWith("/") ? line.replace(inlineCallback, "") : line;
}
function routeScore(key: Registration, other: Registration, useFallback: boolean) {
  if (!key.path?.startsWith("/") || !other.path?.startsWith("/")) return;
  const sameHandler = key.handler && key.handler === other.handler;
  if (key.first !== other.first) {
    const sameRoute = key.path === other.path && sameHandler;
    if (httpMethod.test(key.first) && httpMethod.test(other.first)) return sameRoute ? 1.25 : 0.75;
    return sameRoute ? 1.5 : 1;
  }
  const path = key.path.replace(/^\/v\d+(?=\/)/, ""), next = other.path.replace(/^\/v\d+(?=\/)/, "");
  if (path === next && key.handler && other.handler && lastHandler(key.handler) === lastHandler(other.handler)) return 1.75;
  if (sameHandler && httpMethod.test(key.first)) return 1.5;
  if (path === next) return !key.handler && !other.handler ? 1.5 : 1.25;
  if (useFallback && !key.handler && !other.handler && (path.endsWith(next) || next.endsWith(path))) return 1.25;
  return sameHandler ? 1.25 : 1;
}
function bindingWords(value: string): string[] {
  return value.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}
function memberName(value: string) {
  return value.slice(value.lastIndexOf(".") + 1);
}
const eventLabel = /^(?:event|topic|signal)s?$/i;
const optionLabel = /^(?:options|opts|config|configuration|settings|level|context|format|params)$/;
// Apply the same evidence to either slot. Only distinct words can link
// a key to a callback, but a shared event label can identify the key slot.
function binding(value: string, alternate: string) {
  const tokens = bindingWords(value), other = bindingWords(alternate);
  const words = new Set(tokens), alternatives = new Set(other);
  const size = words.size, otherSize = alternatives.size;
  for (const word of alternatives) {
    if (words.delete(word)) alternatives.delete(word);
  }
  // Dots and event labels inside string literals don't identify namespaces.
  const literal = value.startsWith('"') || alternate.startsWith('"');
  const dot = literal ? -1 : value.lastIndexOf(".");
  const qualified = dot > 0 && dot === alternate.lastIndexOf(".") && value.startsWith(alternate.slice(0, dot + 1));
  const eventGroup = qualified && eventLabel.test(bindingWords(value.slice(0, dot)).pop() ?? "");
  // Look for a shared prefix or suffix on the member itself, as in
  // EVENT_OPEN or scopeAddedEvent. EventChannel.Admin names a channel.
  const left = dot < 0 ? tokens : bindingWords(memberName(value));
  const right = !literal && alternate.includes(".") ? bindingWords(memberName(alternate)) : other;
  const event = !literal && left.length > 0 && ((eventLabel.test(left[0]) && left[0] === right[0]) ||
    (eventLabel.test(left[left.length - 1]) && left[left.length - 1] === right[right.length - 1]));
  // An explicit event namespace or name outweighs a callback match (2).
  const rank = eventGroup ? 4 : event ? 3 : qualified || literal ? 1 : 0;
  return { tokens, words, alternatives, size, otherSize, qualified, rank };
}
function registration(line: string, name: string) {
  const call = statement.exec(line);
  const key = call && call[1] === name && call[2] === "(" ? callKey(name, line.slice(call[0].length)) : undefined;
  return typeof key === "object" ? key : undefined;
}
function eventScore(key: Registration, other: Registration, useFallback: boolean, name: string, alternative: string, context?: string[]) {
  const sameHandler = key.handler && key.handler === other.handler;
  if (key.first === other.first) {
    if (!key.path || !other.path) {
      const short = key.path ? other : key, long = key.path ? key : other;
      return short.handler === long.path || key.first.startsWith('"') ? 1.75 : 1.25;
    }
    return 1.5;
  }
  if (!key.path || key.path !== other.path) {
    return useFallback && !key.path && !other.path && sameHandler ? 1.25 : 1;
  }
  // A quoted name after a variable scope survives changes to both the
  // scope and callback, including when the other call has only two arguments.
  if (key.path.startsWith('"') && !key.first.startsWith('"')) return 1.75;
  const rival = registration(alternative, name);
  if (!rival || rival.first !== key.first || !rival.path || rival.path === key.path) {
    return sameHandler ? 1.5 : 1.25;
  }
  // The rival keeps the first argument (1.5). An intact first/last pair
  // outweighs a reused value, even when the last argument is an expression.
  const keepsFirstPair = !!key.handler && key.handler === rival.handler;
  if (keepsFirstPair && !sameHandler) return 1.25;
  const first = binding(key.first, other.first);
  const second = binding(key.path, rival.path);
  if (key.path.startsWith('"')) {
    // Compare the handler names without their namespaces. A shared default
    // (including a numeric string) only suggests a setting with key evidence.
    if (!key.handler || !rival.handler || !identifier.test(key.handler) || !identifier.test(rival.handler)) return 1.75;
    const handler = memberName(key.handler), next = memberName(rival.handler);
    const words = new Set(bindingWords(handler));
    for (const word of second.words) if (words.has(word)) return 1.75;
    const nextWords = handler === next ? words : new Set(bindingWords(next));
    if (first.tokens.some(word => words.has(word) && nextWords.has(word))) return 1.25;
    const valueHandler = (name: string) => /^(?:Number|BigInt|validate|check)$/.test(name)
      || /^(?:parse|validate|check|to)(?:Int|Integer|Number|Float|Decimal|String|Boolean)$/.test(name);
    if (valueHandler(handler) && valueHandler(next)) return 1.25;
    // Durations and sizes can look like status codes, even when the parser changes.
    const numeric = /^"-?\d+(?:\.\d+)?"$/;
    if (words.has("parse") && nextWords.has("parse") && (numeric.test(key.path) || numeric.test(rival.path))) {
      const response = /^"[1-5]\d{2}"$/.test(key.path) &&
        [...words, ...nextWords, ...bindingWords(name)].some(word => /^(?:errors?|responses?|status)$/.test(word));
      return response ? 1.75 : 1.25;
    }
    return keepsFirstPair && first.words.size > second.size && first.alternatives.size > second.otherSize ? 1.25 : 1.75;
  }
  // Compare the two possible keys using the same evidence. Explicit event
  // namespaces outrank member names, followed by callback and context clues.
  const quoted = key.first.startsWith('"');
  const keepsSecondPair = sameHandler && !keepsFirstPair;
  let firstRank = first.rank;
  let secondRank = quoted && !second.qualified && !keepsSecondPair ? 0 : second.rank;
  let preferSecondOnTie = !quoted && keepsSecondPair;
  for (const word of second.alternatives) if (first.words.has(word)) firstRank = Math.max(firstRank, 2);
  if (keepsSecondPair && key.handler) {
    const words = identifier.test(key.handler) ? bindingWords(memberName(key.handler)) : [];
    const options = (value: string, tokens?: string[]) => {
      if (value.startsWith("{")) return !/\b(?:handler|listener|callback)\b/.test(value);
      if (/^(?:true|false|undefined|null)$/.test(value)) return true;
      tokens ??= bindingWords(memberName(value));
      return tokens[0] !== "handle" && tokens.some(word => optionLabel.test(word)) &&
        !/^(?:handler|listener|callback)$/.test(tokens[tokens.length - 1]);
    };
    // Two sets of listener options identify the first key even if both names end in Event.
    if (rival.handler && options(key.handler, words) && options(rival.handler)) {
      firstRank = Math.max(firstRank, 2);
      preferSecondOnTie = false;
    } else if (words.some(word => second.words.has(word)) || (words.length && quoted && context?.some(line => {
      const neighbor = registration(line, name);
      return neighbor && neighbor.first !== key.first && neighbor.path === key.path && neighbor.handler === key.handler;
    }))) secondRank = Math.max(secondRank, 2);
  }
  const preferSecond = secondRank > firstRank || (firstRank === secondRank && preferSecondOnTie);
  return preferSecond ? 1.75 : 1.25;
}
function statementScore(left: string, right: string, useFallback: boolean, alternative: string, context?: string[]) {
  if (left === right) return structural.test(left) ? 0 : 3;
  if (/^return\b/.test(left) && /^return\b/.test(right)) return 1;
  const a = statement.exec(left);
  if (!a) return 0;
  const b = statement.exec(right);
  if (!b || a[1] !== b[1] || a[2].trim() !== b[2].trim()) return 0;
  if (a[2] === "(") {
    const key = callKey(a[1], left.slice(a[0].length));
    if (!key) return 1;
    const other = callKey(b[1], right.slice(b[0].length));
    if (key === other) return 2;
    if (typeof key === "object" && typeof other === "object") {
      if (key.first === other.first && key.path === other.path) return 2;
      return routeScore(key, other, useFallback) ?? eventScore(key, other, useFallback, a[1], alternative, context);
    }
  }
  return 1;
}
function nextCase(lines: string[], from: number, end: number) {
  // Tokenize only bounded gaps that can contain a label.
  let size = 0, candidate = false;
  for (let i = from; i < end; i++) {
    size += lines[i].length + 1;
    if (size > MAX_MASK_LENGTH) return end;
    if (!candidate && lines[i].includes(":") && /(?:^|\*\/\s*)(?:case|default)\b/.test(lines[i])) candidate = true;
  }
  if (!candidate) return end;
  const code = maskCode(lines.slice(from, end).join("\n")).split("\n");
  let depth = 0, previous = "";
  for (let i = 0; i < code.length; i++) {
    const line = code[i].trim();
    if (!line) continue;
    // A gap can start inside an object literal, after its opening brace.
    if (!depth && !previous.endsWith(",") && /^(?:case\b.+|default\s*):/.test(line)) {
      // Leading comments alone do not form a branch to align.
      return previous ? from + i : from;
    }
    for (const char of line) {
      if (char === "{") depth++;
      if (char === "}" && depth) depth--;
    }
    previous = line;
  }
  return end;
}
function structuralGap(lines: string[], from: number, to: number) {
  let blank = true;
  for (let i = from; i < to; i++) {
    if (!structural.test(lines[i])) return;
    if (lines[i].trim()) blank = false;
  }
  return blank ? "blank" : "punctuation";
}
function anchors(lines: string[], start: number, end: number, shared?: Set<string>) {
  const positions: number[] = [];
  for (let i = start; i < end; i++) {
    const line = lines[i];
    if (shared ? shared.has(line) : structural.test(line)) positions.push(i);
  }
  return positions;
}
function createAlignment(blocks: EditBlock[], budget = { remaining: 20_000 }) {
  let similarityBudget = LINE_ALIGNMENT_BUDGET;
  const trim = (line: string) => line.trim();
  return function append(before: string[], after: string[], offset = 0, initialShift = 0, exact = true, leading = "", trailing = "") {
    let shift = 0;
    type Pending = EditBlock & { merged?: boolean };
    const pending: Pending[] = [];
    // Same-indent matches must directly border the moved blank lines.
    type Occurrence = { start: number; raw: string; last: boolean };
    const deleted = new Map<string, Occurrence>(), inserted = new Map<string, Occurrence>();
    function track(block: EditBlock, acrossBlankFrom?: number) {
      let first = block.start;
      function record(lines: string[], from: number, count: number, own: Map<string, Occurrence>, other: Map<string, Occurrence>) {
        for (let i = from; i < from + count; i++) {
          const raw = lines[i].trimEnd(), text = raw.trimStart();
          if (structural.test(text)) continue;
          const match = other.get(text);
          if (match && (match.raw !== raw || (match.start === acrossBlankFrom && match.last && i === from))) {
            first = Math.min(first, match.start);
          }
          own.set(text, { start: block.start, raw, last: i === from + count - 1 });
        }
      }
      record(before, block.start - 1, block.removed, deleted, inserted);
      record(after, block.start - 1 + block.shift, block.added, inserted, deleted);
      return first;
    }
    function flush(block: Pending) {
      const { start, shift, removed, added } = block;
      if (!removed || !added || (removed === 1 && added === 1)) {
        blocks.push({ start: start + offset, removed, added, shift: initialShift + shift });
        return;
      }
      const oldStart = start - 1, newStart = oldStart + shift;
      const prior = before[oldStart - 1] ?? leading, next = before[oldStart + removed] ?? trailing;
      const context = [
        prior === (after[newStart - 1] ?? leading) ? prior.trim() : "",
        next === (after[newStart + added] ?? trailing) ? next.trim() : "",
      ];
      const neighbors = Math.min(removed, added) === 1 ? context : undefined;
      const left = exact ? before.slice(oldStart, oldStart + removed).map(trim) : before;
      const right = exact ? after.slice(newStart, newStart + added).map(trim) : after;
      const base = exact ? offset + oldStart : offset, delta = exact ? initialShift + shift : initialShift;
      // Charge unmatched lines against a shift so one weak match cannot move a whole block.
      function alignGap(x: number, y: number, endX: number, endY: number, emit = false): number {
        const removed = endX - x, added = endY - y, limit = Math.min(removed, added);
        // Align the edited branch separately from any new or removed cases that follow it.
        if (limit && removed !== added) {
          const a = nextCase(left, x, endX), b = nextCase(right, y, endY);
          if (a > x && b > y && (a === endX) !== (b === endY)) {
            return alignGap(x, y, a, b, emit) + alignGap(a, b, endX, endY, emit);
          }
        }
        let score = 0, gain = 0, bestGain = 0, suffix = 0;
        let similarityGain = 0, bestSimilarityGain = 0;
        for (let i = 1; i <= limit && (!emit || removed !== added); i++) {
          const a = left[x + limit - i], b = right[y + limit - i];
          const shiftedLeft = left[endX - i], shiftedRight = right[endY - i];
          const cost = a.length * b.length + shiftedLeft.length * shiftedRight.length;
          const useFallback = emit && cost > similarityBudget;
          const reference = removed <= added ? a : b;
          const candidate = removed <= added ? b : a;
          const alternative = removed <= added ? shiftedRight : shiftedLeft;
          const original = statementScore(reference, candidate, useFallback, alternative, neighbors);
          score += original;
          if (removed === added) continue;
          const shifted = statementScore(reference, alternative, useFallback, candidate, neighbors);
          gain += (shifted || -1) - original;
          // Only break ties when emitting the chosen gaps. Bound word comparisons across the file.
          if (emit && !useFallback && original === shifted && original > 0 && original < 3) {
            similarityBudget -= cost;
            similarityGain += lineSimilarity(comparisonText(shiftedLeft), comparisonText(shiftedRight))
              - lineSimilarity(comparisonText(a), comparisonText(b));
          }
          if (gain > bestGain || gain === bestGain && similarityGain > bestSimilarityGain) {
            bestGain = gain;
            bestSimilarityGain = similarityGain;
            suffix = i;
          }
        }
        if (emit && (removed || added)) {
          blocks.push({ start: base + x + 1, removed: removed - suffix, added: added - suffix, shift: delta + y - x });
        }
        return score + bestGain;
      }
      // Prefer surviving statements, then match braces and blank lines inside
      // their gaps. If a repeated call disappeared, try the separators alone.
      function split(x: number, y: number, endX: number, endY: number, shared?: Set<string>): boolean {
        const a = anchors(left, x, endX, shared), b = anchors(right, y, endY, shared);
        if (!a.length || a.length !== b.length || !a.every((pos, i) => left[pos] === right[b[i]])) return false;
        // A brace or blank line may have moved across the code we want to pair.
        if (!shared) {
          let paired = 0;
          for (let i = 0; i <= a.length; i++) {
            paired += alignGap(i ? a[i - 1] + 1 : x, i ? b[i - 1] + 1 : y, a[i] ?? endX, b[i] ?? endY);
          }
          if (paired < alignGap(x, y, endX, endY)) return false;
        }
        for (let i = 0; i <= a.length; i++) {
          const nextX = a[i] ?? endX, nextY = b[i] ?? endY;
          const splitGap = shared && x < nextX && y < nextY && split(x, y, nextX, nextY);
          if (!splitGap) alignGap(x, y, nextX, nextY, true);
          x = nextX + 1;
          y = nextY + 1;
        }
        return true;
      }
      if (block.merged || !exact) {
        const x = exact ? 0 : oldStart, y = exact ? 0 : newStart;
        const old = new Set<string>(), shared = new Set<string>();
        for (let i = x; i < x + removed; i++) if (!structural.test(left[i])) old.add(left[i]);
        for (let i = y; i < y + added; i++) if (old.has(right[i])) shared.add(right[i]);
        if (shared.size && split(x, y, x + removed, y + added, shared)) return;
        if (!exact) {
          if (!split(x, y, x + removed, y + added)) alignGap(x, y, x + removed, y + added, true);
          return;
        }
      }
      append(left, right, base, delta, false, context[0], context[1]);
    }
    for (const change of editorLineChanges(before, after, budget)) {
      const start = change.removed?.startLine ?? change.startLine - shift;
      const removed = change.removed?.lines.length ?? 0;
      const added = change.kind === "removed" ? 0 : change.endLine - change.startLine + 1;
      let current: Pending = { start, removed, added, shift };
      const previous = pending[pending.length - 1];
      const gap = exact && previous && structuralGap(before, previous.start - 1 + previous.removed, start - 1);
      if (gap) {
        if (!deleted.size && !inserted.size) track(previous);
        const first = track(current, gap === "blank" ? previous.start : undefined);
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
    const previous = rows[index - 1];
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
    if (before.length && after.length) {
      const next = rows[index - trailingContext];
      append(before, after, start - 1, shift, true, previous?.line.startsWith(" ") ? previous.line : "",
        next?.line.startsWith(" ") ? next.line : "");
    } else blocks.push({ start, removed: before.length, added: after.length, shift });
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
