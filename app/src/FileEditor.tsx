import { createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show } from "solid-js";
import { repositoryKey, type FileRange } from "./mcpNavigation";
import { createBlockComparison, highlightFileLines, renderEditorFile, type BlockComparison, type RenderedFile, type WordRange } from "./diffHighlight";
import { describeError } from "./statusMessages";
import { filePosition } from "./fileLinks";
import "./fileEditor.css";
import { editorChanges, type EditorChange } from "./editorChanges";
import { EditorOverview } from "./EditorOverview";
import { PaneExpandButton } from "./PaneExpandButton";

/** A hunk's changes in the new file, as 1-based lines: added lines, and lines that removed lines sat directly above. */
export type HunkMarks = { added: number[]; removed: number[] };
/** What to open: a file, the line to put the caret on and optionally the hunk to highlight. Without `commit` it is the
 * editable working-tree file; with it, the file as of that diff target (a commit or a comparison), read-only. */
export type EditorTarget = { repo: string; path: string; commit?: string; line: number; column?: number; flash?: boolean; preserveBuffer?: boolean; marks: HunkMarks | null; nonce: number; focus?: boolean; readOnly?: boolean; revisionLabel?: string; content?: string; annotationContent?: string; annotation?: { startLine: number; endLine: number; comment?: string | null; ranges?: FileRange[] } };
export type EditorDraft = { original: string; text: string; revision?: string | object };
type EditorDoc = { source: string; original: string; text: string; newline: "\n" | "\r\n" | "\r" };

