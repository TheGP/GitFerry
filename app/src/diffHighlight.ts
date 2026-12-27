import Prism from "prismjs";
// Explicit .js suffixes let Node load this module directly in unit tests.
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-tsx.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-rust.js";
import "prismjs/components/prism-bash.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-go.js";
import "prismjs/components/prism-markdown.js";
import "prismjs/components/prism-toml.js";
import "prismjs/components/prism-sql.js";

export type DiffRow = { line: string; kind: string; hunkIndex: number };
export type HighlightPart = { text: string; types: string[]; changed: boolean };
export type WordRange = { start: number; end: number };
type TokenPart = { text: string; types: string[] };
type WordComparison = { ranges: [WordRange[], WordRange[]]; similarity: number; preservesLine: boolean };

const MIN_SIMILARITY = 0.4;
const MIN_SHIFTED_SIMILARITY = 0.85;
export const LINE_ALIGNMENT_BUDGET = 2_000_000;
export const MAX_MASK_LENGTH = 100_000;
const MAX_LINE_PAIRS = 512;

const grammarByExtension: Record<string, string> = {
  ts: "typescript", tsx: "tsx", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", py: "python", rs: "rust", sh: "bash",
  bash: "bash", yml: "yaml", yaml: "yaml", go: "go", md: "markdown",
  toml: "toml", sql: "sql", css: "css", html: "markup", xml: "markup",
};

// Keep source offsets while hiding braces inside comments, strings, templates and regex literals.
function maskTokens(tokens: Prism.TokenStream): string {
  if (typeof tokens === "string") return tokens;
  if (Array.isArray(tokens)) return tokens.map(maskTokens).join("");
  const text = maskTokens(tokens.content);
  return ["comment", "string", "template-string", "regex"].includes(tokens.type) ? text.replace(/[^\n]/g, " ") : text;
}

export function maskCode(text: string) {
  try { return maskTokens(Prism.tokenize(text, Prism.languages.typescript)); }
  catch { return ""; } // Skip structural matching if a fragment cannot be tokenized.
}

function grammarFor(path: string): Prism.Grammar | undefined {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return Prism.languages[grammarByExtension[extension] ?? ""];
}

function codeFor(row: DiffRow): string {
  return row.hunkIndex >= 0 && (row.kind === "added" || row.kind === "deleted" || row.line.startsWith(" ")) ? row.line.slice(1) : row.line;
}

function splitWords(value: string): { text: string; start: number; end: number }[] {
  const result: { text: string; start: number; end: number }[] = [];
  for (const match of value.matchAll(/\s+|[\p{L}\p{N}_$]+|[^\s\p{L}\p{N}_$]/gu)) {
    const start = match.index ?? 0;
    result.push({ text: match[0], start, end: start + match[0].length });
  }
  return result;
}

function compareWords(before: string, after: string): WordComparison | undefined {
  if (before === after) return { ranges: [[], []], similarity: 1, preservesLine: true };
  if (before.length > 2400 || after.length > 2400) return;
  let a = splitWords(before);
  let b = splitWords(after);
  // Long commands often change only a few words. Keep their original offsets, but
  // exclude shared edges from the quadratic comparison and its token limit.
  let prefix = 0, common = 0;
  while (prefix < a.length && prefix < b.length && a[prefix].text === b[prefix].text) {
    common += a[prefix].text.trim().length;
    prefix++;
  }
  let oldEnd = a.length, newEnd = b.length;
  while (oldEnd > prefix && newEnd > prefix && a[oldEnd - 1].text === b[newEnd - 1].text) {
    common += a[--oldEnd].text.trim().length;
    newEnd--;
  }
  a = a.slice(prefix, oldEnd);
  b = b.slice(prefix, newEnd);
  // Bound quadratic work for generated and minified lines.
  if (a.length > 180 || b.length > 180) return;
  const scores = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    scores[i][j] = a[i].text === b[j].text ? scores[i + 1][j + 1] + 1 : Math.max(scores[i + 1][j], scores[i][j + 1]);
  const oldRanges: WordRange[] = [];
  const newRanges: WordRange[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i].text === b[j].text) { common += a[i].text.trim().length; i++; j++; }
    else if (j < b.length && (i === a.length || scores[i][j + 1] >= scores[i + 1][j])) { newRanges.push({ start: b[j].start, end: b[j++].end }); }
    else if (i < a.length) { oldRanges.push({ start: a[i].start, end: a[i++].end }); }
  }
  // Lines that merely sit side by side (e.g. one line split into several) share almost nothing;
  // marking nearly every word as changed is noise, so only highlight genuinely similar lines.
  const oldLength = before.replace(/\s+/g, "").length, newLength = after.replace(/\s+/g, "").length;
  const total = oldLength + newLength;
  const similarity = total ? (2 * common) / total : 1;
  if (similarity < MIN_SIMILARITY) return;
  return { ranges: [oldRanges, newRanges], similarity, preservesLine: common === Math.min(oldLength, newLength) };
}

