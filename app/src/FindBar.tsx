import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { findIgnored, pageMatches, pageMatchRects, revealPageMatch, selectPageMatch, type MatchRect, type PageMatch } from "./findInPage";

type FindPane = "changes" | "editor";

export function FindBar(props: { activePane: () => FindPane }) {
  const [open, setOpen] = createSignal(false), [query, setQuery] = createSignal("");
  const [scope, setScope] = createSignal<FindPane>("changes");
  const scopeLabel = () => scope() === "editor" ? "Find in file" : "Find in Changes";
  const scopeRoot = () => document.querySelector<HTMLElement>(scope() === "editor" ? ".editor-pane .editor-scroll" : ".details-pane");
  const [matches, setMatches] = createSignal<PageMatch[]>([]), [index, setIndex] = createSignal(0), [rects, setRects] = createSignal<MatchRect[]>([]);
  let input!: HTMLInputElement, origin: HTMLElement | null = null, originOffset = 0;
  let timer: ReturnType<typeof setTimeout> | undefined, frame = 0;
  let indexedRoot: HTMLElement | null = null;
  const selected = () => matches()[index()];
  const draw = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(() => setRects(open() && selected() ? pageMatchRects(selected()) : [])); };
  function reveal() {
    revealPageMatch(selected());
    // WebKit can focus a textarea when its match selection changes. Keep subsequent
    // Enter presses in Find rather than sending them to the file being searched.
    input?.focus({ preventScroll: true });
  }
  function refresh(navigate = false) {
    clearTimeout(timer); timer = undefined;
    if (!open()) return;
    const root = scopeRoot(), previous = selected(), next = root ? pageMatches(root, query()) : [];
    indexedRoot = root;
    const kept = previous ? next.findIndex(item => item.surface.anchor === previous.surface.anchor && item.start === previous.start && item.end === previous.end) : -1;
    const nearby = next.findIndex(item => item.surface.anchor === origin && item.start >= originOffset);
    setMatches(next); setIndex(navigate ? Math.max(0, nearby) : kept >= 0 ? kept : Math.min(index(), Math.max(0, next.length - 1)));
    if (navigate && selected()) reveal();
    draw();
  }
  function move(direction: number) {
    if (timer !== undefined) refresh();
    if (matches().length) { setIndex(value => (value + direction + matches().length) % matches().length); reveal(); draw(); }
  }
  function close() {
    if (timer !== undefined) refresh();
    const match = selected();
    const previousFocus = origin;
    origin = null; indexedRoot = null;
    setOpen(false); setRects([]); setMatches([]); clearTimeout(timer);
    if (match) selectPageMatch(match);
    if (match?.surface.input) match.surface.input.focus({ preventScroll: true });
    else if (!match && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
  }
  function show() {
    const pane = props.activePane();
    if (!open() || scope() !== pane) {
      setScope(pane);
      const root = scopeRoot(), focused = document.activeElement;
      if (focused instanceof HTMLElement && !findIgnored(focused)) origin = focused;
      const scopedInput = focused instanceof HTMLTextAreaElement && root?.contains(focused) ? focused : null;
      originOffset = scopedInput?.selectionStart ?? 0;
      const range = window.getSelection();
      let selection = "";
      if (scopedInput) selection = scopedInput.value.slice(originOffset, scopedInput.selectionEnd);
      else if (!(focused instanceof HTMLInputElement) && range && root?.contains(range.anchorNode) && root.contains(range.focusNode)) selection = range.toString();
      if (selection && !/[\r\n]/.test(selection) && selection.length <= 512) setQuery(selection);
      setOpen(true); refresh(true);
    }
    requestAnimationFrame(() => { input.focus(); input.select(); });
  }
  onMount(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey) return;
      const command = event.ctrlKey || event.metaKey, key = event.key.toLowerCase();
      if (command && !event.shiftKey && key === "f") { event.preventDefault(); event.stopPropagation(); show(); return; }
      if (!open()) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
      else if (event.key === "F3" || command && key === "g" || event.key === "Enter" && findIgnored(event.target as Node)) { event.preventDefault(); event.stopPropagation(); move(event.shiftKey ? -1 : 1); }
    };
    const changed = () => { if (open()) { clearTimeout(timer); timer = setTimeout(() => refresh(), 80); } };
    const observer = new MutationObserver(records => {
      if (!open()) return;
      const root = scopeRoot();
      if (root !== indexedRoot || root && records.some(record => root.contains(record.target) ||
        record.type === "attributes" && record.target.contains(root))) changed();
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
    const edited = (event: Event) => { if (open() && scopeRoot()?.contains(event.target as Node)) changed(); };
    window.addEventListener("keydown", keys, true); window.addEventListener("scroll", draw, true); window.addEventListener("resize", draw); document.addEventListener("input", edited, true);
    onCleanup(() => { observer.disconnect(); clearTimeout(timer); cancelAnimationFrame(frame); window.removeEventListener("keydown", keys, true); window.removeEventListener("scroll", draw, true); window.removeEventListener("resize", draw); document.removeEventListener("input", edited, true); });
  });
  return <div class="find-layer" data-find-ignore>
    <Show when={open()}>
      <section class="find-bar" role="search" aria-label={scopeLabel()}>
        <span class="find-scope" aria-hidden="true">{scope() === "editor" ? "File" : "Changes"}</span>
        <input ref={input} type="search" aria-label={scopeLabel()} placeholder="Find text" value={query()} onInput={event => { setQuery(event.currentTarget.value); refresh(true); }} />
        <span class="find-count" role="status" aria-live="polite">{matches().length ? `${index() + 1} of ${matches().length}` : query() ? "No matches" : ""}</span>
        <button disabled={!matches().length} aria-label="Previous match" title="Previous match (Shift+Enter)" onClick={() => move(-1)}>↑</button>
        <button disabled={!matches().length} aria-label="Next match" title="Next match (Enter)" onClick={() => move(1)}>↓</button>
        <button aria-label="Close find" title="Close find (Esc)" onClick={close}>×</button>
      </section>
      <For each={rects()}>{rect => <div class="find-highlight" aria-hidden="true" style={{ left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` }} />}</For>
    </Show>
  </div>;
}