const newlineOf = (content: string): EditorDoc["newline"] => content.includes("\r\n") ? "\r\n" : content.includes("\r") ? "\r" : "\n";
const docOf = (content: string): EditorDoc => {
  const text = content.replace(/\r\n?/g, "\n");
  return { source: content, original: text, text, newline: newlineOf(content) };
};
// The file's own indentation unit: a tab, or the smallest leading run of spaces (2 by default).
function indentUnit(text: string): string {
  if (/^\t/m.test(text)) return "\t";
  let smallest = 0;
  for (const match of text.matchAll(/^( +)\S/gm)) {
    const size = match[1].length;
    if (size >= 2 && (!smallest || size < smallest)) smallest = size;
    if (smallest === 2) break;
  }
  return " ".repeat(smallest || 2);
}
/** A merge conflict as 0-based line indexes of its markers: <<<<<<< (start), optional ||||||| (base), ======= (separator), >>>>>>> (end). */
type Conflict = { start: number; base: number | null; separator: number; end: number };
function findConflicts(text: string): Conflict[] {
  const conflicts: Conflict[] = [];
  let open: Omit<Conflict, "end"> | null = null;
  text.split("\n").forEach((line, index) => {
    if (/^<{7}( |$)/.test(line)) open = { start: index, base: null, separator: -1 };
    else if (open && open.separator < 0 && /^\|{7}( |$)/.test(line)) open.base = index;
    else if (open && open.separator < 0 && /^={7}$/.test(line)) open.separator = index;
    else if (open && open.separator >= 0 && /^>{7}( |$)/.test(line)) { conflicts.push({ ...open, end: index }); open = null; }
  });
  return conflicts;
}
// execCommand keeps the textarea's native undo history; setRangeText is the fallback.
function insertText(input: HTMLTextAreaElement, text: string) {
  if (document.execCommand(text ? "insertText" : "delete", false, text)) return;
  input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

export function FileEditor(props: { target: EditorTarget; baselineRevision?: string; loadBaseline?: (repo: string, path: string, commit?: string) => Promise<string>; revision?: string | object; width: number; expanded?: boolean; onToggleExpand?: () => void; active: boolean; conflicted: boolean; externalEditorLabel: string; onOpenExternal: (repo: string, path: string, line: number) => Promise<void>; onMarkResolved: (remaining: number) => void; load: (repo: string, path: string, commit?: string) => Promise<string>; save: (repo: string, path: string, content: string, expected: string) => Promise<void>; onDraft: (draft: EditorDraft | null) => void; onClose: () => void; onClearAnnotation: () => void; onResize: (event: PointerEvent) => void }) {
  let scroller!: HTMLDivElement;
  let rowsElement!: HTMLDivElement;
  let input!: HTMLTextAreaElement;
  const targetIdentity = createMemo(() => `${repositoryKey(props.target.repo)}\u0000${props.target.path}\u0000${props.target.commit ?? ""}`);
  let loadedIdentity = "";
  const [doc, setDoc] = createSignal<EditorDoc | null>(null);
  const [baseline, setBaseline] = createSignal<string | null>(null);
  const [overviewError, setOverviewError] = createSignal("");
  const changes = createMemo(() => { const base = baseline(), current = doc(); return base !== null && current ? editorChanges(base, current.text) : []; });
  type ChangeHighlights = { added: Map<number, WordRange[]>; blocks: Map<number, BlockComparison> };
  const changeHighlights = createMemo<ChangeHighlights>(previous => {
    const added = new Map<number, WordRange[]>(), blocks = new Map<number, BlockComparison>();
    const current = (doc()?.text ?? "").split("\n");
    const compareBlock = createBlockComparison();
    let wordBudget = 180_000;
    for (const change of changes()) {
      if (change.kind === "removed") continue;
      const start = change.startLine - 1;
      for (let index = start; index < change.endLine; index++) added.set(index, []);
      if (!change.removed || wordBudget <= 0) continue;
      const before = change.removed.lines, after = current.slice(start, change.endLine);
      for (const line of before) wordBudget -= line.length;
      for (const line of after) wordBudget -= line.length;
      if (wordBudget < 0) continue;
      // Base lines stay stable when typing moves later blocks in the working file.
      const key = change.removed.startLine;
      const words = compareBlock(before, after, previous?.blocks.get(key));
      words.added.forEach((ranges, line) => added.set(start + line, ranges));
      blocks.set(key, words);
    }
    return { added, blocks };
  });
  const [removedStart, setRemovedStart] = createSignal<number | null>(null);
  const removals = createMemo(() => changes().filter(change => change.removed));
  const removedChange = createMemo(() => removals().find(change => change.removed?.startLine === removedStart()));
  const removedLines = createMemo(() => highlightFileLines(removedChange()?.removed?.lines.join("\n") ?? "", props.target.path, changeHighlights().blocks.get(removedStart() ?? -1)?.removed));
  const removalsByLine = createMemo(() => {
    const result = new Map<number, EditorChange>();
    for (const change of removals()) if (!result.has(change.startLine)) result.set(change.startLine, change);
    return result;
  });
  createEffect(() => { if (removedStart() !== null && !removedChange()) setRemovedStart(null); });
  let previewIdentity = "";
  createEffect(() => {
    const identity = targetIdentity(), list = removals();
    if (!doc() || baseline() === null || loadedIdentity !== identity || previewIdentity === identity) return;
    previewIdentity = identity;
    const near = list.find(change => change.endLine >= props.target.line) ?? list[0];
    setRemovedStart(near?.removed?.startLine ?? null);
  });
  const [loading, setLoading] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [openingExternal, setOpeningExternal] = createSignal(false);
  const [error, setError] = createSignal("");
  const [caretLine, setCaretLine] = createSignal(0);
  const [navigationLine, setNavigationLine] = createSignal<number | null>(null);
  let navigationTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(navigationTimer));
  const [marks, setMarks] = createSignal<{ added: Set<number>; removed: Set<number> } | null>(null);
  const dirty = createMemo(() => { const current = doc(); return Boolean(current && current.text !== current.original); });
  // Keep the source revision with the loaded text even when a watcher sees a newer file.
  let loadedRevision: typeof props.revision;
  createEffect(() => {
    const current = doc();
    props.onDraft(current && dirty() ? { original: current.original, text: current.text, revision: loadedRevision } : null);
  });
  onCleanup(() => props.onDraft(null));
  // Keep the syntax layer in lockstep with the textarea while typing. Reuse unchanged
  // rows immediately and reconcile multiline syntax once the user pauses.
  const [typing, setTyping] = createSignal(false);
  let syntaxTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(syntaxTimer));
  const rendered = createMemo<RenderedFile | undefined>(previous => {
    const current = doc();
    if (!current) return;
    return renderEditorFile(current.text, props.target.path, changeHighlights().added, typing() ? previous : undefined);
  });
  const lines = () => rendered()?.html ?? [];
  const gutter = createMemo(() => `${String(lines().length).length + 3}ch`);
  const fileName = () => props.target.path.split(/[\\/]/).pop() ?? props.target.path;
  const readOnly = () => Boolean(props.target.commit) || props.target.readOnly === true;
  const revisionLabel = () => props.target.revisionLabel ?? props.target.commit?.split("..").map(part => part.slice(0, 8)).join("..") ?? "Working tree";
  // Hide the pane on other repository tabs while keeping the file and any unsaved edits loaded.
  const shown = createMemo(() => props.active && Boolean(props.target.path));
  let alignmentFrame = 0, alignmentGutter: HTMLElement | undefined;
  const alignmentObserver = new ResizeObserver(queueAlignment);
  function queueAlignment() {
    if (alignmentFrame) return;
    alignmentFrame = requestAnimationFrame(() => {
      alignmentFrame = 0;
      const row = rowsElement?.firstElementChild;
      const gutterElement = row?.querySelector<HTMLElement>(".editor-line-number");
      const code = row?.querySelector<HTMLElement>(".editor-code"), body = rowsElement?.parentElement;
      if (!rowsElement?.isConnected || !row || !gutterElement || !code || !body || !scroller.clientWidth) return;
      if (alignmentGutter !== gutterElement) {
        if (alignmentGutter) alignmentObserver.unobserve(alignmentGutter);
        alignmentObserver.observe(gutterElement); alignmentGutter = gutterElement;
      }
      const gutterBox = gutterElement.getBoundingClientRect(), style = getComputedStyle(code);
      const cell = gutterBox.width / parseFloat(gutter());
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const available = row.getBoundingClientRect().right - gutterBox.right;
      if (cell <= 0 || available <= padding) return;
      // Native WebKit and syntax token runs round wrap thresholds differently. Share a
      // whole-pixel width with half a monospace cell of slack between column boundaries.
      const columns = Math.max(0, Math.floor((available - padding) / cell - 0.5));
      const width = `${Math.floor(padding + (columns + 0.5) * cell)}px`;
      const left = `${gutterBox.right - body.getBoundingClientRect().left}px`;
      if (body.style.getPropertyValue("--editor-text-width") !== width) body.style.setProperty("--editor-text-width", width);
      if (body.style.getPropertyValue("--editor-text-left") !== left) body.style.setProperty("--editor-text-left", left);
    });
  }
  // Queue wrapping before the pane's scroll anchor is restored. Waiting for
  // ResizeObserver alone leaves the rows at their previous width for a frame.
  createEffect(() => { doc(); gutter(); props.width; props.expanded; shown(); queueAlignment(); });
  onMount(() => alignmentObserver.observe(scroller));
  onCleanup(() => { alignmentObserver.disconnect(); cancelAnimationFrame(alignmentFrame); });
  const conflicts = createMemo(() => findConflicts(doc()?.text ?? ""));
  const conflictAt = createMemo(() => new Map(conflicts().map(item => [item.start, item])));
  // Per line: which part of a conflict it is (markers, the current side, the common base, the incoming side).
  const conflictClasses = createMemo(() => {
    const classes: string[] = [];
    for (const { start, base, separator, end } of conflicts()) {
      for (let index = start + 1; index < (base ?? separator); index++) classes[index] = "conflict-current";
      if (base !== null) for (let index = base + 1; index < separator; index++) classes[index] = "conflict-base";
      for (let index = separator + 1; index < end; index++) classes[index] = "conflict-incoming";
      classes[start] = "conflict-marker conflict-marker-current";
      if (base !== null) classes[base] = "conflict-marker";
      classes[separator] = "conflict-marker";
      classes[end] = "conflict-marker conflict-marker-incoming";
    }
    return classes;
  });
  const crumbs = () => props.target.path.split(/[\\/]/);
  let loadId = 0;
  let revealedNonce = -1;
  let pendingCaret: number | null = null;
  let caretInteraction = 0;
  function keepUserPosition() {
    if (!doc()) return;
    caretInteraction++;
    revealedNonce = props.target.nonce;
  }
  onCleanup(() => { loadId++; });

  async function load(keepView: boolean) {
    const { repo, path, commit } = props.target;
    const id = ++loadId;
    let revision = props.revision;
    if (!path) { setDoc(null); setLoading(false); setError(""); return; }
    setLoading(!keepView); setError("");
    try {
      let content = !keepView && props.target.content !== undefined ? props.target.content : await props.load(repo, path, commit);
      // Edits typed while a background reload was in flight win over the reloaded content.
      if (id !== loadId || (keepView && dirty())) return;
      // During startup the repository can finish loading while the first file
      // read is pending. The revision watcher skips an empty editor.
      const initialRead = !keepView && !readOnly() && props.target.content === undefined;
      if (initialRead && revision !== props.revision) {
        revision = props.revision;
        content = await props.load(repo, path, commit);
        if (id !== loadId) return;
      }
      loadedRevision = revision;
      if (!keepView) {
        const provisional = initialRead && revision !== props.revision;
        setDoc(docOf(content));
        reveal(undefined, undefined, provisional);
        // A continuously changing file must still open. After one retry, let
        // the editor paint before catching up with the latest revision.
        if (provisional) requestAnimationFrame(() => {
          if (id === loadId && !dirty() && !saving() && !readOnly()) void load(true);
        });
        return;
      }
      // A watcher can report a timestamp change without changed text. Leave native selection alone.
      if (content === doc()?.source) {
        if (revealedNonce !== props.target.nonce) reveal();
        return;
      }
      const top = scroller.scrollTop;
      const caret = [input.selectionStart, input.selectionEnd] as const;
      setDoc(docOf(content));
      // A status refresh can finish before the first navigation frame. Complete that request
      // against the refreshed document instead of preserving the previous file's caret.
      if (revealedNonce !== props.target.nonce) { reveal(); return; }
      if (document.activeElement === input) input.setSelectionRange(...caret);
      else pendingCaret = Math.min(pendingCaret ?? caret[0], doc()?.text.length ?? 0);
      scroller.scrollTop = top;
    } catch (cause) { if (id === loadId) setError(String(cause)); }
    finally { if (id === loadId) setLoading(false); }
  }
  // Scrolls the target line to the upper third, puts the caret at its start and highlights the hunk.
  function reveal(requestedLine = props.target.line, focus = props.target.focus !== false, provisional = false) {
    const text = doc()?.text;
    if (text === undefined) return;
    // Line 0 asks for the first conflict (or the top of the file).
    const line = props.target.column !== undefined ? requestedLine : Math.max(1, Math.min(requestedLine || (conflicts()[0]?.start ?? 0) + 1, lines().length));
    let offset: number;
    try { offset = filePosition(text, line, props.target.column ?? 1); }
    catch (cause) { setError(String(cause)); return; }
    const target = props.target.marks;
    // A removal at the very end of the file marks the last line.
    setMarks(target && { added: new Set(target.added), removed: new Set(target.removed.map(item => Math.min(item, lines().length))) });
    const firstLine = target ? Math.min(...target.added, ...target.removed) : Infinity;
    const nonce = props.target.nonce, documentId = loadId, interaction = caretInteraction;
    requestAnimationFrame(() => {
      if (!shown() || props.target.nonce !== nonce || loadId !== documentId || caretInteraction !== interaction) return;
      const row = rowsElement.children[line - 1] as HTMLElement | undefined;
      const first = Number.isFinite(firstLine) ? rowsElement.children[firstLine - 1] as HTMLElement | undefined : undefined;
      if (row) {
        // Keep the whole hunk in view when it fits, otherwise start at the requested line.
        const anchor = first && row.offsetTop - first.offsetTop < scroller.clientHeight * 0.6 ? first : row;
        const context = Math.min(scroller.clientHeight / 4, Math.max(0, scroller.clientHeight - anchor.offsetHeight));
        scroller.scrollTop = Math.max(0, anchor.offsetTop - context);
        // A requested column can wrap several screens below the beginning of a logical line.
        // Measure its position in the syntax layer, whose text offsets match the textarea.
        const code = props.target.column !== undefined ? row.querySelector(".editor-code") : null;
        if (code) {
          const start = offset === 0 ? 0 : text.lastIndexOf("\n", offset - 1) + 1;
          let remaining = offset - start;
          const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const length = node.textContent?.length ?? 0;
            if (remaining > length) { remaining -= length; continue; }
            const range = document.createRange();
            range.setStart(node, remaining); range.collapse(true);
            const caret = range.getBoundingClientRect(), viewport = scroller.getBoundingClientRect();
            if (caret.height && (caret.top < viewport.top || caret.bottom > viewport.bottom)) {
              scroller.scrollTop = Math.max(0, scroller.scrollTop + caret.top - viewport.top - scroller.clientHeight / 4);
            }
            break;
          }
        }
      }
      if (props.target.flash) {
        clearTimeout(navigationTimer);
        setNavigationLine(line);
        navigationTimer = setTimeout(() => setNavigationLine(null), 1500);
      }
      // WebKit can replace the page selection even when setSelectionRange targets an
      // unfocused textarea. Defer that native caret change until the user enters the editor.
      if (!focus) pendingCaret = offset;
      else {
        pendingCaret = null;
        input.focus({ preventScroll: true });
        input.setSelectionRange(offset, offset);
      }
      // A short-lived snapshot may clamp the target to EOF. Leave navigation
      // pending for the refreshed text unless the user takes over.
      if (!provisional) revealedNonce = nonce;
      updateCaret();
    });
  }
  // Navigation replaces the target object. Memoized load keys keep those updates
  // from reloading the same document or baseline when only the requested line changed.
  createEffect(on(createMemo(() => `${targetIdentity()}\u0000${props.target.content === undefined ? "" : props.target.nonce}`), () => {
    const identity = targetIdentity();
    // Link navigation supplies content, while diff clicks only supply a position.
    // Switching between them must never replace a dirty buffer for the same document.
    if (loadedIdentity === identity && doc() && (dirty() || props.target.preserveBuffer)) return;
    loadedIdentity = identity;
    clearTimeout(navigationTimer); setNavigationLine(null);
    setDoc(null); setMarks(null); setRemovedStart(null); void load(false);
  }));
  createEffect(on(createMemo(() => `${targetIdentity()}\u0000${props.baselineRevision ?? ""}`), () => {
    const { repo, path, commit } = props.target;
    let cancelled = false;
    setBaseline(null); setOverviewError("");
    if (path && props.loadBaseline) void props.loadBaseline(repo, path, commit).then(value => {
      if (!cancelled) setBaseline(value);
    }).catch(cause => { if (!cancelled) setOverviewError(`Change markers unavailable: ${String(cause)}`); });
    onCleanup(() => { cancelled = true; });
  }));
  let changeFrame = 0;
  onCleanup(() => cancelAnimationFrame(changeFrame));
  function showChange(change: EditorChange) {
    setRemovedStart(change.removed?.startLine ?? null);
    // The preview changes the viewport height; measure after the layout is updated.
    cancelAnimationFrame(changeFrame);
    const id = loadId, nonce = props.target.nonce;
    changeFrame = requestAnimationFrame(() => { if (id === loadId && nonce === props.target.nonce) scrollToChange(change.startLine); });
  }
  function stepRemoval(direction: number) {
    const list = removals(), index = list.indexOf(removedChange()!);
    const next = list[(index + direction + list.length) % list.length];
    if (next) showChange(next);
  }
  function scrollToChange(line: number) {
    const row = rowsElement.children[line - 1] as HTMLElement | undefined;
    if (!row) return;
    // Navigation must leave the native selection and unsaved buffer untouched.
    scroller.scrollTop = Math.max(0, row.offsetTop - scroller.clientHeight / 4);
    clearTimeout(navigationTimer); setNavigationLine(line);
    navigationTimer = setTimeout(() => setNavigationLine(null), 1500);
  }
  createEffect(on(createMemo(() => props.target.nonce), () => {
    if (doc()) reveal();
    else if (!loading()) void load(false); // Retry a failed open; share an in-flight read.
  }, { defer: true }));
  createEffect(on(shown, active => {
    if (active && revealedNonce !== props.target.nonce) reveal(undefined, false);
  }, { defer: true }));
  // Repository snapshots or revision tokens pick up disk changes while preserving unsaved edits.
  createEffect(on(createMemo(() => props.revision), () => { if (doc() && !readOnly() && !dirty() && !saving()) void load(true); }, { defer: true }));

  function updateCaret() {
    const text = doc()?.text ?? "";
    // Reading native selectionStart for every preceding newline can force repeated layout.
    const offset = pendingCaret ?? input.selectionStart;
    let line = 0;
    for (let index = text.indexOf("\n"); index >= 0 && index < offset; index = text.indexOf("\n", index + 1)) line++;
    setCaretLine(line);
  }
  const onSelectionChange = () => { if (document.activeElement === input) updateCaret(); };
  document.addEventListener("selectionchange", onSelectionChange);
  onCleanup(() => document.removeEventListener("selectionchange", onSelectionChange));

  async function openExternal() {
    if (!shown() || !doc() || openingExternal() || saving()) return;
    const id = loadId, { repo, path } = props.target;
    // A selectionchange event can still be pending when the button takes focus.
    updateCaret();
    const line = caretLine() + 1;
    setOpeningExternal(true); setError("");
    try { await props.onOpenExternal(repo, path, line); }
    catch (cause) { if (id === loadId) setError(String(cause)); }
    finally { setOpeningExternal(false); }
  }

  async function save() {
    const current = doc();
    if (!current || !dirty() || saving() || readOnly()) return;
    const id = loadId;
    const { repo, path } = props.target;
    setSaving(true); setError("");
    const content = current.newline === "\n" ? current.text : current.text.replace(/\n/g, current.newline);
    try {
      await props.save(repo, path, content, current.source);
      if (id === loadId) {
        loadedRevision = props.revision;
        setDoc(value => value && { ...value, source: content, original: current.text });
      }
    } catch (cause) { if (id === loadId) setError(String(cause)); }
    finally { setSaving(false); }
  }

  // Replaces a conflict (markers included) with one side or both, as one undoable edit.
  function resolveConflict(conflict: Conflict, choice: "current" | "incoming" | "both") {
    const text = input.value;
    const fileLines = text.split("\n");
    const current = fileLines.slice(conflict.start + 1, conflict.base ?? conflict.separator);
    const incoming = fileLines.slice(conflict.separator + 1, conflict.end);
    const kept = choice === "current" ? current : choice === "incoming" ? incoming : [...current, ...incoming];
    let start = 0;
    for (let index = 0; index < conflict.start; index++) start += fileLines[index].length + 1;
    let end = start;
    for (let index = conflict.start; index <= conflict.end; index++) end += fileLines[index].length + 1;
    const last = end > text.length;
    input.focus({ preventScroll: true });
    input.setSelectionRange(start, Math.min(end, text.length));
    insertText(input, kept.length ? kept.join("\n") + (last ? "" : "\n") : "");
  }
  function nextConflict() {
    const next = conflicts().find(item => item.start > caretLine()) ?? conflicts()[0];
    if (!next) return;
    const row = rowsElement.children[next.start] as HTMLElement | undefined;
    if (row) scroller.scrollTop = Math.max(0, row.offsetTop - scroller.clientHeight / 4);
    const text = input.value;
    let offset = 0;
    for (let index = 0; index < next.start; index++) offset = text.indexOf("\n", offset) + 1;
    input.focus({ preventScroll: true });
    input.setSelectionRange(offset, offset);
    updateCaret();
  }
  // Saves pending edits first; the caller stages the file (and asks first if conflict markers remain).
  async function markResolved() {
    const id = loadId;
    if (dirty()) { await save(); if (dirty()) return; }
    if (id !== loadId || !props.active) return;
    props.onMarkResolved(conflicts().length);
  }

  function indent(outdent: boolean) {
    const text = input.value;
    const unit = indentUnit(text);
    const start = input.selectionStart, end = input.selectionEnd;
    if (!outdent && !text.slice(start, end).includes("\n")) { insertText(input, unit); return; }
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = end > start && text[end - 1] === "\n" ? end - 1 : end;
    const block = text.slice(lineStart, lineEnd);
    const changed = block.split("\n").map(line => outdent ? line.replace(unit === "\t" ? /^\t/ : new RegExp(`^ {1,${unit.length}}`), "") : line ? unit + line : line).join("\n");
    if (changed === block) return;
    input.setSelectionRange(lineStart, lineEnd);
    insertText(input, changed);
    input.setSelectionRange(lineStart, lineStart + changed.length);
  }
  function onKeyDown(event: KeyboardEvent) {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); event.stopPropagation(); void save(); return; }
    if (event.key === "Escape" && !dirty()) { event.preventDefault(); props.onClose(); return; }
    if (readOnly()) return;
    if (event.key === "Tab" && !event.ctrlKey && !event.altKey) { event.preventDefault(); indent(event.shiftKey); return; }
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
      const text = input.value;
      const lineStart = text.lastIndexOf("\n", input.selectionStart - 1) + 1;
      const leading = /^[ \t]*/.exec(text.slice(lineStart, input.selectionStart))?.[0] ?? "";
      event.preventDefault();
      insertText(input, `\n${leading}`);
    }
  }

  const isAdded = (index: number) => changeHighlights().added.has(index) || baseline() === null && Boolean(marks()?.added.has(index + 1));
  const removedAbove = (index: number) => removalsByLine().has(index + 1) || baseline() === null && Boolean(marks()?.removed.has(index + 1));
  const annotationRanges = () => props.target.annotation?.ranges ?? (props.target.annotation ? [props.target.annotation] : []);
  const annotationCurrent = createMemo(() => props.target.annotationContent === undefined || !doc() || props.target.annotationContent === doc()?.text);
  const isHighlighted = (index: number) => annotationCurrent() && annotationRanges().some(range => index + 1 >= range.startLine && index + 1 <= (range.endLine ?? range.startLine));
  let firstSelectedCodeRow = 0;
  let firstSelectedCodeCaret: Range | null = null;
  function rememberVisibleCodeStart() {
    const top = scroller.getBoundingClientRect().top, rows = rowsElement.children;
    let low = 0, high = rows.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (rows[middle].getBoundingClientRect().bottom <= top) low = middle + 1;
      else high = middle;
    }
    firstSelectedCodeRow = low;
    firstSelectedCodeCaret = null;
    const code = rows[low]?.querySelector<HTMLElement>(".editor-code");
    const bounds = code?.getBoundingClientRect();
    if (code && bounds && bounds.top < top) {
      const caret = document.caretRangeFromPoint?.(bounds.left + parseFloat(getComputedStyle(code).paddingLeft) + 1, top + 1);
      if (caret && code.contains(caret.startContainer)) firstSelectedCodeCaret = caret;
    }
  }
  function copyAnnotationAndCode(event: ClipboardEvent) {
    const selection = window.getSelection();
    if (!event.clipboardData || !selection?.rangeCount || selection.isCollapsed || document.activeElement === input) return;
    const range = selection.getRangeAt(0);
    const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const annotation = start?.closest(".editor-annotation");
    if (!annotation || !rowsElement?.contains(range.endContainer) || annotation.closest(".editor-pane") !== scroller.closest(".editor-pane")) return;
    const parts: string[] = [];
    function append(element: Element, firstCaret?: Range | null) {
      if (!range.intersectsNode(element)) return;
      const contents = document.createRange();
      contents.selectNodeContents(element);
      const part = range.cloneRange();
      const start = firstCaret && element.contains(firstCaret.startContainer) ? firstCaret : contents;
      if (part.compareBoundaryPoints(Range.START_TO_START, start) < 0) part.setStart(start.startContainer, start.startOffset);
      if (part.compareBoundaryPoints(Range.END_TO_END, contents) > 0) part.setEnd(contents.endContainer, contents.endOffset);
      parts.push(part.toString());
    }
    const annotationBounds = annotation.getBoundingClientRect();
    for (const paragraph of annotation.querySelectorAll("p")) {
      const rect = paragraph.getBoundingClientRect();
      if (rect.bottom > annotationBounds.top && rect.top < annotationBounds.bottom) append(paragraph);
    }
    // The DOM range also crosses the code above the scroll viewport. Copy only
    // the portion reached by the drag, with no line numbers or controls.
    for (let index = firstSelectedCodeRow; index < rowsElement.children.length; index++) {
      const row = rowsElement.children[index];
      if (!range.intersectsNode(row)) break;
      const code = row.querySelector(".editor-code");
      if (code) append(code, index === firstSelectedCodeRow ? firstSelectedCodeCaret : null);
    }
    event.clipboardData.setData("text/plain", parts.join("\n"));
    event.preventDefault();
  }
  document.addEventListener("copy", copyAnnotationAndCode);
  onCleanup(() => document.removeEventListener("copy", copyAnnotationAndCode));

  let endAnnotationDrag: (() => void) | undefined;
  onCleanup(() => endAnnotationDrag?.());
  function selectAnnotationAndCode(event: MouseEvent) {
    endAnnotationDrag?.();
    if (event.button !== 0 || !props.target.annotation || !doc() || !(event.target instanceof Element)) return;
    const pane = event.currentTarget as HTMLElement;
    const comment = ".editor-annotation p";
    const startedInComment = Boolean(event.target.closest(comment));
    if (!startedInComment && event.target !== input) return;
    let combined = false;

    // A textarea is one indivisible element in a page selection. Hit the rendered
    // code instead while dragging from a comment, without replacing the edit buffer.
    pane.classList.add("selecting-annotation");
    const anchor = document.caretRangeFromPoint?.(event.clientX, event.clientY);
    const originalScrollTop = scroller.scrollTop;
    rememberVisibleCodeStart();
    if (startedInComment) input.blur();
    else pane.classList.remove("selecting-annotation");

    function setSelectionEnd(event: MouseEvent) {
      if (!anchor) return;
      scroller.scrollTop = originalScrollTop;
      const end = document.caretRangeFromPoint?.(event.clientX, event.clientY);
      if (!end || !pane.contains(anchor.startContainer) || !pane.contains(end.startContainer)) return;
      window.getSelection()?.setBaseAndExtent(anchor.startContainer, anchor.startOffset, end.startContainer, end.startOffset);
    }
    function extend(move: MouseEvent) {
      if (!anchor || !(move.buttons & 1)) return;
      const point = document.elementFromPoint(move.clientX, move.clientY);
      if (!combined) {
        if (!point?.closest(startedInComment ? ".editor-code" : comment)) return;
        combined = true;
        if (!startedInComment) {
          input.blur();
          pane.classList.add("selecting-annotation");
        }
      }
      move.preventDefault();
      setSelectionEnd(move);
    }
    function stop(event?: Event) {
      if (event instanceof MouseEvent && event.type === "mouseup" && combined) setSelectionEnd(event);
      pane.classList.remove("selecting-annotation");
      window.removeEventListener("mousemove", extend, true);
      window.removeEventListener("mouseup", stop, true);
      window.removeEventListener("dragend", stop, true);
      window.removeEventListener("blur", stop);
      endAnnotationDrag = undefined;
      if (event?.type === "mouseup" && anchor && combined) requestAnimationFrame(() => {
        if (pane.contains(anchor.startContainer)) scroller.scrollTop = originalScrollTop;
      });
    }
    endAnnotationDrag = stop;
    window.addEventListener("mousemove", extend, true);
    window.addEventListener("mouseup", stop, true);
    window.addEventListener("dragend", stop, true);
    window.addEventListener("blur", stop);
  }
  return <>
    <div class="splitter editor-splitter" style={{ display: shown() ? undefined : "none" }} onPointerDown={event => props.onResize(event)} />
    <aside class="editor-pane" style={{ width: `${props.width}px`, display: shown() ? undefined : "none" }} aria-label={`Editor for ${props.target.path}`} onMouseDown={selectAnnotationAndCode} onPointerDown={keepUserPosition} onWheel={keepUserPosition} onKeyDown={keepUserPosition}>
      <div class="editor-tabs"><div class="editor-tab" title={props.target.path}><span class="editor-tab-name">{fileName()}</span><Show when={dirty()} fallback={<button class="editor-tab-close" title="Close editor (Esc)" aria-label="Close editor" onClick={props.onClose}>×</button>}><button class="editor-tab-close dirty" title="Unsaved changes. Close editor" aria-label="Close editor" onClick={props.onClose}><span class="dirty-dot" /></button></Show></div>
        <div class="editor-tabs-actions"><Show when={props.onToggleExpand}>{toggle => <PaneExpandButton pane="editor" expanded={Boolean(props.expanded)} onToggle={toggle()} />}</Show><Show when={!readOnly() && conflicts().length}><button class="editor-conflict-count" title="Go to the next conflict" onClick={nextConflict}>{conflicts().length} conflict{conflicts().length === 1 ? "" : "s"}</button></Show><Show when={props.conflicted && !readOnly()}><button class="editor-mark-resolved" disabled={saving()} title="Save and stage the file as resolved" onClick={() => void markResolved()}>Mark resolved</button></Show><button class="editor-open-external" disabled={!doc() || saving() || openingExternal()} aria-label={`Open ${fileName()} in ${props.externalEditorLabel}`} title={`Open working-tree file in ${props.externalEditorLabel} at line ${caretLine() + 1}${dirty() ? ". Unsaved edits stay in GitFerry." : ""}`} onClick={() => void openExternal()}>{openingExternal() ? "Opening…" : "Open in editor"}</button><Show when={readOnly()} fallback={<button class="editor-save" disabled={!dirty() || saving()} title="Save (Ctrl+S)" onClick={() => void save()}>{saving() ? "Saving…" : "Save"}</button>}><span class="editor-commit" title={`As of ${props.target.commit ?? "working tree"}`}>{revisionLabel()} · read-only</span></Show></div></div>
      <div class="editor-breadcrumbs" title={props.target.path}><Index each={crumbs()}>{(part, index) => <><Show when={index}><span class="editor-crumb-separator">›</span></Show><span class={index === crumbs().length - 1 ? "editor-crumb-file" : ""}>{part()}</span></>}</Index></div>
      <Show when={props.target.annotation}>{annotation => <section class="editor-annotation" aria-label="AI explanation" data-current={annotationCurrent()} title={annotationCurrent() ? undefined : "File changed since these comments; highlights and navigation are disabled."}><div class="editor-annotation-heading"><span>AI · {!annotationCurrent() ? "Outdated" : annotationRanges().length > 1 ? `${annotationRanges().length} ranges` : `Lines ${annotation().startLine}${annotation().endLine !== annotation().startLine ? `–${annotation().endLine}` : ""}`}</span><button title="Clear AI highlights" onClick={props.onClearAnnotation}>×</button></div><Show when={annotation().comment}><p>{annotation().comment}</p></Show><Show when={annotation().ranges}><For each={annotation().ranges}>{range => <div class="editor-annotation-range"><button title="Go to highlighted lines" disabled={!annotationCurrent()} onClick={() => reveal(range.startLine, false)}>Lines {range.startLine}{(range.endLine ?? range.startLine) !== range.startLine ? `–${range.endLine}` : ""}</button><Show when={range.comment}><p>{range.comment}</p></Show></div>}</For></Show></section>}</Show>
      <Show when={error()}>{message => <div class="editor-error" title={message()}>{describeError(message()).summary}<Show when={describeError(message()).help}>{help => <p>{help()}</p>}</Show></div>}</Show>
      <div class="editor-viewport">
      <div class="editor-scroll" ref={scroller}>
        <Show when={doc()} fallback={<div class="empty-note">{loading() ? "Loading file…" : error() ? "" : "No file loaded"}</div>}>
          <div class="editor-body" style={{ "--editor-gutter": gutter() }}>
            <div class="editor-rows" ref={rowsElement}><Index each={lines()}>{(html, index) => <div class={`editor-row ${index === caretLine() ? "caret" : ""} ${isAdded(index) ? "added" : ""} ${removedAbove(index) ? "removed-above" : ""} ${isHighlighted(index) ? "ai-highlight" : ""} ${navigationLine() === index + 1 ? "navigation-highlight" : ""} ${conflictClasses()[index] ?? ""}`}><span class="editor-line-number">{index + 1}<Show when={removalsByLine().get(index + 1)}>{change => <button class="editor-removed-marker" aria-label={`Show removed lines near line ${index + 1}`} title={`Show ${change().removed!.lines.length} removed line${change().removed!.lines.length === 1 ? "" : "s"}`} onMouseDown={event => event.preventDefault()} onClick={() => showChange(change())}>▸</button>}</Show></span><span class="editor-code" innerHTML={html()} /><Show when={!readOnly() && conflictAt().get(index)}>{conflict => <span class="editor-conflict-actions"><button onMouseDown={event => event.preventDefault()} onClick={() => resolveConflict(conflict(), "current")}>Accept current</button><button onMouseDown={event => event.preventDefault()} onClick={() => resolveConflict(conflict(), "incoming")}>Accept incoming</button><button onMouseDown={event => event.preventDefault()} onClick={() => resolveConflict(conflict(), "both")}>Accept both</button></span>}</Show></div>}</Index></div>
            <textarea class="editor-input" ref={input} aria-label={`Edit ${props.target.path}`} spellcheck={false} autocapitalize="off" autocomplete="off" wrap="soft" rows={1} cols={1} readOnly={saving() || readOnly()} onPointerDown={() => { pendingCaret = null; }} value={doc()?.text ?? ""} onInput={event => {
              keepUserPosition();
              const text = event.currentTarget.value;
              const before = lines().length;
              if (text.length > 12_000) {
                clearTimeout(syntaxTimer);
                setTyping(true);
                syntaxTimer = setTimeout(() => setTyping(false), 300);
              }
              setDoc(value => value && { ...value, text });
              // Added or removed lines shift the highlighted hunk off its lines.
              if (lines().length !== before) setMarks(null);
              updateCaret();
            }} onKeyDown={onKeyDown} onFocus={() => {
              if (pendingCaret !== null) { input.setSelectionRange(pendingCaret, pendingCaret); pendingCaret = null; }
              updateCaret();
            }} />
          </div>
        </Show>
      </div>
      <Show when={doc()}><EditorOverview changes={changes()} scroller={scroller} rows={rowsElement} error={overviewError()} onNavigate={showChange} /></Show>
      </div>
      <Show when={removedChange()}>{change => <section class="editor-removed" aria-label="Removed code" onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setRemovedStart(null); } }}>
        <div class="editor-removed-heading"><span>Removed {change().removed!.lines.length === 1 ? "line" : "lines"} {change().removed!.startLine}{change().removed!.lines.length > 1 ? `–${change().removed!.startLine + change().removed!.lines.length - 1}` : ""} · base revision</span><Show when={removals().length > 1}><button aria-label="Previous removed block" onMouseDown={event => event.preventDefault()} onClick={() => stepRemoval(-1)}>↑</button><button aria-label="Next removed block" onMouseDown={event => event.preventDefault()} onClick={() => stepRemoval(1)}>↓</button></Show><button aria-label="Close removed code" onMouseDown={event => event.preventDefault()} onClick={() => setRemovedStart(null)}>×</button></div>
        <div class="editor-removed-code"><Index each={removedLines()}>{(html, index) => <div class="editor-removed-row" data-line={change().removed!.startLine + index}><span innerHTML={html()} /></div>}</Index></div>
      </section>}</Show>
      <div class="editor-status"><span>Ln {caretLine() + 1}</span><span>{readOnly() ? "Read-only" : saving() ? "Saving…" : dirty() ? "Unsaved · Ctrl+S to save" : "Saved to working tree"}</span></div>
    </aside>
  </>;
}