export function changedWordRanges(before: string, after: string): [WordRange[], WordRange[]] {
  return compareWords(before, after)?.ranges ?? [[], []];
}

export function lineSimilarity(before: string, after: string, shifted = false) {
  const comparison = compareWords(before, after);
  // A shifted line needs stronger evidence so a fragment of a split line won't steal a match.
  if (!comparison || shifted && !comparison.preservesLine && comparison.similarity < MIN_SHIFTED_SIMILARITY) return 0;
  return comparison.similarity + Number(comparison.preservesLine);
}

function alignChangedLines(before: string[], after: string[]): [number, number][] {
  const scores = Array.from({ length: before.length + 1 }, () => new Float64Array(after.length + 1));
  const matched = Array.from({ length: before.length }, () => new Uint8Array(after.length));
  for (let oldIndex = before.length - 1; oldIndex >= 0; oldIndex--) {
    for (let newIndex = after.length - 1; newIndex >= 0; newIndex--) {
      const skip = Math.max(scores[oldIndex + 1][newIndex], scores[oldIndex][newIndex + 1]);
      scores[oldIndex][newIndex] = skip;
      const similarity = lineSimilarity(before[oldIndex], after[newIndex], oldIndex !== newIndex);
      if (!similarity) continue;
      const score = scores[oldIndex + 1][newIndex + 1] + similarity;
      if (score < skip) continue;
      scores[oldIndex][newIndex] = score;
      matched[oldIndex][newIndex] = 1;
    }
  }
  const pairs: [number, number][] = [];
  for (let oldIndex = 0, newIndex = 0; oldIndex < before.length && newIndex < after.length;) {
    if (matched[oldIndex][newIndex]) pairs.push([oldIndex++, newIndex++]);
    else if (scores[oldIndex + 1][newIndex] >= scores[oldIndex][newIndex + 1]) oldIndex++;
    else newIndex++;
  }
  return pairs;
}

function flatten(tokens: Prism.TokenStream, types: string[], result: TokenPart[]): void {
  if (typeof tokens === "string") { result.push({ text: tokens, types }); return; }
  if (Array.isArray(tokens)) { for (const token of tokens) flatten(token, types, result); return; }
  flatten(tokens.content, [...types, tokens.type], result);
}

function renderParts(code: string, grammar: Prism.Grammar | undefined, ranges: WordRange[], colorize: boolean): HighlightPart[] {
  const tokens: TokenPart[] = [];
  if (grammar && colorize && code.length <= 4000) {
    try { flatten(Prism.tokenize(code, grammar), [], tokens); }
    catch { tokens.push({ text: code, types: [] }); }
  } else tokens.push({ text: code, types: [] });
  return tokenParts(tokens, ranges);
}

function tokenParts(tokens: TokenPart[], ranges: WordRange[]): HighlightPart[] {
  const parts: HighlightPart[] = [];
  let offset = 0;
  for (const token of tokens) {
    const end = offset + token.text.length;
    const cuts = [offset, end];
    for (const range of ranges) {
      if (range.start > offset && range.start < end) cuts.push(range.start);
      if (range.end > offset && range.end < end) cuts.push(range.end);
    }
    cuts.sort((a, b) => a - b);
    for (let index = 0; index < cuts.length - 1; index++) {
      const start = cuts[index], stop = cuts[index + 1];
      if (start === stop) continue;
      parts.push({ text: token.text.slice(start - offset, stop - offset), types: token.types, changed: ranges.some(range => range.start <= start && range.end >= stop) });
    }
    offset = end;
  }
  return parts;
}

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Highlights a whole file at once, preserving multi-line syntax. Optional word ranges use 0-based lines and offsets. */
export function highlightFileLines(text: string, path: string, changed?: Map<number, WordRange[]>): string[] {
  const grammar = grammarFor(path);
  const tokens: TokenPart[] = [];
  if (grammar && text.length <= 400_000) {
    try { flatten(Prism.tokenize(text, grammar), [], tokens); }
    catch { tokens.length = 0; tokens.push({ text, types: [] }); }
  } else tokens.push({ text, types: [] });
  const lines: TokenPart[][] = [[]];
  for (const token of tokens) {
    token.text.split("\n").forEach((piece, index) => {
      if (index) lines.push([]);
      if (piece) lines[lines.length - 1].push({ text: piece, types: token.types });
    });
  }
  return lines.map((tokens, index) => tokenParts(tokens, changed?.get(index) ?? []).map(part => {
    const classes = [...part.types.map(type => `syntax-${type}`), ...(part.changed ? ["word-change"] : [])].join(" ");
    return classes ? `<span class="${classes}">${escapeHtml(part.text)}</span>` : escapeHtml(part.text);
  }).join(""));
}

export type RenderedFile = { path: string; source: string[]; html: string[]; words: Map<number, WordRange[]> };

export function renderEditorFile(text: string, path: string, words: Map<number, WordRange[]>, previous?: RenderedFile): RenderedFile {
  const source = text.split("\n");
  if (!previous || previous.path !== path) return { path, source, words, html: highlightFileLines(text, path, words) };
  const same = (i: number, j: number) => {
    if (source[i] !== previous.source[j]) return false;
    const a = words.get(i), b = previous.words.get(j);
    return a === b || (a?.length ?? 0) === (b?.length ?? 0) &&
      (!a?.length || a.every(({ start, end }, k) => start === b?.[k].start && end === b[k].end));
  };
  let start = 0, stop = source.length, oldStop = previous.source.length;
  while (start < stop && start < oldStop && same(start, start)) start++;
  while (stop > start && oldStop > start && same(stop - 1, oldStop - 1)) { stop--; oldStop--; }
  const html = previous.html.slice(0, start);
  if (start < stop) {
    const ranges = new Map<number, WordRange[]>();
    for (let i = start; i < stop; i++) {
      const row = words.get(i);
      if (row?.length) ranges.set(i - start, row);
    }
    const chunk = source.slice(start, stop).join("\n");
    const changed = highlightFileLines(chunk, text.length <= 400_000 ? path : "", ranges);
    for (const row of changed) html.push(row);
  }
  return { path, source, words, html: html.concat(previous.html.slice(oldStop)) };
}

export type BlockComparison = {
  before: string[]; after: string[]; aligned: boolean;
  removed: Map<number, WordRange[]>; added: Map<number, WordRange[]>;
};
const sameLines = (a: string[], b: string[]) => a.length === b.length && a.every((line, i) => line === b[i]);

/** Both views share the same alignment and a bounded amount of work per document. */
export function createBlockComparison() {
  let alignmentBudget = LINE_ALIGNMENT_BUDGET;
  return (before: string[], after: string[], previous?: BlockComparison): BlockComparison => {
    const pairCount = before.length * after.length;
    // Token work grows with the product of the two blocks' lengths.
    const cost = before.reduce((total, line) => total + line.length + 1, 0) * after.reduce((total, line) => total + line.length + 1, 0);
    const aligned = pairCount > 1 && pairCount <= MAX_LINE_PAIRS && cost <= alignmentBudget;
    if (aligned) alignmentBudget -= cost;
    // Reused blocks consume the same budget so the result matches a fresh render.
    if (previous?.aligned === aligned && sameLines(before, previous.before) && sameLines(after, previous.after)) return previous;
    const removed = new Map<number, WordRange[]>(), added = new Map<number, WordRange[]>();
    const pairs: [number, number][] = aligned ? alignChangedLines(before, after)
      : Array.from({ length: Math.min(before.length, after.length) }, (_, position) => [position, position]);
    for (const [oldIndex, newIndex] of pairs) {
      const oldCode = before[oldIndex], newCode = after[newIndex];
      const [oldRanges, newRanges] = changedWordRanges(oldCode, newCode);
      // Keep indentation in the rendered line without drawing a word highlight across it.
      const oldIndent = oldCode.length - oldCode.trimStart().length, newIndent = newCode.length - newCode.trimStart().length;
      const oldWords = oldRanges.filter(range => range.start >= oldIndent);
      const newWords = newRanges.filter(range => range.start >= newIndent);
      if (oldWords.length) removed.set(oldIndex, oldWords);
      if (newWords.length) added.set(newIndex, newWords);
    }
    return { before, after, aligned, removed, added };
  };
}

export function highlightDiff(rows: DiffRow[], path: string, diffLength: number): HighlightPart[][] {
  const changed = new Map<number, WordRange[]>();
  const compareBlock = createBlockComparison();
  for (let index = 0; diffLength <= 180_000 && index < rows.length;) {
    if (rows[index].kind !== "deleted") { index++; continue; }
    const start = index;
    while (rows[index]?.kind === "deleted") index++;
    const added = index;
    while (rows[index]?.kind === "added") index++;
    if (index === added) continue;
    const before = rows.slice(start, added).map(codeFor);
    const after = rows.slice(added, index).map(codeFor);
    const ranges = compareBlock(before, after);
    ranges.removed.forEach((words, line) => changed.set(start + line, words));
    ranges.added.forEach((words, line) => changed.set(added + line, words));
  }
  const grammar = grammarFor(path);
  const colorize = diffLength <= 180_000;
  return rows.map((row, index) => {
    if (row.kind === "metadata" || row.kind === "hunk" || row.hunkIndex < 0) return [{ text: row.line || " ", types: [], changed: false }];
    return renderParts(codeFor(row), grammar, changed.get(index) ?? [], colorize);
  });
}
