// Run with `pnpm test:ui` from app/; set CHROME_PATH if Chrome is elsewhere.
// Chrome stays headless; every Git operation goes through the real agent RPC.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const readline = require("node:readline");
const puppeteer = require("puppeteer-core");

const project = path.resolve(__dirname, "../..");
const agentPath = process.env.GITFERRY_AGENT_PATH || path.join(process.env.CARGO_TARGET_DIR || path.join(project, "target"), "debug", process.platform === "win32" ? "gitferry-agent.exe" : "gitferry-agent");
const chromePath = process.env.CHROME_PATH || (process.platform === "win32" ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : "/usr/bin/google-chrome");
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "gitferry-headless-"));
const screenshots = path.join(sandbox, "screenshots");
fs.mkdirSync(screenshots);
let browser, vite, agent;
let nextId = 0;
const pending = new Map();
const progressEvents = [];
const actionRequests = [];
const invalidRevisionDiffs = [];
const externalEditorRequests = [];
const windowRequests = [];
let editorOpenError = null;
let snapshotGate = null;
let actionGate = null;
let saveGate = null;
let searchGate = null;
let diffRequests = 0;
let fileReadRequests = 0;
let diffGate = null;

function git(cwd, ...args) {
  const result = spawnSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

// Refreshes can replace a node between locating and clicking it; locators retry that race.
async function click(page, selector, options) {
  await page.locator(selector).click(options);
}

async function clickWorktree(page, checkout) {
  await page.waitForFunction(path => [...document.querySelectorAll(".worktree-tab")].some(button => button.title === path), {}, checkout);
  const index = await page.$$eval(".worktree-tab", (buttons, path) => buttons.findIndex(button => button.title === path), checkout);
  await click(page, `.worktree-tab:nth-child(${index + 1})`);
}

async function openWithModifier(page, selector) {
  const key = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.down(key);
  try { await click(page, selector); }
  finally { await page.keyboard.up(key); }
}

async function openWithMenu(page, selector) {
  await click(page, selector, { button: "right" });
  await click(page, ".file-action-popover button::-p-text(Open in side editor)");
}

async function doubleClickDiffWord(page, lineText, word) {
  await page.waitForFunction(text => [...document.querySelectorAll(".diff-line .line-text")].some(line => line.textContent === text), {}, lineText);
  const point = await page.evaluate(async ({ lineText, word }) => {
    // Pane expansion restores its scroll anchor on the next frame. Measure the word after that scroll.
    await new Promise(resolve => requestAnimationFrame(resolve));
    const line = [...document.querySelectorAll(".diff-line .line-text")].find(item => item.textContent === lineText);
    if (!line) throw new Error(`Missing diff line: ${lineText}`);
    line.scrollIntoView({ block: "nearest" });
    const nodes = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
      const start = node.textContent.indexOf(word);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start); range.setEnd(node, start + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    throw new Error(`Missing diff word: ${word}`);
  }, { lineText, word });
  // Let Chromium select the word itself; an artificial Range would miss the double-click bug.
  await page.mouse.click(point.x, point.y, { count: 2 });
  await new Promise(resolve => setTimeout(resolve, 350));
  const selection = await page.evaluate(() => {
    const selected = window.getSelection();
    const anchor = selected?.anchorNode?.parentElement;
    const clipboard = new DataTransfer();
    anchor?.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: clipboard }));
    return { text: selected?.toString(), inDiff: Boolean(anchor?.closest(".diff-content")), editorFocused: document.activeElement?.classList.contains("editor-input"), copied: clipboard.getData("text/plain") };
  });
  assert.deepEqual(selection, { text: word, inDiff: true, editorFocused: false, copied: word }, "Double-clicked diff words must stay selected and copy without line numbers or diff prefixes");
  assert.ok(await page.$eval('.diff-wrap-toggle', toggle => {
    const box = toggle.getBoundingClientRect(), pane = toggle.closest('.details-pane').getBoundingClientRect();
    return box.width > 0 && box.left >= pane.left && box.right <= pane.right + 1;
  }), "Wrap lines must remain reachable when the side editor narrows the diff pane");
}

async function openDiffLineInSideEditor(page, lineText) {
  await page.waitForFunction(text => [...document.querySelectorAll(".diff-line .line-text")].some(line => line.textContent === text), {}, lineText);
  const line = await page.evaluate(text => {
    const row = [...document.querySelectorAll(".diff-line")].find(row => row.querySelector(".line-text")?.textContent === text);
    if (!row) throw new Error(`Missing diff line: ${text}`);
    row.dataset.editorTestTarget = "true";
    return row.dataset.newLine;
  }, lineText);
  const gutter = '.diff-line[data-editor-test-target="true"] .line-number';
  const selected = await page.$eval(gutter, button => button.getAttribute("aria-pressed"));
  await openWithModifier(page, gutter);
  assert.equal(await page.$eval(gutter, button => button.getAttribute("aria-pressed")), selected, "Opening a line must not toggle its staging selection");
  await page.evaluate(() => document.querySelector('[data-editor-test-target]')?.removeAttribute("data-editor-test-target"));
  await page.waitForFunction(text => document.querySelector(".editor-input")?.value.includes(text), {}, lineText);
  if (line) await page.waitForFunction(line => document.querySelector(".editor-status > span")?.textContent === `Ln ${line}`, {}, line);
}

async function selectTheme(page, theme) {
  await click(page, "button[title='Settings']");
  await page.select('select[aria-label="Color theme"]', theme);
  await click(page, ".settings-footer button");
}

async function toggleIgnoreWhitespace(page) {
  await click(page, "button[title='Settings']");
  await click(page, ".settings-body label::-p-text(Ignore whitespace-only changes)");
  await click(page, ".settings-footer button");
}

async function exerciseKeepWindowWidth(page) {
  const key = "gitferry.keepWindowWidth";
  const viewport = page.viewport();
  const preferredWidths = await page.evaluate(() => ["locationsWidth", "commitsWidth", "editorWidth"].map(key => localStorage.getItem(`gitferry.${key}`)));
  const assertFitted = async () => {
    const layout = await page.evaluate(() => {
      const editor = document.querySelector(".editor-pane").getBoundingClientRect();
      const changes = document.querySelector(".details-pane").getBoundingClientRect();
      const controls = [...document.querySelectorAll(".editor-save, .editor-open-external, .editor-tab-close")].map(button => button.getBoundingClientRect());
      return { width: innerWidth, editor: editor.width, changes: changes.width, right: editor.right,
        controlsVisible: controls.length >= 3 && controls.every(box => box.width > 0 && box.left >= 0 && box.right <= innerWidth + 1) };
    });
    assert.ok(layout.editor >= 319 && layout.changes >= 219 && layout.right <= layout.width + 1 && layout.controlsVisible, JSON.stringify(layout));
  };
  const sizingRequests = () => windowRequests.filter(command => /\|(is_maximized|set_size|set_position)$/.test(command));
  const toggleSetting = async () => {
    await click(page, "button[title='Settings']");
    await click(page, ".settings-body label::-p-text(Keep window width when opening files)");
    await click(page, ".settings-footer button");
  };
  const openAndClose = async () => {
    await openDiffLineInSideEditor(page, "two changed");
    assert.equal(await page.$eval(".workspace", element => element.style.width), "", "Opening the editor must not leave a widened workspace");
    await click(page, "button[aria-label='Close editor']");
    await page.waitForSelector(".editor-pane", { hidden: true });
  };
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), "false", "Existing automatic widening stays the default");
  await toggleSetting();
  let before = sizingRequests().length;
  await openAndClose();
  await openAndClose();
  for (let layout = 0; layout < 2; layout++) {
    if (layout) await click(page, ".layout-toggle");
    for (const width of [960, 1100]) {
      await page.setViewport({ ...viewport, width });
      await openDiffLineInSideEditor(page, "two changed");
      await assertFitted();
      await click(page, "button[title='Toggle locations']");
      await assertFitted();
      await click(page, "button[title='Toggle locations']");
      await page.setViewport({ ...viewport, width: 1920 });
      assert.equal(await page.$eval(".editor-pane", element => element.getBoundingClientRect().width), 620, "A wider window restores the preferred editor width");
      await click(page, "button[aria-label='Close editor']");
      await page.waitForSelector(".editor-pane", { hidden: true });
    }
  }
  await click(page, ".layout-toggle");
  await page.setViewport(viewport);
  assert.deepEqual(await page.evaluate(() => ["locationsWidth", "commitsWidth", "editorWidth"].map(key => localStorage.getItem(`gitferry.${key}`))), preferredWidths, "Fitting panes must preserve preferred widths");
  assert.equal(sizingRequests().length, before, "Keeping the window width must skip native sizing on repeated opens and closes");
  await page.setViewport({ ...viewport, width: 960 });
  await openDiffLineInSideEditor(page, "two changed");
  for (const [pane, splitter, delta] of [[".locations", ".locations-splitter", -8], [".commits-pane", ".commits-splitter", -8], [".editor-pane", ".editor-splitter", 8]]) {
    const start = await page.$eval(pane, element => element.getBoundingClientRect().width);
    const handle = await page.$eval(splitter, element => { const box = element.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; });
    await page.mouse.move(handle.x, handle.y); await page.mouse.down();
    await page.mouse.move(handle.x + delta, handle.y); await page.mouse.up();
    const resized = await page.$eval(pane, element => element.getBoundingClientRect().width);
    assert.ok(Math.abs(resized - (start - 8)) <= 1, `${pane} drag must start from its visible width: ${start} -> ${resized}`);
    await assertFitted();
  }
  await click(page, "button[aria-label='Close editor']");
  await page.waitForSelector(".editor-pane", { hidden: true });
  await page.evaluate(widths => ["locationsWidth", "commitsWidth", "editorWidth"].forEach((key, i) => {
    if (widths[i] === null) localStorage.removeItem(`gitferry.${key}`); else localStorage.setItem(`gitferry.${key}`, widths[i]);
  }), preferredWidths);
  await page.setViewport(viewport);
  await page.reload();
  await page.waitForSelector(".summary-diff-card .diff-content");
  assert.equal(await page.evaluate(key => localStorage.getItem(key), key), "true", "The setting survives restart");
  before = sizingRequests().length;
  await openAndClose();
  assert.equal(sizingRequests().length, before, "Restart must preserve fixed window width");
  await toggleSetting();
  await openAndClose();
  assert.ok(sizingRequests().length > before, "Turning the setting off restores native automatic widening checks");
  console.log("Window width: repeated opens and closes, restart persistence, workspace sizing and automatic-widening opt-out passed");
}

async function exerciseQuietAnnotations(page) {
  const target = makeRepo("quiet-comments-target"), reading = makeRepo("quiet-comments-reading");
  const targetText = Array.from({ length: 100 }, (_, i) => `target line ${i + 1}`).join("\n") + "\n";
  const readingText = targetText.replaceAll("target", "reading");
  fs.writeFileSync(path.join(target, "base.txt"), targetText);
  fs.writeFileSync(path.join(reading, "base.txt"), readingText);
  const index = fs.readFileSync(path.join(target, ".git/index")), head = git(target, "rev-parse", "HEAD");
  await openRepo(page, reading);
  await openDiffLineInSideEditor(page, "reading line 40");
  await page.locator(".editor-input").fill(readingText + "unsaved buffer\n");
  const position = () => page.evaluate(() => {
    const input = document.querySelector(".editor-input"), scroll = document.querySelector(".editor-scroll");
    return { value: input.value, start: input.selectionStart, end: input.selectionEnd, top: scroll.scrollTop,
      focused: document.activeElement === input, details: document.querySelector(".details-scroll").scrollTop,
      annotation: document.querySelector(".editor-annotation")?.textContent ?? null };
  });
  await page.evaluate(() => {
    const input = document.querySelector(".editor-input"); input.focus(); input.setSelectionRange(200, 220);
    document.querySelector(".editor-scroll").scrollTop = 400;
  });
  const before = await position(), sizes = windowRequests.length;
  for (const comment of ["First explanation", "Updated explanation"]) {
    const reply = await mcp(page, "annotate_file", { repository: target, file: "base.txt", revision: "working", startLine: 40, quote: "target line 40", comment });
    assert.equal(reply.error, null);
    assert.equal(reply.result.stored, true); assert.equal(reply.result.applied, false); assert.equal(reply.result.viewUnchanged, true);
    assert.deepEqual(await position(), before, "Background comments must preserve the unsaved buffer, selection, focus and both scroll positions");
  }
  let reply = await mcp(page, "write_notes", { repository: target, notes: [{ id: "quiet-note", file: "base.txt", target: "working", quote: "target line 40", note: "Saved without showing" }] });
  assert.equal(reply.error, null); assert.equal(reply.result.written, true);
  assert.deepEqual(await position(), before, "Saving notes in an unopened repository must preserve the view");
  reply = await mcp(page, "list_repositories");
  assert.equal(reply.result.repositories.find(repo => repo.active)?.path, reading);
  assert.ok(!reply.result.repositories.some(repo => repo.path === target), "Adding comments must not open a repository tab");
  assert.equal(windowRequests.length, sizes, "Adding comments must not resize or focus the window");
  await click(page, "button[aria-label='Close editor']"); await submitActionDialog(page);
  await openRepo(page, target);
  reply = await mcp(page, "reveal_file", { repository: target, file: "base.txt", revision: "working" });
  assert.equal(reply.error, null); assert.equal(reply.result.confirmed, true);
  assert.equal(reply.result.editor.annotation.comment, "Updated explanation");
  assert.equal(reply.result.editor.line, 40, "Explicit reveal uses the stored range");
  await page.evaluate(() => { document.querySelector(".editor-scroll").scrollTop = 450; });
  const sameFile = await position();
  reply = await mcp(page, "annotate_file", { repository: target, file: "base.txt", revision: "working", ranges: [{ startLine: 10, quote: "target line 10", comment: "New pending explanation" }] });
  assert.equal(reply.error, null);
  assert.deepEqual(await position(), sameFile, "Comments on the displayed file must not reset it or insert a panel while reading");
  reply = await mcp(page, "annotate_file", { repository: target, file: "base.txt", revision: "working", startLine: 10, quote: "wrong code", comment: "Invalid update" });
  assert.ok(reply.error);
  await click(page, "button[aria-label='Close editor']");
  await openDiffLineInSideEditor(page, "target line 15");
  assert.equal(await page.$eval(".editor-annotation p", item => item.textContent), "New pending explanation", "A user file open applies the last valid stored comments");
  assert.equal(await page.$eval(".editor-input", input => input.readOnly), false, "Comments must not make an ordinary working file read-only");
  await page.locator(".editor-input").fill(targetText + "unsaved change\n");
  await page.waitForFunction(() => document.querySelector(".editor-annotation")?.dataset.current === "false");
  assert.equal(await page.$$eval(".editor-row.ai-highlight", rows => rows.length), 0, "Typing invalidates the cached annotation status");
  assert.equal(fs.readFileSync(path.join(target, "base.txt"), "utf8"), targetText, "Checking annotation status must not save the buffer");
  await page.locator(".editor-input").fill(targetText);
  await page.waitForFunction(() => document.querySelector(".editor-annotation")?.dataset.current === "true");
  assert.deepEqual(await page.$$eval(".editor-row.ai-highlight .editor-line-number", rows => rows.map(row => row.textContent)), ["10"], "Restoring the original text restores its highlights");
  await click(page, "button[aria-label='Close editor']");
  fs.writeFileSync(path.join(target, "base.txt"), targetText.replace("target line 10\n", "changed source line\n"));
  reply = await mcp(page, "reveal_file", { repository: target, file: "base.txt", revision: "working" });
  assert.match(reply.error, /Code changed since these comments/);
  await openDiffLineInSideEditor(page, "target line 15");
  await page.waitForFunction(() => document.querySelector(".editor-annotation")?.dataset.current === "false");
  assert.equal(await page.$$eval(".editor-row.ai-highlight", rows => rows.length), 0, "Old comments must not highlight changed code");
  assert.equal(await page.$eval(".editor-annotation-range button", button => button.disabled), true);
  await click(page, ".editor-annotation button[title='Clear AI highlights']");
  await click(page, "button[aria-label='Close editor']");
  await openDiffLineInSideEditor(page, "target line 15");
  assert.equal(await page.$(".editor-annotation"), null, "Cleared comments must not reappear on reopening");
  await click(page, "button[aria-label='Close editor']");
  assert.deepEqual(fs.readFileSync(path.join(target, ".git/index")), index);
  assert.equal(git(target, "rev-parse", "HEAD"), head);
  assert.equal(fs.readFileSync(path.join(reading, "base.txt"), "utf8"), readingText, "Unsaved editor changes must not be written by commenting");
  await mcp(page, "close_repository", { repository: target }); await mcp(page, "close_repository", { repository: reading });
  console.log("Quiet comments: unopened and active repositories, repeated writes, unsaved buffers, scroll/focus/selection, explicit reveal, ordinary opens, stale code and clearing passed");
}

async function exerciseKeepTestsClosed(page) {
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.keepTestsClosed")), "true", "Test files should stay collapsed by default");
  const root = makeRepo("test-expansion");
  const tests = ["logic.test.ts", "logic.spec.ts", "logic_test.go", "test_logic.py", "tests/logic.ts", "__tests__/logic.ts"];
  for (const file of ["logic.ts", ...tests]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "export const value = 1;\n");
  }
  git(root, "add", "logic.ts", ...tests);
  fs.renameSync(path.join(root, "new.txt"), path.join(root, "new.test.txt"));
  const head = git(root, "rev-parse", "HEAD"), index = fs.readFileSync(path.join(root, ".git/index"));
  const actions = actionRequests.length, external = externalEditorRequests.length;
  await openRepo(page, root);
  const expanded = file => page.$eval(`.summary-diff-card[data-path='${file}'] .file-row`, row => row.getAttribute("aria-expanded") === "true");
  for (const file of [...tests, "new.test.txt"]) assert.equal(await expanded(file), false, file);
  await click(page, "button[aria-label='Close all staged changes']");
  await click(page, "button[aria-label='Open all staged changes']");
  assert.equal(await expanded("logic.ts"), true);
  for (const file of tests) assert.equal(await expanded(file), false, file);
  await click(page, "button[aria-label='Open all untracked changes']");
  assert.equal(await expanded("new.test.txt"), false, "A group containing only tests must also skip them");
  await click(page, ".summary-diff-card[data-path='logic.test.ts'] .file-row");
  assert.equal(await expanded("logic.test.ts"), true, "Tests can still be opened individually");
  await click(page, "button[aria-label='Close all changed files']");
  await click(page, "button[aria-label='Open all changed files']");
  for (const file of [...tests, "new.test.txt"]) assert.equal(await expanded(file), false, file);
  const toggleSetting = async () => {
    await click(page, "button[title='Settings']");
    await click(page, ".settings-body label::-p-text(Keep test files collapsed when expanding all)");
    await click(page, ".settings-footer button");
  };
  await toggleSetting();
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.keepTestsClosed")), "false");
  await page.reload();
  await page.waitForSelector(".statusbar");
  await openRepo(page, root);
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.keepTestsClosed")), "false", "An explicit opt-out must survive restart");
  if (await expanded("new.test.txt")) await click(page, "button[aria-label='Close all untracked changes']");
  await click(page, "button[aria-label='Open all untracked changes']");
  assert.equal(await expanded("new.test.txt"), true, "Turning off the setting allows bulk opening tests");
  await toggleSetting();
  if (await page.$("button[aria-label='Close all changed files']")) await click(page, "button[aria-label='Close all changed files']");
  await click(page, "button[aria-label='Open all changed files']");
  for (const file of [...tests, "new.test.txt"]) assert.equal(await expanded(file), false, file);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.deepEqual(fs.readFileSync(path.join(root, ".git/index")), index);
  assert.equal(actionRequests.length, actions);
  assert.equal(externalEditorRequests.length, external);
  await mcp(page, "close_repository", { repository: root });
  console.log("Test expansion: default on, mixed and tests-only groups, individual opening, global expansion and persistent opt-out passed");
}

function makeRepo(name, large = false) {
  const folder = path.join(sandbox, name);
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  fs.writeFileSync(path.join(folder, "base.txt"), "one\ntwo\nthree\n");
  git(folder, "add", "base.txt");
  git(folder, "commit", "-m", "Initial commit");
  if (large) {
    const head = git(folder, "rev-parse", "HEAD");
    for (let i = 0; i < 24; i++) git(folder, "update-ref", `refs/heads/feature/branch-${i}`, head);
    for (let i = 0; i < 158; i++) git(folder, "update-ref", `refs/remotes/origin/team/branch-${i}`, head);
    for (let i = 0; i < 414; i++) fs.writeFileSync(path.join(folder, `file-${String(i).padStart(3, "0")}.txt`), `change ${i}\n`);
  } else {
    fs.writeFileSync(path.join(folder, "base.txt"), "one\ntwo changed\nthree\n");
    fs.writeFileSync(path.join(folder, "new.txt"), "new file\n");
  }
  return folder;
}

async function exerciseReadingPosition(page) {
  const viewport = page.viewport(), root = makeRepo("reading-position");
  const actions = actionRequests.length, external = externalEditorRequests.length;
  for (const file of ["a.ts", "z.ts"]) fs.writeFileSync(path.join(root, file), "");
  git(root, "add", "a.ts", "z.ts"); git(root, "commit", "-m", "Reading fixtures");
  const head = git(root, "rev-parse", "HEAD");
  const lines = prefix => Array.from({ length: 150 }, (_, i) => `export const ${prefix}_${String(i).padStart(3, "0")} = "${"wrapped reading text ".repeat(12)}";`);
  let above = lines("above"), reading = lines("reading");
  const stage = (file, content) => { fs.writeFileSync(path.join(root, file), content.join("\n") + "\n"); git(root, "add", file); };
  stage("a.ts", above); stage("z.ts", reading);
  await page.setViewport({ width: 1100, height: 700, deviceScaleFactor: 1 });
  await openRepo(page, root);
  await page.waitForSelector('.summary-diff-card[data-path="z.ts"][data-target="staged"] .diff-line.added');
  // Exercise our anchor even in Chromium, which otherwise provides native anchoring.
  const nativeAnchor = await page.$eval(".details-scroll", pane => pane.style.getPropertyValue("overflow-anchor"));
  await page.$eval(".details-scroll", pane => pane.style.overflowAnchor = "none");
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  const locate = (needle, anchor = false) => page.evaluate(({ needle, anchor }) => {
    const pane = document.querySelector(".details-scroll");
    const scope = pane.querySelector('.summary-diff-card[data-path="z.ts"][data-target="staged"]') ?? pane;
    const row = [...scope.querySelectorAll(".diff-line.added")].find(row => row.querySelector(".line-text")?.textContent.includes(needle));
    if (!row) throw new Error(`Missing reading row: ${needle}`);
    if (anchor) pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top + 15;
    return { offset: row.getBoundingClientRect().top - pane.getBoundingClientRect().top, scrollTop: pane.scrollTop };
  }, { needle, anchor });
  const assertPosition = async (needle, before) => {
    await settle();
    const after = await locate(needle);
    assert.ok(Math.abs(after.offset - before.offset) <= 2, `${needle} moved from ${before.offset} to ${after.offset}`);
  };
  const waitText = (file, needle) => page.waitForFunction(({ file, needle }) => {
    const pane = document.querySelector(".details-scroll");
    const scope = pane.querySelector(`.summary-diff-card[data-path='${file}'][data-target='staged']`) ?? pane;
    return [...scope.querySelectorAll(".diff-line.added .line-text")].some(row => row.textContent.includes(needle));
  }, {}, { file, needle });
  await waitText("a.ts", "above_149");
  await settle();
  let position = await locate("reading_080", true);
  const note = (id, file, line, text) => ({ id, file, target: "staged", side: "new", startLine: line, quote: (file === "a.ts" ? above : reading)[line - 1], note: text });
  let reply = await mcp(page, "write_notes", { repository: root, notes: [note("above-comment", "a.ts", 10, "Earlier file comment. ".repeat(100)), note("same-file-comment", "z.ts", 20, "Earlier hunk comment. ".repeat(100))] });
  assert.equal(reply.error, null);
  await page.waitForSelector('.hunk-note[data-note-id="same-file-comment"]');
  await assertPosition("reading_080", position);
  reply = await mcp(page, "write_notes", { repository: root, notes: [note("same-file-comment", "z.ts", 20, "Expanded comment above the reader. ".repeat(200))] });
  assert.equal(reply.error, null);
  await assertPosition("reading_080", position);
  reply = await mcp(page, "write_notes", { repository: root, notes: [{ id: "above-comment", deleted: true }, { id: "same-file-comment", deleted: true }] });
  assert.equal(reply.error, null);
  await assertPosition("reading_080", position);
  // File-written notes use the shared poll rather than MCP's explicit refresh.
  fs.writeFileSync(path.join(root, ".gitferry/notes.jsonl"), JSON.stringify(note("polled-comment", "z.ts", 30, "New disk-written comment. ".repeat(100))) + "\n");
  await page.waitForSelector('.hunk-note[data-note-id="polled-comment"]');
  await assertPosition("reading_080", position);
  assert.equal(await page.$eval(".details-tab.file-tab.active", () => true).catch(() => false), false, "Writing comments must not open a different file tab");
  above = [...lines("above_grew").slice(0, 40), ...above]; stage("a.ts", above);
  await waitText("a.ts", "above_grew_039");
  await assertPosition("reading_080", position);
  above = above.slice(60); stage("a.ts", above);
  await page.waitForFunction(() => !document.querySelector('.summary-diff-card[data-path="a.ts"][data-target="staged"]')?.textContent.includes("above_grew_039"));
  await assertPosition("reading_080", position);
  fs.writeFileSync(path.join(root, "a.ts"), ""); git(root, "add", "a.ts");
  await page.waitForFunction(() => !document.querySelector('.summary-diff-card[data-path="a.ts"][data-target="staged"]'));
  await assertPosition("reading_080", position);
  await page.keyboard.down("Control"); await page.keyboard.down("Shift"); await page.keyboard.press("1"); await page.keyboard.up("Shift"); await page.keyboard.up("Control");
  await settle();
  position = await locate("reading_080", true);
  reading = [...lines("inside_grew").slice(0, 20), ...reading]; stage("z.ts", reading);
  await waitText("z.ts", "inside_grew_019");
  await assertPosition("reading_080", position);
  const index = fs.readFileSync(path.join(root, ".git/index"));
  fs.appendFileSync(path.join(root, "z.ts"), "// unstaged_only_reading_probe\n");
  await page.waitForFunction(() => document.querySelector('.summary-diff-card[data-path="z.ts"][data-target="working"]')?.textContent.includes("unstaged_only_reading_probe"));
  await assertPosition("reading_080", position);
  assert.deepEqual(fs.readFileSync(path.join(root, ".git/index")), index, "A working edit must not change the index");
  assert.equal(await page.$eval('.summary-diff-card[data-path="z.ts"][data-target="staged"]', card => card.textContent.includes("unstaged_only_reading_probe")), false);
  await click(page, '.summary-diff-card[data-path="z.ts"][data-target="staged"] .summary-open-tab');
  await page.waitForSelector(".file-tab.active");
  await waitText("z.ts", "reading_080");
  await settle();
  assert.ok(await page.$eval(".diff-heading", heading => {
    const box = heading.getBoundingClientRect(), view = heading.closest(".details-scroll").getBoundingClientRect();
    return box.top >= view.top - 1 && box.bottom <= view.bottom;
  }), "Explicitly opening a file must still reveal its heading");
  position = await locate("reading_080", true);
  reply = await mcp(page, "write_notes", { repository: root, notes: [note("file-tab-comment", "z.ts", 40, "Comment inside the open file. ".repeat(150))] });
  assert.equal(reply.error, null);
  await page.waitForSelector('.hunk-note[data-note-id="file-tab-comment"]');
  await assertPosition("reading_080", position);
  assert.equal(await page.$eval(".file-tab.active", tab => tab.title), "z.ts");
  reading = [...lines("tab_grew").slice(0, 12), ...reading]; stage("z.ts", reading);
  await waitText("z.ts", "tab_grew_011");
  await assertPosition("reading_080", position);
  const neighbour = await locate("reading_081");
  reading = reading.filter(line => !line.includes("reading_080")); stage("z.ts", reading);
  await page.waitForFunction(() => !document.querySelector(".diff-content")?.textContent.includes("reading_080"));
  await assertPosition("reading_081", neighbour);
  let release;
  const gate = diffGate = { path: root, file: "z.ts", started: false, promise: new Promise(resolve => { release = resolve; }) };
  try {
    reading = [...lines("delayed_grew").slice(0, 15), ...reading]; stage("z.ts", reading);
    await waitUntil(() => gate.started, "held staged diff response");
    const box = await page.$eval(".details-scroll", pane => { const box = pane.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; });
    await page.mouse.move(box.x, box.y); await page.mouse.wheel({ deltaY: 350 });
    await settle();
    const current = await page.$eval(".details-scroll", pane => {
      const top = pane.getBoundingClientRect().top;
      const row = [...pane.querySelectorAll(".diff-line.added")].find(row => row.getBoundingClientRect().bottom > top);
      return { needle: row.querySelector(".line-text").textContent, offset: row.getBoundingClientRect().top - top };
    });
    diffGate = null; release();
    await waitText("z.ts", "delayed_grew_014");
    await assertPosition(current.needle, current);
  } finally { diffGate = null; release(); }
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(actionRequests.length, actions, "Keeping the reading position must not run Git actions");
  assert.equal(externalEditorRequests.length, external);
  await page.screenshot({ path: path.join(screenshots, "reading-position.png") });
  await page.keyboard.press("Escape");
  await page.$eval(".details-scroll", (pane, value) => pane.style.setProperty("overflow-anchor", value), nativeAnchor);
  await mcp(page, "close_repository", { repository: root });
  await page.setViewport(viewport);
  console.log("Reading position: staged growth/shrink above the viewport, wrapped lines, file tabs, removed anchors, index isolation and user scrolling during a delayed refresh passed");
}

function makeLineRepo() {
  const folder = path.join(sandbox, "lines");
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  const original = Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n`).join("");
  fs.writeFileSync(path.join(folder, "lines.txt"), original);
  git(folder, "add", "lines.txt");
  git(folder, "commit", "-m", "Initial lines");
  fs.writeFileSync(path.join(folder, "lines.txt"), original.replace("line 3\n", "NEW 3\n").replace("line 15\n", "++prefixed\n").replace("line 25\n", "NEW 25\n"));
  return folder;
}

function makeWhitespaceRepo() {
  const folder = path.join(sandbox, "whitespace");
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  fs.writeFileSync(path.join(folder, "space.txt"), "alpha beta\nkeep\n");
  git(folder, "add", "space.txt");
  git(folder, "commit", "-m", "Initial whitespace");
  fs.writeFileSync(path.join(folder, "space.txt"), "alpha    beta\nkeep\n");
  return folder;
}

function makeConflictRepo() {
  const folder = path.join(sandbox, "conflicts");
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  fs.writeFileSync(path.join(folder, "shared.txt"), "base\n");
  git(folder, "add", ".");
  git(folder, "commit", "-m", "Base");
  git(folder, "switch", "-c", "topic");
  fs.writeFileSync(path.join(folder, "shared.txt"), "topic\n");
  git(folder, "commit", "-am", "Topic");
  git(folder, "switch", "main");
  fs.writeFileSync(path.join(folder, "shared.txt"), "main\n");
  git(folder, "commit", "-am", "Main");
  return folder;
}

function makeRebaseRepo() {
  const folder = path.join(sandbox, "rebase-plan");
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  fs.writeFileSync(path.join(folder, "base.txt"), "base\n");
  git(folder, "add", ".");
  git(folder, "commit", "-m", "Base");
  git(folder, "switch", "-c", "topic");
  for (const [name, subject] of [["a", "Add A"], ["b", "Add B"], ["c", "Add C"]]) {
    fs.writeFileSync(path.join(folder, `${name}.txt`), `${name}\n`);
    git(folder, "add", ".");
    git(folder, "commit", "-m", subject);
  }
  return folder;
}

function makeMcpRepo() {
  const folder = path.join(sandbox, "mcp");
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  fs.writeFileSync(path.join(folder, "code.txt"), "first\nold cause\nlast\n");
  git(folder, "add", "."); git(folder, "commit", "-m", "Base");
  fs.writeFileSync(path.join(folder, "code.txt"), "first\nnew cause\nlast\n");
  git(folder, "commit", "-am", "Introduce cause");
  const cause = git(folder, "rev-parse", "HEAD");
  const tree = git(folder, "rev-parse", "HEAD^{tree}");
  let head = cause;
  for (let index = 0; index < 103; index++) head = git(folder, "commit-tree", tree, "-p", head, "-m", `Later ${index}`);
  git(folder, "update-ref", "refs/heads/main", head);
  const worktree = path.join(sandbox, "mcp-topic");
  git(folder, "worktree", "add", "-b", "topic", worktree);
  return { folder, worktree, cause };
}

async function mcp(page, tool, args = {}) {
  // Rust serializes absent Option fields as null before dispatching the frontend event.
  if (tool === "write_notes" && args.notes) args = { ...args, notes: args.notes.map(note => ({
    file: null, quote: null, note: null, target: null, side: null, startLine: null,
    before: null, after: null, deleted: null, ...note,
  })) };
  return page.evaluate(({ tool, args }) => new Promise(resolve => {
    const id = ++window.__mcpId;
    window.__mcpWaiters.set(id, resolve);
    window.__eventCallbacks["mcp-request"]({ event: "mcp-request", payload: { id, tool, arguments: args, deadline: Date.now() + 45000 } });
  }), { tool, args });
}
async function exerciseFileContextMenu(page, repository) {
  await page.evaluate(() => {
    window.__originalClipboardWrite = navigator.clipboard.writeText;
    navigator.clipboard.writeText = async text => { window.__copiedFileText = text; };
    window.__fileContextListener = event => { window.__fileContextPrevented = event.defaultPrevented; };
    document.addEventListener("contextmenu", window.__fileContextListener);
  });
  try {
    await click(page, ".diff-heading-path", { button: "right" });
    await page.waitForSelector('.file-action-popover[role="menu"]');
    assert.equal(await page.evaluate(() => window.__fileContextPrevented), true, "File menu replaces the browser context menu");
    await click(page, ".file-action-popover button::-p-text(Copy path)");
    assert.equal(await page.evaluate(() => window.__copiedFileText), path.join(repository.folder, "code.txt"));
    assert.equal(await page.$(".file-action-popover"), null);
    await click(page, ".diff-heading-path", { button: "right" });
    await page.keyboard.press("Escape");
    assert.equal(await page.$(".file-action-popover"), null, "Escape dismisses the menu");
    await click(page, ".details-tab:first-child");
    await page.waitForSelector('.summary-diff-card[data-path="code.txt"] .diff-content');
    await click(page, '.summary-diff-card[data-path="code.txt"] .file-path', { button: "right" });
    await click(page, ".file-action-popover button::-p-text(Copy relative path)");
    assert.equal(await page.evaluate(() => window.__copiedFileText), "code.txt");
    await page.evaluate(() => {
      const text = document.querySelector('.summary-diff-card[data-path="code.txt"] .diff-line.added .line-text');
      const range = document.createRange(); range.selectNodeContents(text);
      window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
    });
    await click(page, '.summary-diff-card[data-path="code.txt"] .diff-line.added .line-text', { button: "right" });
    assert.equal(await page.$eval(".file-action-popover button:first-of-type", button => button.textContent), "Copy");
    await click(page, ".file-action-popover button:first-of-type");
    assert.equal(await page.evaluate(() => window.__copiedFileText), "+working cause", "Copy preserves diff prefixes after menu focus changes");
    await click(page, '.summary-diff-card[data-path="code.txt"] .file-path', { button: "right" });
    await click(page, ".details-tab:first-child");
    assert.equal(await page.$(".file-action-popover"), null, "Clicking outside dismisses the menu");
    await page.evaluate(() => window.getSelection().removeAllRanges());
  } finally {
    await page.evaluate(() => {
      navigator.clipboard.writeText = window.__originalClipboardWrite;
      document.removeEventListener("contextmenu", window.__fileContextListener);
    });
  }
  console.log("File context menu: full and relative paths, diff copying, Escape and outside dismissal passed");
}
async function exerciseWorktreeRemoval(page) {
  const folder = makeRepo("worktree-removal"), linked = path.join(sandbox, "remove-this-checkout");
  git(folder, "worktree", "add", "-b", "remove-topic", linked);
  await openRepo(page, folder); await clickWorktree(page, linked);
  await page.waitForSelector(".worktree-tab.active .worktree-merged");
  fs.writeFileSync(path.join(linked, "base.txt"), "staged change awaiting commit\n");
  await page.waitForFunction(() => !document.querySelector(".worktree-tab.active .worktree-merged"));
  git(linked, "add", "base.txt");
  git(linked, "restore", "--staged", "base.txt"); git(linked, "restore", "base.txt");
  await page.waitForSelector(".worktree-tab.active .worktree-merged");
  // Start from a dirty snapshot, so a cached clean badge cannot mask a missing refresh.
  fs.writeFileSync(path.join(linked, "base.txt"), "discard this last change\n");
  await shortcut(page, "r");
  await page.waitForSelector(".summary-diff-heading .row-action::-p-text(Discard)");
  await page.waitForFunction(() => !document.querySelector(".worktree-tab.active .worktree-merged"));
  await click(page, ".summary-diff-heading .row-action::-p-text(Discard)");
  await click(page, ".summary-diff-heading .row-action.armed");
  await page.waitForSelector(".worktree-tab.active .worktree-merged");
  assert.equal(git(linked, "status", "--porcelain"), "");
  const requestRemoval = async () => {
    await page.waitForFunction(() => document.querySelector(".worktree-tab.active") && !document.querySelector(".worktree-tab.active").disabled);
    await click(page, ".worktree-tab.active", { button: "right" });
    await click(page, ".worktree-action-popover button");
    await page.waitForSelector(".action-dialog");
    assert.ok((await page.$eval(".action-dialog-body", body => body.textContent)).includes(linked));
  };
  const count = () => actionRequests.filter(request => request.kind === "remove_worktree").length;
  const initial = count();
  await requestRemoval(); await page.keyboard.press("Escape");
  assert.equal(count(), initial); assert.ok(fs.existsSync(linked));
  const untracked = path.join(linked, "keep.txt"); fs.writeFileSync(untracked, "Do not delete\n");
  await page.waitForFunction(() => !document.querySelector(".worktree-tab.active .worktree-merged"));
  await requestRemoval(); await submitActionDialog(page);
  await page.waitForFunction(() => document.body.textContent.includes("contains modified or untracked files"));
  assert.equal(count(), initial + 1); assert.equal(fs.readFileSync(untracked, "utf8"), "Do not delete\n");
  fs.unlinkSync(untracked);
  await clickWorktree(page, linked);
  fs.writeFileSync(path.join(linked, "base.txt"), "edited on disk\n");
  await shortcut(page, "r");
  await page.waitForFunction(() => [...document.querySelectorAll('.summary-diff-card[data-path="base.txt"] .line-text')].some(line => line.textContent === "edited on disk"));
  await openDiffLineInSideEditor(page, "edited on disk");
  await page.waitForSelector(".editor-input");
  await page.locator(".editor-input").fill("unsaved in editor\n");
  await requestRemoval(); await submitActionDialog(page);
  await page.waitForFunction(() => document.body.textContent.includes("Save or discard the unsaved editor changes"));
  assert.equal(count(), initial + 1, "Unsaved editor changes block deletion before Git runs");
  assert.equal(await page.$eval(".editor-input", input => input.value), "unsaved in editor\n");
  await click(page, "button[aria-label='Close editor']");
  await page.waitForSelector(".action-dialog"); await submitActionDialog(page);
  git(linked, "restore", "base.txt");
  await requestRemoval(); await submitActionDialog(page);
  await waitUntil(() => !fs.existsSync(linked), "remove confirmed clean worktree");
  await page.waitForFunction(() => !document.querySelector(".worktree-tabbar"));
  await waitForAction(page);
  assert.equal(count(), initial + 2);
  assert.ok(git(folder, "show-ref", "--verify", "refs/heads/remove-topic"));
  assert.ok(fs.existsSync(folder));
  const broken = path.join(sandbox, "stale-checkout");
  git(folder, "worktree", "add", "-b", "stale-topic", broken);
  fs.writeFileSync(path.join(broken, "preserved.txt"), "Keep these leftover files\n");
  fs.unlinkSync(path.join(broken, ".git"));
  await shortcut(page, "r");
  await page.waitForSelector(".worktree-unavailable");
  const staleIndex = await page.$$eval(".worktree-tab", (tabs, path) => tabs.findIndex(tab => tab.title === path), broken);
  await click(page, `.worktree-tab:nth-child(${staleIndex + 1})`, { button: "right" });
  await click(page, ".worktree-action-popover button");
  await page.waitForSelector(".action-dialog");
  assert.match(await page.$eval(".action-dialog-body", body => body.textContent), /remaining folder and files will be kept/);
  await submitActionDialog(page);
  await page.waitForFunction(() => !document.querySelector(".worktree-unavailable"));
  await waitForAction(page);
  assert.equal(fs.readFileSync(path.join(broken, "preserved.txt"), "utf8"), "Keep these leftover files\n");
  assert.ok(git(folder, "show-ref", "--verify", "refs/heads/stale-topic"));
  assert.ok(fs.readdirSync(path.join(folder, ".git", "gitferry-removed-worktrees")).length === 1);
  const closed = await mcp(page, "close_repository", { repository: folder });
  assert.equal(closed.error, null);
  console.log("Worktree removal: confirmation cancellation, dirty checkout and unsaved editor refusal, active checkout removal and branch preservation passed");
}

async function exerciseNotes(page, repository) {
  const file = "notes-example.txt", source = path.join(repository.folder, file);
  const notesPath = path.join(repository.folder, ".gitferry", "notes.jsonl");
  fs.writeFileSync(source, "scroll();\nbetween loops\nscroll();\n");
  const note = { id: "first-loop", file, target: "untracked", quote: "scroll();", note: "Wait for the first viewport update.", startLine: 1 };
  const binary = path.join(repository.folder, "notes-binary.bin");
  fs.writeFileSync(binary, Buffer.from([0, 1]));
  let invalid = await mcp(page, "write_notes", { repository: repository.folder, notes: [{ ...note, file: "notes-binary.bin", quote: "Binary file" }] });
  assert.match(invalid.error, /Binary files/); fs.unlinkSync(binary);
  let reply = await mcp(page, "write_notes", { repository: repository.folder, notes: [note], validateOnly: true });
  assert.equal(reply.error, null); assert.equal(reply.result.written, false);
  assert.equal(reply.result.notes[0].line, 1); assert.equal(fs.existsSync(notesPath), false);
  reply = await mcp(page, "write_notes", { repository: repository.folder, notes: [{ ...note, startLine: undefined }] });
  assert.match(reply.error, /ambiguous/); assert.equal(fs.existsSync(notesPath), false);
  reply = await mcp(page, "write_notes", { repository: repository.folder, notes: [note, { ...note, id: "bad", startLine: 2 }] });
  assert.match(reply.error, /line 2/); assert.equal(fs.existsSync(notesPath), false, "A bad anchor rejects the whole batch");
  reply = await mcp(page, "write_notes", { repository: repository.folder, notes: [note, { ...note, id: "second-loop", startLine: 3, note: "Wait for the second viewport update." }] });
  assert.equal(reply.error, null); assert.deepEqual(reply.result.notes.map(note => note.line), [1, 3]);
  const valid = fs.readFileSync(notesPath, "utf8");
  assert.ok(!valid.includes("\r"));
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: "untracked", file });
  assert.equal(reply.error, null);
  await page.waitForFunction(() => document.querySelectorAll(".hunk-note").length === 2);
  const rendered = await page.$$eval(".hunk-notes", blocks => blocks.map(block => block.nextElementSibling.dataset.newLine));
  assert.deepEqual(rendered, ["1", "3"], "Notes appear over their separate loops, not an import");
  fs.writeFileSync(notesPath, valid.replace(/\n$/, "\r\n") + "bad json\n");
  await page.waitForFunction(() => document.querySelector(".hunk-notes-error")?.textContent.includes("Notes line 3"));
  assert.equal(await page.$$eval(".hunk-note", notes => notes.length), 2);
  fs.writeFileSync(notesPath, Buffer.from([0xff]));
  await page.waitForFunction(() => document.querySelector(".hunk-notes-error")?.textContent.includes("UTF-8"));
  assert.equal(await page.$$eval(".hunk-note", notes => notes.length), 2, "Read failure retains previously loaded notes");
  fs.writeFileSync(notesPath, valid.replace(/\n/g, "\r\n"));
  await page.waitForFunction(() => !document.querySelector(".hunk-notes-error"));
  git(repository.folder, "add", file);
  fs.writeFileSync(source, "working only\nbetween loops\nscroll();\n");
  reply = await mcp(page, "write_notes", { repository: repository.folder, notes: [{ ...note, id: "working-line", target: "working", side: "new", quote: "working only" }] });
  assert.equal(reply.error, null); assert.equal(reply.result.notes[0].target, "working");
  assert.equal(reply.result.notes[0].line, 1);
  reply = await mcp(page, "write_notes", { repository: repository.folder, notes: [{ ...note, target: "staged" }] });
  assert.equal(reply.error, null); assert.equal(reply.result.notes[0].target, "staged");
  assert.ok(!fs.readFileSync(notesPath, "utf8").includes("\r"), "Writer normalizes earlier CRLF records too");
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: "staged", file });
  assert.equal(reply.error, null);
  await page.waitForFunction(() => document.querySelector(".hunk-note")?.textContent.includes("first viewport"));
  reply = await mcp(page, "write_notes", { repository: repository.folder, notes: [{ id: "first-loop", deleted: true }, { id: "second-loop", deleted: true }, { id: "working-line", deleted: true }] });
  assert.equal(reply.error, null);
  await page.waitForFunction(() => !document.querySelector(".hunk-note"));
  git(repository.folder, "restore", "--staged", file);
  fs.unlinkSync(source); fs.unlinkSync(notesPath); fs.rmdirSync(path.dirname(notesPath));
}

async function exerciseComparisonNotes(page) {
  const folder = path.join(sandbox, "comparison-notes"), file = "review.txt";
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test"); git(folder, "config", "user.email", "gitferry@example.test");
  const lines = Array.from({ length: 220 }, (_, index) => `original line ${index + 1}`);
  fs.writeFileSync(path.join(folder, file), lines.join("\n") + "\n");
  git(folder, "add", "."); git(folder, "commit", "-m", "Review base");
  const base = git(folder, "rev-parse", "HEAD");
  git(folder, "switch", "-c", "review-topic");
  lines[9] = "first reviewed change"; lines[209] = "second reviewed change";
  for (let index = 10; index < 180; index++) lines[index] = `changed line ${index + 1}`;
  fs.writeFileSync(path.join(folder, file), lines.join("\n") + "\n");
  git(folder, "commit", "-am", "Review changes");
  const head = git(folder, "rev-parse", "HEAD"), target = `${base}..${head}`;
  const notesPath = path.join(folder, ".gitferry", "notes.jsonl");
  assert.equal((await mcp(page, "open_repository", { repository: folder })).error, null);
  let reply = await mcp(page, "reveal_change", { repository: folder, commit: target, file });
  assert.equal(reply.error, null);
  assert.equal((await mcp(page, "get_view")).result.comparison.target, target);
  const note = { id: "comparison-review", file, target: "compare", side: "new", startLine: 210, quote: lines[209], note: "Keep the later block anchored to this exact comparison." };
  await page.evaluate(() => { window.__originalHasFocus = document.hasFocus; document.hasFocus = () => false; });
  reply = await mcp(page, "write_notes", { repository: folder, notes: [note] });
  await page.evaluate(() => { document.hasFocus = window.__originalHasFocus; });
  assert.equal(reply.error, null);
  assert.equal(reply.result.notes[0].target, target, "The compare alias is saved as immutable SHAs");
  assert.equal(reply.result.persistent, true);
  assert.equal(reply.result.visibility[0].saved, true);
  assert.equal(reply.result.visibility[0].rendered, true);
  assert.equal(reply.result.visibility[0].visible, false, "Saving does not imply viewport visibility");
  assert.ok(!fs.readFileSync(notesPath, "utf8").includes("\r"));
  reply = await mcp(page, "reveal_note", { repository: folder, id: note.id });
  assert.equal(reply.error, null);
  assert.equal(reply.result.note.surface, "summary");
  assert.equal(reply.result.note.visible, true); assert.equal(reply.result.note.matched, true);
  assert.equal(reply.result.comparison.target, target);
  let view = (await mcp(page, "get_view", { noteIds: [note.id, "missing"] })).result;
  assert.equal(view.notes[0].visible, true); assert.deepEqual(view.missingNoteIds, ["missing"]);
  await click(page, `.summary-diff-card[data-path="${file}"] .file-row`);
  view = (await mcp(page, "get_view", { noteIds: [note.id] })).result;
  assert.equal(view.notes[0].saved, true); assert.equal(view.notes[0].rendered, false);
  assert.equal(view.notes[0].reason, "file_closed_collapsed_or_not_loaded");
  reply = await mcp(page, "reveal_note", { repository: folder, id: note.id, view: "diff" });
  assert.equal(reply.error, null); assert.equal(reply.result.note.surface, "file_diff"); assert.equal(reply.result.note.visible, true);
  reply = await mcp(page, "reveal_file", { repository: folder, revision: head, file, startLine: 10, comment: "Temporary editor explanation" });
  assert.equal(reply.error, null); assert.equal(reply.result.placement.surface, "side_editor");
  assert.equal(reply.result.persistent, false); assert.equal(reply.result.placement.shownInSummary, false);
  assert.equal(reply.result.placement.comments[0].rendered, true);
  view = (await mcp(page, "get_view", { noteIds: [note.id] })).result;
  assert.equal(view.editor.annotationPlacement.surface, "side_editor");
  assert.equal(view.notes[0].reason, "different_target");
  await click(page, ".editor-tab-close");
  // Commit notes and full-context-only notes use the same writer and reveal path.
  const committed = { ...note, id: "commit-review", target: head, startLine: 10, quote: lines[9], note: "This explanation belongs to the committed version." };
  const context = { ...note, id: "context-review", target, startLine: 198, quote: lines[197], note: "This anchor is outside ordinary hunk context." };
  reply = await mcp(page, "write_notes", { repository: folder, notes: [committed, context] });
  assert.equal(reply.error, null);
  reply = await mcp(page, "reveal_note", { repository: folder, id: committed.id });
  assert.equal(reply.error, null); assert.equal(reply.result.commit, head); assert.equal(reply.result.note.visible, true);
  assert.equal((await mcp(page, "get_view", { noteIds: [note.id] })).result.notes[0].reason, "different_target");
  reply = await mcp(page, "reveal_note", { repository: folder, id: context.id });
  assert.match(reply.error, /view:diff/);
  reply = await mcp(page, "reveal_note", { repository: folder, id: context.id, view: "diff" });
  assert.equal(reply.error, null); assert.equal(reply.result.note.visible, true);
  const saved = fs.readFileSync(notesPath, "utf8");
  fs.writeFileSync(notesPath, Buffer.from([0xff]));
  view = (await mcp(page, "get_view", { noteIds: [note.id] })).result;
  assert.match(view.notesError, /UTF-8/);
  fs.writeFileSync(notesPath, saved);
  // A new branch tip must not make an older review appear to cover new changes.
  fs.writeFileSync(path.join(folder, "later.txt"), "later change\n");
  git(folder, "add", "later.txt"); git(folder, "commit", "-m", "Later review change");
  const next = git(folder, "rev-parse", "HEAD");
  reply = await mcp(page, "reveal_change", { repository: folder, commit: `${base}..${next}`, file });
  assert.equal(reply.error, null);
  assert.equal((await mcp(page, "get_view", { noteIds: [note.id] })).result.notes[0].reason, "different_target");
  await page.reload({ waitUntil: "domcontentloaded" }); await page.waitForSelector(".workspace");
  await page.waitForFunction(() => !document.querySelector(".repo-tab.loading"));
  await page.waitForSelector(".compare-row.selected");
  await page.waitForFunction(() => document.querySelector(".compare-row.selected small")?.textContent.includes("commit"));
  reply = await mcp(page, "reveal_note", { repository: folder, id: note.id });
  assert.equal(reply.error, null); assert.equal(reply.result.comparison.target, target); assert.equal(reply.result.note.visible, true);
  assert.equal((await mcp(page, "reveal_note", { repository: folder, id: "missing" })).error.includes("not found"), true);
  assert.equal(git(folder, "branch", "--show-current"), "review-topic");
  assert.equal(git(folder, "rev-parse", "HEAD"), next);
  assert.equal(git(folder, "diff"), ""); assert.equal(git(folder, "diff", "--cached"), "");
  assert.equal((await mcp(page, "close_repository", { repository: folder })).error, null);
  console.log("Comparison notes: pinned scopes, Summary/diff navigation, visibility, persistence, full context and read errors passed");
}

async function exerciseMcp(page, repository, restore) {
  let reply = await mcp(page, "open_repository", { repository: repository.folder, branch: "main" });
  assert.equal(reply.error, null);
  for (const query of [repository.cause.slice(0, 8), repository.cause.toUpperCase()]) {
    reply = await mcp(page, "search_commits", { repository: repository.folder, query });
    assert.equal(reply.error, null);
    assert.deepEqual(reply.result.commits.map(commit => commit.hash), [repository.cause]);
    assert.equal(reply.result.hasMore, false);
  }
  await click(page, "button[title='Search commits']");
  await page.locator(".search-box input").fill(repository.cause.slice(0, 8));
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelectorAll(".commit-row.search-result").length === 1);
  assert.match(await page.$eval(".commit-row.search-result", row => row.textContent), /Introduce cause/);
  await click(page, ".commit-row.search-result");
  assert.equal((await mcp(page, "get_view")).result.commit, repository.cause);
  await click(page, ".search-box button[title='Clear search']");
  await exerciseNotes(page, repository);
  await mcp(page, "open_repository", { repository: repository.worktree, branch: "topic" });
  reply = await mcp(page, "list_repositories");
  assert.equal(reply.result.repositories.find(tab => tab.path === repository.folder).branch, "main");
  assert.equal(reply.result.repositories.find(tab => tab.path === repository.worktree).branch, "topic");
  const tabCount = reply.result.repositories.length;
  // Enumeration must not mark an inactive tab refreshed without updating its history and refs.
  fs.writeFileSync(path.join(repository.folder, "external.txt"), "external commit\n");
  git(repository.folder, "add", "."); git(repository.folder, "commit", "-m", "External enumeration change");
  reply = await mcp(page, "list_repositories");
  assert.equal(reply.result.repositories.find(tab => tab.path === repository.folder).head, git(repository.folder, "rev-parse", "HEAD"));
  await click(page, '.tab-main[title^="mcp ·"]');
  await clickWorktree(page, repository.folder);
  await page.waitForFunction(() => document.querySelector(".commit-scroll")?.textContent.includes("External enumeration change"));
  await mcp(page, "open_repository", { repository: repository.worktree });
  fs.writeFileSync(path.join(repository.folder, "external.txt"), "external reveal\n");
  git(repository.folder, "commit", "-am", "External reveal change");
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: repository.cause });
  assert.equal(reply.error, null);
  await page.waitForFunction(() => document.querySelector(".commit-scroll")?.textContent.includes("External reveal change"));
  await page.waitForSelector(".commit-actions summary");
  await click(page, ".commit-actions summary");
  await click(page, ".commit-actions button::-p-text(Reset hard)");
  await page.waitForSelector(".action-dialog");
  const heads = [repository.folder, repository.worktree].map(folder => git(folder, "rev-parse", "HEAD"));
  for (const tool of ["open_repository", "close_repository", "show_branch", "reveal_change", "reveal_file"]) {
    reply = await mcp(page, tool, { repository: repository.worktree, branch: "topic", commit: repository.cause });
    assert.match(reply.error, /dialog/, `${tool} must not navigate while a confirmation is open`);
  }
  // Simulate asynchronous navigation already started before the dialog appeared.
  await page.evaluate(path => [...document.querySelectorAll(".worktree-tab")].find(button => button.title === path)?.click(), repository.worktree);
  await submitActionDialog(page);
  await page.waitForFunction(() => document.querySelector(".error-bar")?.textContent.includes("Repository changed"));
  assert.deepEqual([repository.folder, repository.worktree].map(folder => git(folder, "rev-parse", "HEAD")), heads, "A confirmation from another tab must not execute");
  await click(page, "button[title='Dismiss error']");
  const alias = process.platform === "win32" ? repository.folder.replaceAll("\\", "/").toUpperCase() : `${repository.folder}/`;
  reply = await mcp(page, "open_repository", { repository: alias, branch: "main" });
  assert.equal(reply.error, null);
  assert.equal((await mcp(page, "list_repositories")).result.repositories.length, tabCount, "Reuse existing canonical tab");
  reply = await mcp(page, "open_repository", { repository: repository.folder, branch: "topic" });
  assert.match(reply.error, /expected topic/);
  reply = await mcp(page, "find_changes", { repository: repository.folder, query: "new cause", offset: 0 });
  assert.equal(reply.result.commits[0].hash, repository.cause);
  reply = await mcp(page, "reveal_change", { repository: repository.folder, branch: "main", commit: repository.cause, file: "code.txt", highlights: [
    { kind: "lines", side: "old", startLine: 2, quote: "old cause" },
    { kind: "lines", side: "new", startLine: 2, quote: "new cause" },
  ] });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  assert.equal(reply.result.highlights.length, 2);
  assert.equal(await page.$$eval(".diff-line.ai-highlight", rows => rows.length), 2);
  assert.match(await page.$eval(".commit-row.selected", row => row.textContent), /Introduce cause/, "Reveal commits beyond the first history page");
  assert.equal(git(repository.folder, "branch", "--show-current"), "main");
  assert.equal(git(repository.folder, "diff"), "");
  await exerciseSearchPaging(page);
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: repository.cause, file: "code.txt", highlights: [{ kind: "hunk", hunkIndex: 0 }] });
  assert.equal(reply.error, null);
  assert.ok(reply.result.highlights.length > 2);
  await click(page, "button[title='Clear AI highlights']");
  assert.equal(await page.$$eval(".diff-line.ai-highlight", rows => rows.length), 0);
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: repository.cause, file: "code.txt", highlights: [{ kind: "lines", side: "old", startLine: 2, quote: "wrong" }] });
  assert.match(reply.error, /quote/);
  reply = await mcp(page, "show_branch", { repository: repository.worktree, branch: "main" });
  assert.equal(reply.error, null);
  assert.equal(reply.result.branch, "topic", "Browsing preserves the checked-out branch");
  assert.equal(git(repository.worktree, "branch", "--show-current"), "topic");
  fs.writeFileSync(path.join(repository.worktree, "topic-only.txt"), "topic side\n");
  git(repository.worktree, "add", "."); git(repository.worktree, "commit", "-m", "Topic side");
  const secondParent = git(repository.worktree, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repository.folder, "main-only.txt"), "main side\n");
  git(repository.folder, "add", "."); git(repository.folder, "commit", "-m", "Main side");
  git(repository.folder, "merge", "--no-ff", "topic", "-m", "Merge topic");
  const merge = git(repository.folder, "rev-parse", "HEAD");
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: merge, parent: secondParent, file: "main-only.txt", highlights: [{ kind: "lines", side: "new", startLine: 1, quote: "main side" }] });
  assert.equal(reply.error, null);
  assert.equal(reply.result.target, `${secondParent}..${merge}`);
  assert.equal(reply.result.highlights[0].newNumber, 1);
  git(repository.folder, "mv", "code.txt", "renamed.txt"); git(repository.folder, "commit", "-m", "Rename code");
  reply = await mcp(page, "file_history", { repository: repository.folder, file: "renamed.txt", revision: "HEAD", offset: 0 });
  assert.ok(reply.result.commits.some(commit => commit.hash === repository.cause));
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: repository.cause, file: "code.txt", highlights: [{ kind: "lines", side: "new", startLine: 2 }] });
  assert.equal(reply.error, null, "Historical navigation uses the file path at the selected commit");
  git(repository.folder, "mv", "renamed.txt", "code.txt"); git(repository.folder, "commit", "-m", "Restore name");
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "first\nworking cause\nlast\n");
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: "working", file: "code.txt", highlights: [{ kind: "lines", side: "new", startLine: 2, quote: "working cause" }] });
  assert.equal(reply.error, null);
  assert.equal(await page.$$eval(".diff-line.ai-highlight.selected", rows => rows.length), 0, "AI highlights never select lines for staging");
  await exerciseFileContextMenu(page, repository);
  await click(page, '.summary-diff-card[data-path="code.txt"] .summary-open-tab');
  await page.waitForSelector(".diff-line.added .line-number.selectable");
  await clickChangedLine(page, "+working cause");
  reply = await mcp(page, "get_view");
  assert.ok(reply.result.selection.lines.some(row => row.newNumber === 2));
  await click(page, ".details-tab:first-child");
  await page.waitForSelector('.summary-diff-card[data-path="code.txt"] .diff-content');
  await clickChangedLine(page, "+working cause");
  reply = await mcp(page, "get_view");
  assert.equal(reply.result.file, "code.txt", "Summary selections must identify their file");
  assert.equal(reply.result.target, "working");
  assert.ok(reply.result.selection.lines.some(row => row.newNumber === 2));
  await page.evaluate(() => {
    const text = document.querySelector('.summary-diff-card[data-path="code.txt"] .diff-line.added .line-text');
    const range = document.createRange(); range.selectNodeContents(text);
    window.getSelection().removeAllRanges(); window.getSelection().addRange(range);
  });
  reply = await mcp(page, "get_view");
  assert.equal(reply.result.selection.textSelection.text, "working cause");
  assert.ok(reply.result.selection.textSelection.lines.some(row => row.file === "code.txt" && row.target === "working" && row.newNumber === 2));
  await page.evaluate(() => window.getSelection().removeAllRanges());
  await doubleClickDiffWord(page, "working cause", "cause");
  await doubleClickDiffWord(page, "working cause", "cause");
  await page.screenshot({ path: path.join(screenshots, "diff-word-selection.png") });
  assert.equal(await page.$(".editor-input"), null, "Double-clicking Summary code only selects text");
  await openDiffLineInSideEditor(page, "working cause");
  await doubleClickDiffWord(page, "working cause", "cause");
  await click(page, ".editor-tab-close");
  await click(page, '.summary-diff-card[data-path="code.txt"] .summary-open-tab');
  await doubleClickDiffWord(page, "working cause", "cause");
  await openDiffLineInSideEditor(page, "working cause");
  await click(page, ".editor-input");
  assert.equal(await page.$eval(".editor-input", input => document.activeElement === input), true, "The editor still accepts focus when clicked");
  await click(page, ".editor-tab-close");
  // AI evidence follows the index, even if the same file has newer unstaged edits.
  await click(page, ".details-tab:first-child");
  fs.writeFileSync(path.join(repository.folder, "staged-extra.txt"), "first staged line\nsecond staged line\n");
  git(repository.folder, "add", "code.txt", "staged-extra.txt");
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "first\nunstaged cause\nlast\n");
  const stagedState = { index: git(repository.folder, "diff", "--cached"), work: git(repository.folder, "diff"), status: git(repository.folder, "status", "--porcelain") };
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: "staged", file: "code.txt" });
  assert.equal(reply.error, null);
  await click(page, ".details-tab:first-child");
  await click(page, '.summary-diff-card[data-path="code.txt"][data-target="staged"] .file-row');
  assert.equal(await page.$eval('.summary-diff-card[data-path="code.txt"][data-target="staged"] .file-row', row => row.getAttribute("aria-expanded")), "false");
  reply = await mcp(page, "get_diff", { repository: repository.folder, commit: "staged", file: "code.txt" });
  assert.ok(reply.result.rows.some(row => row.newNumber === 2 && row.line === "+working cause"));
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: "staged", file: "code.txt", highlights: [
    { kind: "lines", side: "old", startLine: 2, quote: "new cause" },
    { kind: "lines", side: "new", startLine: 2, quote: "working cause" },
  ] });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  assert.equal(reply.result.target, "staged");
  assert.equal(reply.result.highlights.length, 2);
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: "staged", file: "staged-extra.txt", highlights: [{ kind: "hunk", hunkIndex: 0, quote: "second staged line" }] });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  const extraHighlightCount = reply.result.highlights.length;
  await click(page, ".details-tab:first-child");
  await page.waitForSelector('.summary-diff-card[data-path="staged-extra.txt"] .diff-line.ai-highlight');
  const stagedCode = '.summary-diff-card[data-path="code.txt"][data-target="staged"]';
  assert.equal(await page.$$eval(`${stagedCode} .diff-line.ai-highlight`, rows => rows.length), 2, "Summary retains the earlier file's AI highlights and expands it");
  assert.equal(await page.$$eval('.summary-diff-card[data-target="working"] .diff-line.ai-highlight', rows => rows.length), 0, "Staged highlights do not bleed into newer working edits");
  await click(page, `${stagedCode} .file-row`);
  assert.equal(await page.$$eval(`${stagedCode} .diff-line.ai-highlight`, rows => rows.length), 0, "A collapsed file has no rendered highlights");
  await click(page, `${stagedCode} .file-row`);
  reply = await mcp(page, "get_view");
  assert.equal(reply.result.target, "staged");
  assert.equal(reply.result.highlights.length, 2);
  assert.equal(await page.$$eval(".diff-line.ai-highlight.selected", rows => rows.length), 0, "Evidence does not select staged lines for unstaging");
  await page.screenshot({ path: path.join(screenshots, "mcp-staged-highlights.png") });
  await click(page, `${stagedCode} button[title='Clear AI highlights']`);
  assert.equal(await page.$$eval(`${stagedCode} .diff-line.ai-highlight`, rows => rows.length), 0);
  assert.equal(await page.$$eval('.summary-diff-card[data-path="staged-extra.txt"] .diff-line.ai-highlight', rows => rows.length), extraHighlightCount, "Clearing one file leaves other evidence intact");
  assert.deepEqual({ index: git(repository.folder, "diff", "--cached"), work: git(repository.folder, "diff"), status: git(repository.folder, "status", "--porcelain") }, stagedState, "Highlighting and clearing never change the index or working files");
  await mcp(page, "reveal_change", { repository: repository.folder, commit: "staged", file: "code.txt", highlights: [{ kind: "lines", side: "new", startLine: 2, quote: "working cause" }] });
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "first\nchanged staged cause\nlast\n");
  git(repository.folder, "add", "code.txt");
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "first\nunstaged cause\nlast\n");
  await shortcut(page, "r");
  await page.waitForFunction(() => [...document.querySelectorAll(".line-text")].some(row => row.textContent === "changed staged cause"));
  assert.equal(await page.$$eval(".diff-line.ai-highlight", rows => rows.length), 0, "A changed index hides stale evidence");
  await click(page, ".details-tab:first-child");
  await page.waitForFunction(() => [...document.querySelectorAll('.summary-diff-card[data-target="staged"] .line-text')].some(row => row.textContent === "changed staged cause"));
  assert.equal(await page.$$eval(`${stagedCode} .diff-line.ai-highlight`, rows => rows.length), 0);
  assert.equal(await page.$$eval('.summary-diff-card[data-path="staged-extra.txt"] .diff-line.ai-highlight', rows => rows.length), extraHighlightCount);
  git(repository.folder, "restore", "--staged", "code.txt", "staged-extra.txt");
  fs.unlinkSync(path.join(repository.folder, "staged-extra.txt"));
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "first\nworking cause\nlast\n");
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: repository.cause, file: "code.txt" });
  assert.equal(reply.error, null);
  await doubleClickDiffWord(page, "new cause", "cause");
  await openDiffLineInSideEditor(page, "new cause");
  await doubleClickDiffWord(page, "new cause", "cause");
  assert.equal(await page.$eval(".editor-input", input => input.readOnly), true, "Historical files remain read-only");
  await page.waitForSelector('.editor-row:nth-child(2).added .word-change');
  assert.equal(await page.$eval('.editor-row:nth-child(2) .word-change', word => word.textContent), "new", "Historical opening highlights changes against its parent");
  await click(page, ".editor-tab-close");
  const beforeFileReveal = { head: git(repository.folder, "rev-parse", "HEAD"), status: git(repository.folder, "status", "--porcelain"), file: fs.readFileSync(path.join(repository.folder, "code.txt"), "utf8") };
  const comment = "This file is unchanged at the tip of topic.\nThe explanation stays beside the highlighted code.";
  reply = await mcp(page, "reveal_file", { repository: repository.folder, branch: "topic", file: "code.txt", startLine: 2, endLine: 3, quote: "new cause", comment });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  assert.equal(reply.result.revision, secondParent);
  assert.equal(reply.result.branch, "main", "Browsing an unchanged file never checks out its branch");
  assert.equal(await page.$eval(".editor-input", input => input.value), "first\nnew cause\nlast\n");
  assert.equal(await page.$$eval(".editor-row.ai-highlight", rows => rows.length), 2);
  assert.equal(await page.$eval(".editor-annotation p", note => note.textContent), comment);
  assert.equal((await mcp(page, "get_view")).result.editor.annotation.startLine, 2);
  await page.screenshot({ path: path.join(screenshots, "mcp-unchanged-file.png") });
  const ranges = [{ startLine: 1, quote: "first", comment: "The setup." }, { startLine: 3, quote: "last", comment: "The final step." }, { startLine: 3, comment: "Overlapping evidence." }];
  reply = await mcp(page, "reveal_file", { repository: repository.folder, revision: secondParent, file: "code.txt", ranges });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  assert.deepEqual(reply.result.editor.annotation.ranges, ranges);
  assert.deepEqual(await page.$$eval(".editor-row.ai-highlight .editor-line-number", rows => rows.map(row => row.textContent)), ["1", "3"], "Only exact ranges are highlighted, without the gap or duplicate overlaps");
  assert.deepEqual(await page.$$eval(".editor-annotation-range p", notes => notes.map(note => note.textContent)), ranges.map(range => range.comment));
  await click(page, ".editor-annotation-range:nth-child(3) button");
  await page.waitForFunction(() => document.querySelector(".editor-status")?.textContent.includes("Ln 3"));
  await page.screenshot({ path: path.join(screenshots, "mcp-multiple-file-ranges.png") });
  for (const bad of [[{ startLine: 1 }, { startLine: 3, quote: "wrong" }], [{ startLine: 1 }, { startLine: 4 }], []]) {
    reply = await mcp(page, "reveal_file", { repository: repository.folder, revision: "working", file: "code.txt", ranges: bad });
    assert.ok(reply.error);
    assert.deepEqual((await mcp(page, "get_view")).result.editor.annotation.ranges, ranges, "An invalid later range must preserve all previous highlights");
  }
  for (const args of [{ quote: "wrong code" }, { startLine: 4, endLine: 4 }, { file: "missing.txt" }, { branch: "missing-branch" }]) {
    reply = await mcp(page, "reveal_file", { repository: repository.folder, branch: "topic", file: "code.txt", startLine: 2, ...args });
    assert.ok(reply.error, "Invalid file evidence must fail");
    assert.equal((await mcp(page, "get_view")).result.editor.revision, secondParent, "Failed requests must preserve the previous editor");
  }
  await click(page, ".editor-annotation button[title='Clear AI highlights']");
  assert.equal((await mcp(page, "get_view")).result.editor.annotation, null);
  assert.equal(await page.$$eval(".editor-row.ai-highlight", rows => rows.length), 0);
  reply = await mcp(page, "reveal_file", { repository: repository.folder, revision: "working", file: "code.txt", startLine: 2, quote: "working cause" });
  assert.equal(reply.error, null);
  assert.equal(await page.$eval(".editor-input", input => input.value), "first\nworking cause\nlast\n");
  assert.equal(await page.$eval(".editor-input", input => input.readOnly), true);
  assert.deepEqual({ head: git(repository.folder, "rev-parse", "HEAD"), status: git(repository.folder, "status", "--porcelain"), file: fs.readFileSync(path.join(repository.folder, "code.txt"), "utf8") }, beforeFileReveal);
  await click(page, ".editor-tab-close");
  // The entire staged file is a snapshot, including lines omitted from its ordinary diff.
  git(repository.folder, "add", "code.txt");
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "newer working file\n");
  const stagedFileState = { index: git(repository.folder, "ls-files", "--stage"), work: git(repository.folder, "diff") };
  reply = await mcp(page, "reveal_file", { repository: repository.folder, revision: "staged", file: "code.txt", ranges: [{ startLine: 1, comment: "Unchanged context in the index." }, { startLine: 3, quote: "last", comment: "Another unchanged line." }] });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  assert.equal(reply.result.revision, "staged");
  assert.equal((await mcp(page, "get_view")).result.editor.revision, "staged");
  assert.equal(await page.$eval(".editor-input", input => input.value), "first\nworking cause\nlast\n");
  assert.deepEqual(await page.$$eval(".editor-row.ai-highlight .editor-line-number", rows => rows.map(row => row.textContent)), ["1", "3"]);
  await page.waitForSelector('.editor-row:nth-child(2).added .word-change');
  assert.equal(await page.$eval('.editor-row:nth-child(2) .word-change', word => word.textContent), "working", "Staged snapshots use index text for their change highlights");
  assert.match(await page.$eval(".editor-commit", label => label.textContent), /Staged index/);
  assert.deepEqual({ index: git(repository.folder, "ls-files", "--stage"), work: git(repository.folder, "diff") }, stagedFileState, "Revealing staged ranges does not change the index or files");
  await click(page, ".editor-tab-close");
  git(repository.folder, "restore", "--staged", "code.txt");
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "first\nworking cause\nlast\n");
  fs.writeFileSync(path.join(repository.folder, "untracked-evidence.txt"), "new first\nnew second\n");
  reply = await mcp(page, "reveal_file", { repository: repository.folder, revision: "untracked", file: "untracked-evidence.txt", ranges: [{ startLine: 2, quote: "new second" }] });
  assert.equal(reply.error, null);
  assert.equal(reply.result.revision, "untracked");
  assert.equal((await mcp(page, "get_view")).result.editor.revision, "untracked");
  await click(page, ".editor-tab-close");
  fs.unlinkSync(path.join(repository.folder, "untracked-evidence.txt"));
  reply = await mcp(page, "reveal_change", { repository: repository.folder, commit: "working", file: "code.txt", highlights: [{ kind: "lines", side: "new", startLine: 2, quote: "working cause" }] });
  assert.equal(reply.error, null);
  fs.writeFileSync(path.join(repository.folder, "code.txt"), "first\ndifferent content\nlast\n");
  await shortcut(page, "r");
  try {
    await page.waitForFunction(() => [...document.querySelectorAll(".line-text")].some(row => row.textContent === "different content"), { timeout: 5000 });
  } catch (error) {
    throw new Error(`${error.message}: view=${JSON.stringify((await mcp(page, "get_view")).result)} text=${await page.$eval(".details-pane", pane => pane.textContent)}`);
  }
  assert.equal(await page.$$eval(".diff-line.ai-highlight", rows => rows.length), 0, "Changed diffs clear stale emphasis");
  const originalOrder = (await mcp(page, "list_repositories")).result.repositories.map(tab => tab.tabId);
  const previousView = (await mcp(page, "get_view")).result;
  const reversed = [...originalOrder].reverse();
  reply = await mcp(page, "reorder_repositories", { repositories: reversed });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  assert.deepEqual(reply.result.repositories, reversed);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("gitferry.openTabs"))), reversed, "Tab order is persisted for restart");
  const reorderedView = (await mcp(page, "get_view")).result;
  assert.deepEqual([reorderedView.repository, reorderedView.commit, reorderedView.file], [previousView.repository, previousView.commit, previousView.file], "Moving tabs preserves their active selection");
  for (const order of [reversed.slice(1), [reversed[0], reversed[0], ...reversed.slice(2)], [path.join(sandbox, "not-open"), ...reversed.slice(1)]]) {
    reply = await mcp(page, "reorder_repositories", { repositories: order });
    assert.ok(reply.error, "Incomplete, duplicate, or unknown tab orders must fail");
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("gitferry.openTabs"))), reversed, "Invalid orders do not partially move tabs");
  }
  await page.evaluate(() => [...document.querySelectorAll(".file-view-switch button")].find(button => button.textContent.trim() === "Edit")?.click());
  await page.waitForSelector('.file-edit-textarea[aria-label="Edit code.txt"]');
  const originalText = await page.$eval(".file-edit-textarea", input => input.value);
  await page.locator(".file-edit-textarea").fill(originalText + "unsaved MCP draft\n");
  reply = await mcp(page, "reorder_repositories", { repositories: originalOrder });
  assert.equal(reply.error, null, "Reordering is allowed with unsaved edits");
  assert.equal(await page.$eval(".file-edit-textarea", input => input.value), originalText + "unsaved MCP draft\n");
  reply = await mcp(page, "close_repository", { repository: repository.folder });
  assert.match(reply.error, /editor changes|unsaved/i);
  await click(page, '.tab-main[title^="small ·"]');
  reply = await mcp(page, "close_repository", { repository: repository.folder });
  assert.match(reply.error, /unsaved/, "Inactive drafts must prevent closing their repository too");
  assert.equal(await page.$(".action-dialog"), null, "MCP must refuse, not open a discard dialog");
  assert.equal(fs.readFileSync(path.join(repository.folder, "code.txt"), "utf8"), "first\ndifferent content\nlast\n");
  await click(page, '.tab-main[title^="mcp ·"]');
  await clickWorktree(page, repository.folder);
  await click(page, '.summary-diff-card[data-path="code.txt"] .summary-open-tab');
  await page.evaluate(() => [...document.querySelectorAll(".file-view-switch button")].find(button => button.textContent.trim() === "Edit")?.click());
  await page.waitForSelector('.file-edit-textarea[aria-label="Edit code.txt"]');
  assert.equal(await page.$eval(".file-edit-textarea", input => input.value), originalText + "unsaved MCP draft\n", "Refusing an inactive close preserves its draft");
  await page.locator(".file-edit-textarea").fill(originalText);
  reply = await mcp(page, "close_repository", { repository: repository.worktree });
  assert.equal(reply.result.closed, true);
  assert.equal(reply.result.activeRepository, repository.folder, "Closing an inactive tab preserves the active repository");
  reply = await mcp(page, "close_repository", { repository: repository.folder });
  assert.equal(reply.error, null);
  assert.equal(reply.result.confirmed, true);
  assert.equal(reply.result.closed, true);
  assert.equal(reply.result.activeRepository, restore);
  reply = await mcp(page, "close_repository", { repository: alias });
  assert.equal(reply.result.closed, false, "Repeated close is idempotent");
  assert.equal(reply.result.confirmed, true);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("gitferry.openTabs"))), originalOrder.filter(tab => ![repository.folder, repository.worktree].includes(tab)), "Closed tabs are absent from the saved session");
  console.log("MCP navigation: branch identity, tab reuse, old/new lines, hunks, old history, code search, selection and stale highlights passed");
}

async function exerciseStatusMessages(page, repository) {
  const other = makeRepo("status-other");
  await openRepo(page, other);
  await click(page, '.tab-main[title^="small ·"]');
  let finishAction;
  actionGate = { kind: "pull", started: false, promise: new Promise(resolve => { finishAction = resolve; }) };
  await click(page, 'button[title="Pull"]');
  await waitUntil(() => actionGate.started, "pending pull");
  assert.equal(await page.$eval(".progress-bar > span", element => element.textContent), "Pulling…");
  assert.match(await page.$eval(".statusbar-right", element => element.textContent), /Pulling…/);
  await page.evaluate(path => window.__eventCallbacks["git-progress"]({ event: "git-progress", payload: { path, message: "Receiving objects: 50%" } }), repository);
  assert.equal(await page.$eval(".progress-bar > span", element => element.textContent), "Pulling… · Receiving objects: 50%");
  actionGate = null; finishAction();
  await waitForAction(page);
  assert.equal(await page.$eval(".notice-bar", element => element.textContent), "Pull complete");
  assert.match(await page.$eval(".notice-bar", element => element.title), /Already up to date/);
  // Hold the RPC response to inspect cancellation UI without starting a slow transfer.
  actionGate = { kind: "pull", started: false, cancel: true, error: "Operation cancelled", promise: new Promise(resolve => { finishAction = resolve; }) };
  await click(page, 'button[title="Pull"]');
  await waitUntil(() => actionGate.started, "cancellable pull");
  await click(page, ".progress-bar button");
  await page.waitForFunction(() => document.querySelector(".progress-bar > span")?.textContent === "Cancelling pull…");
  await page.evaluate(path => window.__eventCallbacks["git-progress"]({ event: "git-progress", payload: { path, message: "Receiving objects: 100%" } }), repository);
  assert.equal(await page.$eval(".progress-bar > span", element => element.textContent), "Cancelling pull…", "Late transfer progress must not overwrite cancellation");
  actionGate = null; finishAction();
  await waitForAction(page);
  assert.equal(await page.$eval(".notice-bar", element => element.textContent), "Pull cancelled");
  assert.equal(await page.$(".error-bar"), null);
  actionGate = { kind: "pull", started: false, promise: new Promise(resolve => { finishAction = resolve; }) };
  await click(page, 'button[title="Pull"]');
  await waitUntil(() => actionGate.started, "background pull");
  await click(page, '.tab-main[title^="status-other ·"]');
  await page.evaluate(() => document.querySelector(".commit-row")?.click());
  await page.waitForFunction(() => document.querySelector(".commit-message")?.textContent.includes("Initial commit"));
  assert.equal(await page.$eval(".progress-bar > span", element => element.textContent), "Pulling… (small)");
  actionGate = null; finishAction();
  await waitForAction(page);
  assert.match(await page.$eval(".commit-message", element => element.textContent), /Initial commit/, "Finishing a pull in another repository must not change this tab's selection");
  assert.equal(await page.$eval(".notice-bar", element => element.textContent), "small: Pull complete");
  await click(page, '.tab-main[title^="small ·"]');

  const raw = "fatal: bad object deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  const holdRefresh = () => {
    let release;
    snapshotGate = { paths: [], holdPaths: [repository], error: raw, promise: new Promise(resolve => { release = resolve; }) };
    return release;
  };
  const refresh = async () => {
    await click(page, 'button[title="More actions"]');
    await click(page, '.push-menu button[title="Refresh"]');
    await waitUntil(() => snapshotGate.paths.includes(repository), "pending repository refresh");
  };
  let release = holdRefresh();
  await refresh();
  await click(page, '.tab-main[title^="status-other ·"]');
  const gate = snapshotGate;
  snapshotGate = null; release();
  await gate.promise;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.$(".error-bar"), null, "A late error from another repository must not appear in this tab");

  await click(page, '.tab-main[title^="small ·"]');
  release = holdRefresh();
  await refresh();
  snapshotGate = null; release();
  await page.waitForSelector(".error-bar");
  assert.equal(await page.$eval(".status-chip-text", element => element.textContent), "Refreshing repository: This revision is unavailable");
  await click(page, ".status-chip-text");
  assert.equal(await page.$eval(".error-details pre", element => element.textContent), `Error: ${raw}`);
  assert.match(await page.$eval(".error-details p", element => element.textContent), /Refresh the repository/);
  await page.screenshot({ path: path.join(screenshots, "readable-revision-error.png") });
  await click(page, '.error-details button::-p-text(Refresh repository)');
  await page.waitForFunction(() => !document.querySelector(".error-bar"));
  actionGate = { kind: "pull", started: false, error: raw, promise: new Promise(resolve => { finishAction = resolve; }) };
  await click(page, 'button[title="Pull"]');
  await waitUntil(() => actionGate.started, "failing background pull");
  await click(page, '.tab-main[title^="status-other ·"]');
  await page.evaluate(() => document.querySelector(".commit-row")?.click());
  await page.waitForFunction(() => document.querySelector(".commit-message")?.textContent.includes("Initial commit"));
  actionGate = null; finishAction();
  await waitForAction(page);
  assert.equal(await page.$eval(".status-chip-text", element => element.textContent), "Pull (small): This revision is unavailable");
  await click(page, ".status-chip-text");
  let finishRecovery;
  snapshotGate = { paths: [], holdPaths: [repository], promise: new Promise(resolve => { finishRecovery = resolve; }) };
  await click(page, '.error-details button::-p-text(Refresh repository)');
  await waitUntil(() => snapshotGate.paths.includes(repository), "refreshing the failed repository rather than the active one");
  assert.deepEqual(snapshotGate.paths, [repository]);
  snapshotGate = null; finishRecovery();
  await page.waitForFunction(() => !document.querySelector(".error-bar"));
  assert.match(await page.$eval(".commit-message", element => element.textContent), /Initial commit/, "Recovering another repository must preserve this tab's selection");
  await click(page, '.tab-main[title^="small ·"]');
  await click(page, 'button[aria-label="Close status-other"]');
  console.log("Status messages: named progress, streaming context, completion details, stale errors and revision recovery passed");
}

async function exerciseSearchPaging(page) {
  await click(page, ".working-row");
  await click(page, "button[title='Search commits']");
  const search = async query => {
    await page.locator(".search-box input").fill(query);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".commits-pane .pane-heading")?.textContent.includes("SEARCH RESULTS"));
  };
  for (const next of ["Base", "Later"]) {
    let releaseSearch;
    searchGate = { query: "Later", started: false, finished: false, promise: new Promise(resolve => { releaseSearch = resolve; }) };
    await search("Later");
    await page.waitForSelector(".commits-pane .load-more");
    await click(page, ".commits-pane .load-more");
    await waitUntil(() => searchGate.started, "delayed search pagination");
    await search("Base");
    await page.waitForFunction(() => document.querySelector(".heading-count")?.textContent === "1");
    if (next === "Later") {
      await search("Later");
      await page.waitForFunction(() => document.querySelector(".heading-count")?.textContent === "100+");
    }
    const gate = searchGate;
    searchGate = null; releaseSearch();
    await waitUntil(() => gate.finished, "old search page response");
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    assert.equal(await page.$eval(".heading-count", count => count.textContent), next === "Base" ? "1" : "100+", "Old search pages must not overwrite a new query, including the same query restarted");
    await page.evaluate(() => { document.querySelector(".commit-scroll").scrollTop = 0; });
  }
  await click(page, ".search-box button[title='Clear search']");
  console.log("Search pagination: changed and restarted queries reject delayed pages");
}

async function clickChangedLine(page, text, shift = false) {
  const label = await page.evaluate(value => [...document.querySelectorAll(".diff-line")].find(row => row.dataset.copyPrefix === value[0] && row.querySelector(".line-text")?.textContent === value.slice(1))?.querySelector("button.line-number")?.getAttribute("aria-label"), text);
  assert.ok(label, `Selectable line ${text} must exist`);
  if (shift) await page.keyboard.down("Shift");
  await click(page, `button[aria-label='${label}'] .${label.startsWith("Select old") ? "old-line" : "new-line"}`);
  if (shift) await page.keyboard.up("Shift");
}

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    agent.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
}

const incomingFileLinks = [];
let fileLinkId = 0;
let fileLinkFixture;
function fileLinkUrl(file, line = 1, column = 1, repository) {
  const params = new URLSearchParams({ file, line: String(line), column: String(column) });
  if (repository) params.set("repository", repository);
  return `gitferry://open?${params}`;
}
async function deliverFileLink(page, url) {
  incomingFileLinks.push({ id: ++fileLinkId, url, error: null });
  await page.evaluate(() => window.__eventCallbacks["file-links-pending"]?.({ payload: null }));
}
function makeFileLinkFixture() {
  const root = makeRepo("file-links");
  const clean = "clean #+% 文件.txt";
  const content = Array.from({ length: 120 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
  fs.writeFileSync(path.join(root, clean), content);
  git(root, "add", "--", clean); git(root, "commit", "-m", "Clean file for links");
  fs.writeFileSync(path.join(root, "new.txt"), "😀x\nsecond\n");
  fs.writeFileSync(path.join(root, "long.txt"), "x".repeat(5000) + "\n");
  const nested = path.join(root, "nested"); fs.mkdirSync(nested);
  git(nested, "init", "-b", "nested"); fs.writeFileSync(path.join(nested, "nested.txt"), "nested untracked\n");
  const linked = path.join(sandbox, "file-links-topic");
  git(root, "worktree", "add", "-b", "topic", linked);
  return { root, clean, content, nested, linked };
}
async function exercisePaneExpansion(page, file, text) {
  const viewport = page.viewport();
  const actionCount = actionRequests.length, externalCount = externalEditorRequests.length;
  const width = await page.$eval(".editor-pane", pane => pane.style.width);
  const bottom = await page.$eval(".workspace", pane => pane.classList.contains("alt"));
  await page.setViewport({ width: 1100, height: 700, deviceScaleFactor: 1 });
  const draft = text + "\n" + Array.from({ length: 100 }, (_, i) => `// unsaved filler ${i}`).join("\n");
  await page.locator(".editor-input").fill(draft);
  await page.$eval(".editor-input", input => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); });
  await page.keyboard.press("f");
  assert.equal(await page.$eval(".editor-input", input => input.value), draft + "f", "F must type in the editor instead of expanding a pane");
  assert.equal(await page.$(".workspace.pane-expanded"), null);
  await page.locator(".editor-input").fill(draft);
  const word = "findNeedleAlpha", start = draft.lastIndexOf(word);
  const line = draft.slice(0, start).split("\n").length;
  await page.$eval(".editor-input", (input, { start, word }) => { input.focus(); input.setSelectionRange(start, start + word.length); window.__expandedEditor = input; }, { start, word });
  await page.$eval(`.editor-row:nth-child(${line})`, row => row.scrollIntoView({ block: "center" }));
  const checkDraft = async () => {
    assert.equal(await page.$eval(".editor-input", input => input === window.__expandedEditor), true, "Expansion must retain the editor instance");
    assert.equal(await page.$eval(".editor-input", input => input.value), draft);
    assert.equal(await page.$eval(".editor-input", input => input.value.slice(input.selectionStart, input.selectionEnd)), word);
    assert.ok(await page.$(".editor-tab-close.dirty"));
  };
  const fillsWorkspace = async selector => {
    assert.ok(await page.$eval(selector, pane => {
      const box = pane.getBoundingClientRect(), root = document.querySelector(".workspace").getBoundingClientRect();
      return Math.abs(box.x - root.x) <= 1 && Math.abs(box.y - root.y) <= 1 && Math.abs(box.width - root.width) <= 1 && Math.abs(box.height - root.height) <= 1;
    }), `${selector} must fill the app workspace`);
  };
  const paneShortcut = async (number, modifier = "Control") => {
    await page.keyboard.down(modifier); await page.keyboard.down("Shift");
    await page.keyboard.press(number);
    await page.keyboard.up("Shift"); await page.keyboard.up(modifier);
  };
  await paneShortcut("f", "Meta");
  await fillsWorkspace(".editor-pane"); await checkDraft();
  assert.equal(await page.$(".find-bar"), null, "Cmd+Shift+F must expand the editor instead of opening Find");
  await page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "F", code: "KeyF", metaKey: true, shiftKey: true, repeat: true, bubbles: true, cancelable: true })));
  assert.ok(await page.$(".workspace.expanded-editor"), "Holding the shortcut must not repeatedly toggle the pane");
  await paneShortcut("f", "Meta");
  assert.equal(await page.$(".workspace.pane-expanded"), null);
  await page.setViewport({ width: 1600, height: 700, deviceScaleFactor: 1 });
  await click(page, ".diff-line.added .line-text");
  await page.setViewport({ width: 1100, height: 700, deviceScaleFactor: 1 });
  await page.keyboard.press("f");
  await fillsWorkspace(".details-pane"); await checkDraft();
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", {key:"f",code:"KeyF",repeat:true,bubbles:true,cancelable:true}));
    window.dispatchEvent(new KeyboardEvent("keydown", {key:"f",code:"KeyF",isComposing:true,bubbles:true,cancelable:true}));
  });
  assert.ok(await page.$(".workspace.expanded-changes"), "Held F and IME composition must not repeatedly toggle Changes");
  await page.keyboard.press("f");
  assert.equal(await page.$(".workspace.pane-expanded"), null, "F must also restore Changes");
  await checkDraft();
  await paneShortcut("f");
  await fillsWorkspace(".details-pane"); await checkDraft();
  await doubleClickDiffWord(page, "findNeedleAlpha();", "findNeedleAlpha");
  assert.ok(await page.$(".workspace.expanded-changes"), "Double-clicking code to copy must keep Changes expanded");
  await checkDraft();
  await paneShortcut("f");
  assert.equal(await page.$(".workspace.pane-expanded"), null);
  await page.$eval(".editor-input", input => input.focus());
  await paneShortcut("f");
  await fillsWorkspace(".editor-pane"); await checkDraft();
  await paneShortcut("f");
  await click(page, ".settings-button");
  await paneShortcut("f", "Meta");
  assert.equal(await page.$(".workspace.pane-expanded"), null, "Pane shortcuts must not act through Settings");
  assert.equal(await page.$(".find-bar"), null);
  await page.keyboard.press("Escape");
  await page.$eval(`.editor-row:nth-child(${line})`, row => row.scrollIntoView({ block: "center" }));
  const wrappedHeight = await page.$eval(`.editor-row:nth-child(${line - 1})`, row => row.getBoundingClientRect().height);
  await click(page, '.editor-pane button[aria-label="Expand editor pane"]');
  await page.waitForSelector(".workspace.expanded-editor");
  await fillsWorkspace(".editor-pane"); await checkDraft();
  // Check after the preceding long line rewraps, when stale scroll offsets would jump.
  await page.waitForFunction((line, wrappedHeight) => {
    const row = document.querySelector(`.editor-row:nth-child(${line})`);
    const r = row.getBoundingClientRect(), view = row.closest(".editor-scroll").getBoundingClientRect();
    return row.previousElementSibling.getBoundingClientRect().height < wrappedHeight && r.top >= view.top && r.bottom <= view.bottom;
  }, {}, line, wrappedHeight);
  await paneShortcut("2");
  assert.equal(await page.$(".workspace.pane-expanded"), null);
  await checkDraft();
  await paneShortcut("2", "Meta");
  await fillsWorkspace(".editor-pane");
  await click(page, '.settings-button');
  await page.waitForSelector('.settings-modal');
  await page.keyboard.press("Escape");
  assert.equal(await page.$('.settings-modal'), null);
  assert.ok(await page.$('.workspace.expanded-editor'), "Settings closes before pane expansion");
  await page.keyboard.down("Control"); await page.keyboard.press("f"); await page.keyboard.up("Control");
  await page.waitForSelector(".find-bar");
  // Find selects its query in an animation frame before typing can move the caret.
  await page.waitForFunction(() => {
    const input = document.querySelector(".find-bar input");
    return input && document.activeElement === input && input.selectionStart === 0 && input.selectionEnd === input.value.length;
  });
  const findQuery = await page.$eval(".find-bar input", input => input.value);
  await page.$eval(".find-bar input", input => {input.focus(); input.setSelectionRange(input.value.length,input.value.length)});
  await page.keyboard.press("f");
  assert.equal(await page.$eval(".find-bar input", input => input.value), findQuery + "f", "F must type into Find");
  assert.ok(await page.$(".workspace.expanded-editor"));
  await page.locator(".find-bar input").fill(findQuery);
  await paneShortcut("f", "Meta");
  assert.equal(await page.$(".workspace.pane-expanded"), null, "Cmd+Shift+F must restore the pane while Find is open");
  assert.ok(await page.$(".find-bar"), "Pane expansion must retain the existing Find bar");
  await paneShortcut("f", "Meta");
  await fillsWorkspace(".editor-pane");
  await page.keyboard.press("Escape");
  assert.equal(await page.$(".find-bar"), null);
  assert.ok(await page.$(".workspace.expanded-editor"), "Find closes before pane expansion");
  await page.keyboard.press("Escape");
  assert.equal(await page.$(".workspace.pane-expanded"), null);
  await checkDraft();
  await paneShortcut("1");
  await fillsWorkspace(".details-pane");
  assert.equal(await page.$eval(".editor-pane", pane => pane.getClientRects().length), 0);
  await checkDraft();
  await click(page, ".layout-toggle");
  await fillsWorkspace(".details-pane");
  await click(page, ".layout-toggle");
  assert.equal(await page.$eval(".workspace", pane => pane.classList.contains("alt")), bottom);
  await page.screenshot({ path: path.join(screenshots, "expanded-changes.png") });
  await click(page, 'button[aria-label="Restore Changes pane"]');
  assert.equal(await page.$(".workspace.pane-expanded"), null);
  assert.equal(await page.$eval(".editor-pane", pane => pane.style.width), width);
  await checkDraft();
  assert.equal(fs.readFileSync(file, "utf8"), text, "Pane expansion must not save the editor");
  assert.equal(actionRequests.length, actionCount, "Pane shortcuts must not run Git actions");
  assert.equal(externalEditorRequests.length, externalCount);
  await page.locator(".editor-input").fill(text);
  await paneShortcut("1");
  await deliverFileLink(page, fileLinkUrl(file));
  await page.waitForSelector(".workspace.expanded-editor");
  assert.equal(await page.$eval(".editor-input", input => input.value), text, "Native links must reveal the editor even when Changes is expanded");
  await page.keyboard.press("Escape");
  await page.setViewport(viewport);
  await page.$eval(".editor-input", (input, word) => { const start = input.value.indexOf(word); input.focus(); input.setSelectionRange(start, start + word.length); }, word);
  console.log("Pane expansion: laptop widths, both layouts, icons, Ctrl/Cmd shortcuts, Escape priority, current code, selections and unsaved buffers passed");
}

async function exerciseFindInView(page) {
  const root = makeRepo("find-in-view"), file = path.join(root, "search.ts");
  fs.writeFileSync(file, "export function previousName() {}\n");
  git(root, "add", "search.ts"); git(root, "commit", "-m", "Search fixture");
  const text = ['export function findNeedleAlpha() { return "[a+b]"; }', ...Array.from({ length: 110 }, (_, index) => `// filler ${index}`), "z".repeat(4000) + "wrappedFindNeedle", "findNeedleAlpha();", ""].join("\n");
  fs.writeFileSync(file, text);
  const originalHead = git(root, "rev-parse", "HEAD"), originalIndex = fs.readFileSync(path.join(root, ".git/index"));
  await openRepo(page, root);
  await page.waitForSelector('.summary-diff-card[data-path="search.ts"] .diff-content');
  await click(page, 'input[aria-label="Wrap diff lines"]');
  const horizontal = '.summary-diff-card[data-path="search.ts"] .diff-horizontal-scroll';
  await page.waitForSelector(horizontal, { visible: true });
  await page.$eval(horizontal, bar => { bar.scrollLeft = bar.scrollWidth; });
  await page.waitForFunction(() => document.querySelector('.summary-diff-card[data-path="search.ts"] .diff-content')?.scrollLeft > 1000);
  await page.$eval('.summary-diff-card[data-path="search.ts"] .diff-line:last-child', line => line.scrollIntoView({ block: "center" }));
  await page.$eval('.details-scroll', pane => { pane.scrollTop = pane.scrollHeight / 2; });
  assert.ok(await page.$eval(horizontal, bar => {
    const box = bar.getBoundingClientRect(), pane = bar.closest(".details-scroll").getBoundingClientRect();
    return box.height > 0 && box.top >= pane.top && box.bottom <= pane.bottom + 1;
  }), "The horizontal scrollbar must remain reachable halfway through a long file");
  await page.screenshot({ path: path.join(screenshots, "diff-horizontal-scroll.png") });
  await click(page, 'input[aria-label="Wrap diff lines"]');
  await page.waitForFunction(() => document.querySelector('.summary-diff-card[data-path="search.ts"] .diff-content')?.scrollLeft === 0);
  assert.ok(await page.$eval('.summary-diff-card[data-path="search.ts"] .diff-content', pane => pane.scrollWidth <= pane.clientWidth + 1), "Wrapped long tokens must fit the pane");
  const beforeCopyEditor = await page.evaluate(() => {
    window.__copyOnlyEditor = document.querySelector(".editor-input");
    return window.__copyOnlyEditor?.value ?? null;
  });
  await page.keyboard.down("Control"); await page.keyboard.down("Shift"); await page.keyboard.press("1"); await page.keyboard.up("Shift"); await page.keyboard.up("Control");
  await page.waitForSelector(".workspace.expanded-changes");
  await doubleClickDiffWord(page, "findNeedleAlpha();", "findNeedleAlpha");
  assert.ok(await page.$(".workspace.expanded-changes"));
  assert.equal(await page.evaluate(() => document.querySelector(".editor-input") === window.__copyOnlyEditor), true, "Copying in expanded Summary must not create an editor");
  assert.equal(await page.evaluate(() => document.querySelector(".editor-input")?.value ?? null), beforeCopyEditor);
  await click(page, '.summary-open-tab[aria-label="Open search.ts in a tab"]');
  await page.waitForSelector('.diff-heading');
  await doubleClickDiffWord(page, "export function previousName() {}", "previousName");
  assert.ok(await page.$(".workspace.expanded-changes"), "Copying removed code in a file tab must keep Changes expanded");
  assert.equal(await page.evaluate(() => document.querySelector(".editor-input") === window.__copyOnlyEditor), true);
  await openWithMenu(page, ".details-pane .diff-line.deleted .line-text");
  await page.waitForSelector(".workspace.expanded-editor");
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 1");
  assert.equal(await page.$eval(".editor-input", input => input.value), text, "Opening a removed line reveals its replacement in the file");
  await page.keyboard.press("Escape");
  await click(page, '.details-tab-close[aria-label="Close search.ts"]');
  await click(page, ".editor-tab-close");
  await page.waitForSelector(".editor-pane", { hidden: true });
  await deliverFileLink(page, fileLinkUrl(file));
  await page.waitForFunction(value => document.querySelector(".editor-input")?.value === value, {}, text);
  // Hit the transparent textarea with real mouse events, using the syntax layer's glyph position.
  const point = await page.evaluate(() => {
    const code = document.querySelector(".editor-code"), walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent.indexOf("findNeedleAlpha");
      if (index < 0) continue;
      const range = document.createRange(); range.setStart(node, index + 3); range.setEnd(node, index + 4);
      const rect = range.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    throw new Error("Missing function name");
  });
  await page.mouse.click(point.x, point.y, { count: 2 });
  await new Promise(resolve => setTimeout(resolve, 250));
  const selected = () => page.$eval(".editor-input", input => input.value.slice(input.selectionStart, input.selectionEnd));
  assert.equal(await selected(), "findNeedleAlpha", "Double-clicked editor words must stay selected");
  const readsBefore = await page.evaluate(() => {
    window.__selectedInput = document.querySelector(".editor-input");
    window.__selectionResets = 0;
    window.__selectedInput.setSelectionRange = function (...args) {
      window.__selectionResets++;
      return HTMLTextAreaElement.prototype.setSelectionRange.apply(this, args);
    };
    return window.__fileReadResponses;
  });
  // Watchers can report an mtime change while the file contents stay identical.
  const touched = new Date(Date.now() + 1000);
  fs.utimesSync(file, touched, touched);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForFunction(before => window.__fileReadResponses > before, {}, readsBefore);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await selected(), "findNeedleAlpha", "A background reread must preserve the selected editor word");
  assert.equal(await page.evaluate(() => window.__selectedInput === document.querySelector(".editor-input") && window.__selectionResets === 0), true, "Unchanged rereads must leave the native selection untouched");
  await page.evaluate(() => {
    delete window.__selectedInput.setSelectionRange;
    document.addEventListener("copy", event => {
      const input = event.target;
      window.__copiedEditorWord = input.value.slice(input.selectionStart, input.selectionEnd);
      event.clipboardData.setData("text/plain", window.__copiedEditorWord);
      event.preventDefault();
    }, { once: true });
  });
  await page.keyboard.down("Control"); await page.keyboard.press("c"); await page.keyboard.up("Control");
  assert.equal(await page.evaluate(() => window.__copiedEditorWord), "findNeedleAlpha", "The editor selection must still be available to the native copy shortcut");
  assert.notEqual(await page.$eval(".editor-input", input => getComputedStyle(input, "::selection").backgroundColor), "rgba(0, 0, 0, 0)");
  // Exercise the old-WebKit fallback even when CI's Chromium supports color-mix().
  const unsupportedColors = await page.addStyleTag({ content: fs.readFileSync(path.join(project, "app/src/fileEditor.css"), "utf8").replace(/color-mix\(/g, "unsupported-color-mix(") });
  assert.notEqual(await page.$eval(".editor-input", input => getComputedStyle(input, "::selection").backgroundColor), "rgba(0, 0, 0, 0)", "Selection must stay visible when color-mix is unsupported");
  await unsupportedColors.evaluate(style => style.remove());
  await exercisePaneExpansion(page, file, text);
  await page.keyboard.down("Control"); await page.keyboard.press("f"); await page.keyboard.up("Control");
  await page.waitForSelector('.find-bar input');
  assert.equal(await page.$eval('.find-bar input', input => input.value), "findNeedleAlpha", "Find starts with the selected word");
  assert.equal(await page.$eval('.find-bar input', input => input.getAttribute("aria-label")), "Find in file");
  assert.equal(await page.$eval('.find-count', item => item.textContent), "1 of 2", "Find counts the two file matches once and skips the same text in Changes");
  const before = await page.$eval('.find-count', item => item.textContent);
  await page.keyboard.press("Enter");
  assert.notEqual(await page.$eval('.find-count', item => item.textContent), before);
  await page.keyboard.down("Shift"); await page.keyboard.press("Enter"); await page.keyboard.up("Shift");
  assert.equal(await page.$eval('.find-count', item => item.textContent), before);
  const findBuffer = await page.$eval(".editor-input", input => input.value);
  const totalMatches = Number(before.split(" of ")[1]);
  const initialMatch = Number(before.split(" of ")[0]);
  for (const direction of [1, -1]) {
    for (let step = 1; step <= totalMatches * 2; step++) {
      if (direction === -1) await page.keyboard.down("Shift");
      await page.keyboard.press("Enter");
      if (direction === -1) await page.keyboard.up("Shift");
      const expected = ((initialMatch - 1 + direction * step) % totalMatches + totalMatches) % totalMatches + 1;
      assert.equal(await page.$eval(".find-count", item => item.textContent), `${expected} of ${totalMatches}`);
      assert.equal(await page.$eval(".find-bar input", input => document.activeElement === input), true, "Find must keep focus when selecting an editor match");
      assert.equal(await page.$eval(".editor-input", input => input.value), findBuffer, "Repeated Enter must not edit the searched file");
    }
  }
  await page.locator('.find-bar input').fill("function findNeedleAlpha");
  assert.notEqual(await page.$eval('.find-count', item => item.textContent), "No matches", "Find spans syntax token boundaries");
  await page.locator('.find-bar input').fill("wrappedFindNeedle");
  await page.waitForSelector('.find-highlight');
  assert.equal(await selected(), "wrappedFindNeedle");
  assert.ok(await page.evaluate(() => {
    const viewport = document.querySelector('.editor-scroll').getBoundingClientRect();
    const hit = document.querySelector('.find-highlight').getBoundingClientRect();
    return hit.top >= viewport.top && hit.bottom <= viewport.bottom;
  }), "A match far along a wrapped line must scroll into view");
  await page.locator('.find-bar input').fill("[a+b]");
  assert.notEqual(await page.$eval('.find-count', item => item.textContent), "No matches");
  await page.locator('.find-bar input').fill("noSuchFunctionAnywhere987");
  assert.equal(await page.$eval('.find-count', item => item.textContent), "No matches");
  await page.keyboard.press("Escape");
  assert.ok(await page.$('.editor-input'), "Escape closes Find before the editor");
  assert.equal(await page.$('.find-bar'), null);
  await page.focus(".editor-open-external");
  await shortcut(page, "f");
  await page.locator(".find-bar input").fill("noSuchFunctionAnywhere987");
  await page.waitForSelector(".find-scope", { visible: true });
  assert.equal(await page.$eval(".find-scope", label => label.textContent), "File");
  assert.equal(await page.$eval(".find-count", item => item.textContent), "No matches");
  await page.keyboard.press("Escape");
  assert.ok(await page.$eval(".editor-open-external", button => button === document.activeElement), "Closing Find with no match restores the editor toolbar focus");
  await page.locator('.editor-input').fill(text + "unsavedFindMarker();\n");
  await page.keyboard.down("Meta"); await page.keyboard.press("f"); await page.keyboard.up("Meta");
  await page.waitForSelector('.find-bar input');
  await page.locator('.find-bar input').fill("unsavedFindMarker");
  assert.equal(await page.$eval('.find-count', item => item.textContent), "1 of 1", "Find includes the current unsaved buffer without duplicate syntax-layer matches");
  assert.equal(await selected(), "unsavedFindMarker");
  assert.equal(fs.readFileSync(file, "utf8"), text, "Find must not save edits");
  assert.ok(await page.$('.editor-tab-close.dirty'));
  await click(page, "button.details-tab");
  await shortcut(page, "f");
  assert.equal(await page.$eval(".find-bar input", input => input.getAttribute("aria-label")), "Find in Changes");
  await page.locator(".find-bar input").fill("unsavedFindMarker");
  assert.equal(await page.$eval(".find-count", item => item.textContent), "No matches", "Changes Find cannot see unsaved text in the file pane");
  await page.locator(".find-bar input").fill("function findNeedleAlpha");
  assert.equal(await page.$eval(".find-scope", label => label.textContent), "Changes");
  assert.equal(await page.$eval(".find-count", item => item.textContent), "1 of 1", "Changes Find only counts the diff match");
  await click(page, ".editor-breadcrumbs");
  await shortcut(page, "f");
  assert.equal(await page.$eval(".find-bar input", input => input.getAttribute("aria-label")), "Find in file");
  await page.locator(".find-bar input").fill("previousName");
  assert.equal(await page.$eval(".find-count", item => item.textContent), "No matches", "File Find skips removed code and the adjacent diff");
  await page.keyboard.press("Escape");
  await click(page, 'button[aria-label="Close editor"]'); await submitActionDialog(page);
  await openSummaryFile(page, "search.ts", "UNSTAGED");
  await page.waitForSelector('.diff-content');
  await page.keyboard.down("Meta"); await page.keyboard.press("f"); await page.keyboard.up("Meta");
  await page.locator('.find-bar input').fill("function findNeedleAlpha");
  assert.equal(await page.$eval('.find-count', item => item.textContent), "1 of 1", "Find searches normal diff text across syntax spans");
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => window.getSelection()?.toString()), "function findNeedleAlpha", "Closing Find leaves ordinary text selected for copying");
  await selectFileView(page, "Edit");
  await page.waitForSelector('.file-edit-textarea');
  await page.focus('.file-edit-textarea');
  await page.keyboard.down("Meta"); await page.keyboard.press("f"); await page.keyboard.up("Meta");
  await page.locator('.find-bar input').fill("wrappedFindNeedle");
  await page.waitForSelector('.find-highlight');
  assert.ok(await page.$eval('.file-edit-textarea', input => input.scrollTop > 0), "Plain editor matches must also scroll into view");
  assert.ok(await page.$eval('.file-edit-textarea', input => input.scrollLeft > 0), "Unwrapped editor matches must scroll horizontally into view");
  await page.keyboard.press("Escape");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.equal(git(root, "rev-parse", "HEAD"), originalHead);
  assert.deepEqual(fs.readFileSync(path.join(root, ".git/index")), originalIndex);
  await page.evaluate(() => { const input = document.createElement("input"); input.type = "password"; input.id = "password-find-probe"; input.value = "privatePasswordFindProbe"; document.body.append(input); input.focus(); input.select(); });
  await page.keyboard.down("Meta"); await page.keyboard.press("f"); await page.keyboard.up("Meta");
  assert.notEqual(await page.$eval('.find-bar input', input => input.value), "privatePasswordFindProbe", "Password selections must never seed Find");
  await page.locator('.find-bar input').fill("privatePasswordFindProbe");
  assert.equal(await page.$eval('.find-count', item => item.textContent), "No matches", "Password values must never be indexed");
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.querySelector('#password-find-probe').remove());
  await page.screenshot({ path: path.join(screenshots, "find-in-view.png") });
  console.log("Find in view: Ctrl/Cmd+F, native word selection, syntax spans, wrapping, next/previous, unsaved buffers, plain editors, and no Git/file writes passed");
}

async function exerciseFileLinks(page) {
  const { root, clean, content, nested, linked } = fileLinkFixture;
  const head = git(root, "rev-parse", "HEAD"), index = fs.readFileSync(path.join(root, ".git", "index"));
  const waitEditor = async (repo, file, text) => {
    await page.waitForFunction(({ repo, file, text }) => {
      const target = JSON.parse(localStorage.getItem("gitferry.sideEditor") ?? "null");
      return target?.repo.replaceAll("\\", "/").toLowerCase() === repo.replaceAll("\\", "/").toLowerCase()
        && target.path === file && document.querySelector(".editor-input")?.value === text;
    }, {}, { repo, file, text });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  await waitEditor(root, clean, content);
  assert.notEqual(await page.evaluate(() => localStorage.getItem("gitferry.mcpEnabled")), "true");
  assert.equal(await page.$eval(".editor-input", input => input.readOnly), false);
  assert.equal(await page.$eval(".editor-input", input => input.selectionStart), content.indexOf("line 77\n"));
  const visible = await page.$eval(".editor-row.navigation-highlight", row => {
    const rect = row.getBoundingClientRect(), view = document.querySelector(".editor-scroll").getBoundingClientRect();
    return rect.top >= view.top && rect.bottom <= view.bottom;
  });
  assert.equal(visible, true, "Cold-start link must reveal its requested line");
  assert.equal(await page.$(".editor-annotation"), null, "Ordinary opening does not create AI annotations");
  await click(page, ".editor-open-external");
  await waitUntil(() => externalEditorRequests.length === 1, "open unchanged file in external editor");
  assert.deepEqual(externalEditorRequests[0], { repo: root, file: clean, line: 77, editor: "antigravity", executable: "" });
  await deliverFileLink(page, fileLinkUrl(path.join(root, "long.txt"), 1, 4500));
  await waitEditor(root, "long.txt", "x".repeat(5000) + "\n");
  const wrappedCaretVisible = await page.evaluate(() => {
    const range = document.createRange();
    range.setStart(document.querySelector(".editor-code").firstChild, 4499); range.collapse(true);
    const caret = range.getBoundingClientRect(), view = document.querySelector(".editor-scroll").getBoundingClientRect();
    return caret.top >= view.top && caret.bottom <= view.bottom;
  });
  assert.equal(wrappedCaretVisible, true, "Columns far along wrapped lines must be visible");
  await deliverFileLink(page, fileLinkUrl(path.join(root, "base.txt"), 2, 2));
  await waitEditor(root, "base.txt", "one\ntwo changed\nthree\n");
  assert.equal(await page.$eval(".editor-input", input => input.selectionStart), 5);
  await deliverFileLink(page, fileLinkUrl(path.join(root, "new.txt"), 1, 2));
  await waitEditor(root, "new.txt", "😀x\nsecond\n");
  assert.equal(await page.$eval(".editor-input", input => input.selectionStart), 2);
  await page.waitForFunction(() => !document.querySelector(".editor-row.navigation-highlight"));
  await deliverFileLink(page, fileLinkUrl(path.join(root, "new.txt"), 1, 2));
  await page.waitForSelector(".editor-row.navigation-highlight");
  await page.locator(".editor-input").fill("unsaved\nsecond line\n");
  await page.waitForSelector(".editor-tab-close.dirty");
  await deliverFileLink(page, fileLinkUrl(path.join(root, "new.txt"), 2, 3));
  await page.waitForFunction(() => document.querySelector(".editor-input")?.selectionStart === 10);
  assert.equal(await page.$eval(".editor-input", input => input.value), "unsaved\nsecond line\n", "Same-file links retain unsaved text");
  const linkedReads = fileReadRequests;
  await openWithModifier(page, '.summary-diff-card[data-path="new.txt"] .diff-line .line-text');
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 1");
  assert.equal(await page.$eval(".editor-input", input => input.value), "unsaved\nsecond line\n", "Opening after a file link must preserve the draft");
  await openWithMenu(page, '.summary-diff-card[data-path="new.txt"] .diff-line[data-new-line="2"] .line-text');
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 2");
  assert.equal(await page.$eval(".editor-input", input => input.value), "unsaved\nsecond line\n", "The context menu must also retain the draft");
  assert.equal(fileReadRequests, linkedReads);
  assert.equal(fs.readFileSync(path.join(root, "new.txt"), "utf8"), "😀x\nsecond\n");
  await openRepo(page, nested);
  await page.waitForSelector(".editor-pane", { hidden: true });
  await deliverFileLink(page, fileLinkUrl(path.join(root, clean)));
  await page.waitForSelector(".file-link-waiting");
  assert.match(await page.$eval(".file-link-waiting strong", label => label.textContent), /file-links \/ new\.txt/);
  assert.equal(await page.$eval(".file-link-waiting strong", label => label.title), root);
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.activeTab")), nested);
  await click(page, ".file-link-waiting button");
  await page.waitForSelector(".editor-pane", { visible: true });
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.activeTab")), root, "Returning to the draft activates its owning tab");
  assert.equal(await page.$eval(".editor-input", input => input.value), "unsaved\nsecond line\n");
  assert.equal(fs.readFileSync(path.join(root, "new.txt"), "utf8"), "😀x\nsecond\n", "Returning to a draft must not save it");
  await page.locator(".editor-save").click();
  await waitEditor(root, clean, content);
  await page.waitForFunction(() => !document.querySelector(".file-link-waiting"));
  assert.equal(fs.readFileSync(path.join(root, "new.txt"), "utf8"), "unsaved\nsecond line\n", "Only the explicit Save writes content");
  await deliverFileLink(page, fileLinkUrl(path.join(root, "missing.txt")));
  await page.waitForFunction(() => document.querySelector(".status-chip-text")?.textContent.includes("Cannot open file"));
  await deliverFileLink(page, fileLinkUrl(path.join(root, clean), 999));
  await page.waitForFunction(() => document.querySelector(".status-chip-text")?.textContent.includes("Line 999"));
  await deliverFileLink(page, fileLinkUrl(path.join(root, clean), 1, 999));
  await page.waitForFunction(() => document.querySelector(".status-chip-text")?.textContent.includes("Column 999"));
  await deliverFileLink(page, fileLinkUrl(path.join(nested, "nested.txt")));
  await waitEditor(nested, "nested.txt", "nested untracked\n");
  await deliverFileLink(page, fileLinkUrl(path.join(linked, clean), 2, 1));
  await waitEditor(linked, clean, content);
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), linked);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.deepEqual(fs.readFileSync(path.join(root, ".git", "index")), index);
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.equal(git(linked, "branch", "--show-current"), "topic");
  await page.screenshot({ path: path.join(screenshots, "native-file-links.png") });
  console.log("File links: cold backlog, warm/repeated clicks, clean/modified/untracked files, Unicode columns, unsaved buffers, errors, nested repositories and linked worktrees passed with MCP disabled");
}

async function bridge(command, args) {
  if (command.startsWith("plugin:window|")) windowRequests.push(command);
  if (command === "open_in_editor") {
    externalEditorRequests.push({ ...args });
    if (editorOpenError) throw new Error(editorOpenError);
    return null;
  }
  if (command === "take_file_links") return { links: incomingFileLinks.splice(0), dropped: 0 };
  if (command === "resolve_file_link") {
    const params = new URL(args.url).searchParams;
    const response = await rpc("working_file", { file: params.get("file"), repository: params.get("repository") });
    if (response.kind === "error") throw new Error(response.value);
    return { ...response.value, line: Number(params.get("line") ?? 1), column: Number(params.get("column") ?? 1) };
  }
  if (command.startsWith("plugin:event|")) return 1;
  if (command === "ssh_current_prompt") return null;
  if (command === "ssh_saved_credentials") return process.env.GITFERRY_DIALOGS_ONLY ? Array.from({ length: 40 }, (_, i) => `password:fixture-${i}.example`) : [];
  if (process.env.GITFERRY_DIALOGS_ONLY && command === "mcp_start") return { url: "http://127.0.0.1:39847/mcp", token: "non-secret-layout-fixture" };
  if (process.env.GITFERRY_DIALOGS_ONLY && command === "ssh_prompt_answer") { assert.equal(args.answer, null, "Layout tests must only cancel SSH prompts"); return null; }
  if (command === "repo_action") actionRequests.push({ path: args.path, kind: args.operation.kind });
  if (command === "repo_action" && actionGate?.kind === args.operation.kind) {
    const gate = actionGate;
    gate.started = true;
    await gate.promise;
    if (gate.error) throw new Error(gate.error);
  }
  if (command === "repo_cancel" && actionGate?.cancel) return "Cancellation requested";
  if (command === "plugin:window|is_maximized") return true;
  if (command === "repo_read_file") fileReadRequests++;
  if (command === "repo_diff") {
    // Match Tauri's required argument instead of silently supplying a default.
    assert.equal(typeof args.ignoreWhitespace, "boolean", "repo_diff requires ignoreWhitespace");
    diffRequests++;
  }
  const heldSearch = command === "repo_search" && args.offset > 0 && searchGate && args.query === searchGate.query ? searchGate : null;
  const heldDiff = command === "repo_diff" && diffGate && args.path === diffGate.path && args.file === diffGate.file && (diffGate.target ? args.target === diffGate.target : /^staged(?::|$)/.test(args.target)) ? diffGate : null;
  if (heldSearch) { heldSearch.started = true; await heldSearch.promise; }
  if (command === "repo_save_file" && saveGate) {
    const gate = saveGate;
    gate.started = true;
    await gate.promise;
  }
  if (command === "repo_snapshot" && snapshotGate && (!snapshotGate.holdPaths || snapshotGate.holdPaths.includes(args.path))) {
    const gate = snapshotGate;
    gate.paths.push(args.path);
    await gate.promise;
    if (gate.error) throw new Error(gate.error);
  }
  if (command === "repo_watch") return new Promise((resolve, reject) => {
    let watcher, timer;
    try {
      watcher = fs.watch(args.path, { recursive: true }, () => { clearTimeout(timer); watcher.close(); resolve(true); });
      timer = setTimeout(() => { watcher.close(); resolve(false); }, 5000);
    } catch (error) { reject(error); }
  });
  const commands = {
    repo_snapshot: ["snapshot", { path: args.path, offset: args.offset, limit: 100 }],
    suggest_worktree_path: ["suggest_worktree_path", { path: args.path, branch: args.branch }],
    repo_state: ["state", { path: args.path }],
    repo_rebase_plan: ["rebase_plan", { path: args.path, onto: args.onto }],
    repo_search: [args.codeSearch ? "find_changes" : "search", { path: args.path, query: args.query, offset: args.offset, limit: 100 }],
    repo_commit: ["commit_details", { path: args.path, hash: args.hash }],
    repo_branch_history: ["branch_history", { path: args.path, base: args.base, head: args.head, offset: args.offset, limit: 100 }],
    repo_compare: ["compare", { path: args.path, base: args.base, head: args.head }],
    repo_file_history: ["file_history", { path: args.path, file: args.file, revision: args.revision, offset: args.offset, limit: 100 }],
    repo_blame: ["blame", { path: args.path, file: args.file, revision: args.revision, start_line: args.startLine, limit: 300 }],
    repo_tracked_files: ["tracked_files", { path: args.path, query: args.query, limit: 100 }],
    repo_diff: ["diff", { path: args.path, target: args.target, file: args.file, ignore_whitespace: args.ignoreWhitespace, full_context: args.fullContext ?? false }],
    repo_read_file: ["read_file", { path: args.path, file: args.file }],
    repo_read_notes: ["read_notes", { path: args.path }],
    repo_save_notes: ["save_notes", { path: args.path, content: args.content, expected_content: args.expectedContent }],
    repo_save_file: ["save_file", { path: args.path, file: args.file, content: args.content, expected_content: args.expectedContent, stage: args.stage }],
    repo_action: ["action", { path: args.path, action: args.operation, cancel_token: args.cancelToken }],
    repo_cancel: ["cancel", { token: args.token }],
  };
  const entry = commands[command];
  if (!entry) throw new Error(`Unknown command ${command}`);
  const response = await rpc(...entry);
  if (heldDiff) { heldDiff.started = true; await heldDiff.promise; }
  if (heldSearch) heldSearch.finished = true;
  if (response.kind === "error") {
    if (command === "repo_diff" && /bad object/.test(response.value)) invalidRevisionDiffs.push({ path: args.path, target: args.target });
    throw new Error(response.value);
  }
  if (command === "repo_snapshot") return response.value;
  return response.value;
}

async function waitForServer(url) {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(url)).ok) return; } catch { /* starting */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error("Vite did not start");
}

async function waitUntil(check, label) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForAction(page) {
  await page.waitForFunction(() => !document.querySelector("button[title='Pull']")?.disabled);
}

async function submitActionDialog(page, { text, remote } = {}) {
  await page.waitForSelector(".action-dialog");
  if (text !== undefined) await page.locator(".action-dialog input").fill(text);
  if (remote !== undefined) await page.select(".action-dialog select", remote);
  await click(page, ".action-dialog-submit");
  await page.waitForFunction(() => !document.querySelector(".action-dialog"));
}

async function shortcut(page, key) {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.down(modifier);
  await page.keyboard.press(key);
  await page.keyboard.up(modifier);
}

async function openRepo(page, folder) {
  await page.locator("button[title='Open repository']").click();
  await page.locator(".open-modal .modal-body input").fill(folder);
  await page.locator(".open-modal .modal-body button[type='submit']").click();
  await page.waitForFunction(value => document.querySelector(".statusbar")?.textContent.includes(value), {}, folder);
}

async function exerciseMovedCode(page) {
  const folder = path.join(sandbox, "moved-code");
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "main");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  const helper = `/** Build the account report. */
function buildReport(rows: Account[]) {
    const active = rows.filter(row => row.enabled);
    const ordered = active.sort((first, second) => first.rank - second.rank);
    const names = ordered.map(row => row.displayName.trim());
    logger.info('Report ready', { count: names.length });
    return { names, total: names.length, first: ordered[0] };
}
`;
  fs.writeFileSync(path.join(folder, "report.ts"), helper + "\nexport const version = 1;\n");
  fs.writeFileSync(path.join(folder, "shared.ts"), "export const shared = true;\n");
  git(folder, "add", "."); git(folder, "commit", "-m", "Report before extraction");
  fs.writeFileSync(path.join(folder, "report.ts"), "export const version = 1;\n");
  const moved = helper.replace("function buildReport", "export function buildSharedReport").replace("row.enabled", "row.enabled && !row.archived");
  const destination = "export const shared = true;\n" + "\n".repeat(120) + moved;
  fs.writeFileSync(path.join(folder, "shared.ts"), destination);
  git(folder, "add", ".");
  const tree = git(folder, "write-tree");
  fs.writeFileSync(path.join(folder, "shared.ts"), destination.replace("buildSharedReport", "WORKING_VERSION"));
  await openRepo(page, folder);
  const source = '.summary-diff-card[data-path="report.ts"][data-target="staged"]';
  await page.waitForSelector(`${source} .code-move-note`);
  assert.match(await page.$eval(`${source} .code-move-note`, note => note.textContent), /Likely moved with edits.*Moved to shared.ts:122/);
  await page.screenshot({ path: path.join(screenshots, "moved-code-summary.png") });
  await click(page, `${source} .code-move-note button`);
  await page.waitForFunction(() => document.querySelector(".diff-heading-path")?.textContent === "shared.ts");
  await page.waitForFunction(() => [...document.querySelectorAll(".diff-line")].some(row => row.textContent.includes("buildSharedReport")));
  assert.equal(await page.$eval(".diff-heading-target", target => target.textContent), "STAGED");
  assert.ok(!(await page.$eval(".details-pane", pane => pane.textContent)).includes("WORKING_VERSION"), "The link opens index contents, not newer working changes");
  await page.waitForFunction(() => {
    const row = document.querySelector('.diff-line[data-new-line="122"]');
    const pane = document.querySelector(".details-scroll");
    if (!row || !pane) return false;
    const rect = row.getBoundingClientRect(), bounds = pane.getBoundingClientRect();
    return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
  });
  await page.screenshot({ path: path.join(screenshots, "moved-code-destination.png") });
  await click(page, ".code-move-note button");
  await page.waitForFunction(() => document.querySelector(".diff-heading-path")?.textContent === "report.ts");
  assert.match(await page.$eval(".diff-content", content => content.textContent), /function buildReport/);
  assert.equal(git(folder, "write-tree"), tree, "Move navigation does not change staging");
  assert.match(fs.readFileSync(path.join(folder, "shared.ts"), "utf8"), /WORKING_VERSION/);
  fs.writeFileSync(path.join(folder, "shared.ts"), "export const unrelated = 42;\n");
  git(folder, "add", "shared.ts");
  await page.waitForFunction(() => !document.querySelector(".code-move-note"));
  await mcp(page, "close_repository", { repository: folder });
  console.log(`Moved code UI passed: staged extraction, forward/back links, exact jump, index isolation and refresh. Screenshots: ${screenshots}`);
}

async function exerciseCommitMessage(page) {
  const folder = makeRepo("message-edit");
  const base = git(folder, "rev-parse", "HEAD");
  git(folder, "update-ref", "refs/remotes/origin/main", base);
  git(folder, "commit", "--allow-empty", "-m", "Unpushed message", "-m", "Original body.");
  const first = git(folder, "rev-parse", "HEAD");
  git(folder, "commit", "--allow-empty", "-m", "Later commit");
  git(folder, "add", "base.txt");
  fs.appendFileSync(path.join(folder, "base.txt"), "working only\n");
  const index = git(folder, "write-tree"), status = git(folder, "status", "--porcelain");
  const working = fs.readFileSync(path.join(folder, "base.txt"), "utf8");
  await openRepo(page, folder);
  await click(page, ".commit-row::-p-text(Unpushed message)");
  await click(page, ".edit-commit-message");
  assert.equal(await page.$eval(".action-dialog textarea", field => field.value), "Unpushed message\n\nOriginal body.");
  await page.locator(".action-dialog textarea").fill("Renamed message\n\nUpdated body with useful detail.");
  await page.screenshot({ path: path.join(screenshots, "edit-commit-message.png") });
  await click(page, ".action-dialog-submit");
  await waitUntil(() => git(folder, "log", "--format=%s").includes("Renamed message"), "earlier commit reworded");
  await waitForAction(page);
  await page.waitForFunction(() => document.querySelector(".commit-row.selected .commit-subject")?.textContent === "Renamed message");
  assert.equal(git(folder, "log", "--format=%s"), "Later commit\nRenamed message\nInitial commit");
  assert.equal(git(folder, "write-tree"), index);
  assert.equal(git(folder, "status", "--porcelain"), status);
  assert.equal(fs.readFileSync(path.join(folder, "base.txt"), "utf8"), working);
  assert.equal(git(folder, "show", "HEAD~1:base.txt"), "one\ntwo\nthree");
  assert.notEqual(git(folder, "rev-parse", "HEAD~1"), first);
  await click(page, ".commit-row::-p-text(Initial commit)");
  await page.waitForFunction(() => document.querySelector(".detail-header .commit-message")?.textContent === "Initial commit");
  assert.equal(await page.$(".edit-commit-message"), null, "Pushed commits must not offer editing");
  await click(page, ".commit-row::-p-text(Renamed message)");
  await page.waitForSelector(".edit-commit-message");
  // Cached commit details must lose permission when a remote ref starts reaching the commit.
  git(folder, "update-ref", "refs/remotes/origin/main", git(folder, "rev-parse", "HEAD"));
  await click(page, "button[title='More actions']");
  await click(page, ".push-menu button[title='Refresh']");
  await page.waitForFunction(() => !document.querySelector(".edit-commit-message"));
  await click(page, ".commit-row::-p-text(Renamed message)");
  await page.waitForFunction(() => document.querySelector(".detail-header .commit-message")?.textContent.includes("Updated body with useful detail."));
  assert.equal(await page.$(".edit-commit-message"), null);
}

async function exerciseSideEditor(page, repository) {
  const base = path.join(repository, "base.txt"), otherFile = path.join(repository, "new.txt");
  const original = fs.readFileSync(base, "utf8"), otherOriginal = fs.readFileSync(otherFile, "utf8");
  const baseLine = '.summary-diff-card[data-path="base.txt"] .diff-line.added .line-text';
  await openWithMenu(page, baseLine);
  await page.waitForSelector('.editor-input[aria-label="Edit base.txt"]', { timeout: 5000 }).catch(async error => {
    throw new Error(`${error.message}: editor=${await page.$eval(".editor-pane", pane => pane.textContent).catch(() => "not mounted")} error=${await page.$eval(".error-bar", pane => pane.textContent).catch(() => "none")}`);
  });
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 2");
  await page.waitForSelector('.editor-overview-marker.modified[aria-label="Modified line 2"]');
  await page.waitForSelector('.editor-row:nth-child(2).added .word-change');
  assert.equal(await page.$$eval('.editor-row:nth-child(2) .word-change', words => words.map(word => word.textContent).join("").trim()), "changed");
  await page.waitForSelector('.editor-removed-code');
  assert.equal((await page.$eval('.editor-removed-code', code => code.textContent)).trim(), "two", "Removed source appears on opening a changed file");
  assert.equal(await page.$('.editor-row:first-child.added'), null, "Unchanged context stays uncolored");
  assert.equal(await page.$$(".editor-overview-marker").then(markers => markers.length), 1, "Working editor compares with HEAD using the real agent snapshot");
  const repeatedReads = fileReadRequests;
  const unrelated = path.join(repository, "unrelated-refresh.txt");
  fs.writeFileSync(unrelated, "another change\n");
  await page.waitForSelector('.summary-diff-card[data-path="unrelated-refresh.txt"]');
  fs.unlinkSync(unrelated);
  await page.waitForSelector('.summary-diff-card[data-path="unrelated-refresh.txt"]', { hidden: true });
  assert.equal(fileReadRequests, repeatedReads, "Unrelated status changes must not reread the editor");
  await page.$eval(".editor-input", input => { window.__reusedEditorInput = input; });
  for (const line of [3, 2, 3]) {
    await openWithModifier(page, `.summary-diff-card[data-path="base.txt"] .diff-line[data-new-line="${line}"] .line-text`);
    await page.waitForFunction(line => document.querySelector(".editor-status > span")?.textContent === `Ln ${line}`, {}, line);
    assert.equal(fileReadRequests, repeatedReads, "Repeated diff navigation must not reread the open file");
    assert.ok(await page.$eval(".editor-input", input => input === window.__reusedEditorInput), "Navigation retains the existing editor DOM");
  }
  const loadingRepo = makeRepo("editor-loading");
  const missingRepo = path.join(sandbox, "editor-missing");
  let releaseSnapshot;
  snapshotGate = { paths: [], holdPaths: [loadingRepo], promise: new Promise(resolve => { releaseSnapshot = resolve; }) };
  await page.evaluate(({ repository, loadingRepo, missingRepo }) => {
    localStorage.setItem("gitferry.openTabs", JSON.stringify([repository, loadingRepo, missingRepo]));
    localStorage.setItem("gitferry.activeTab", repository);
  }, { repository, loadingRepo, missingRepo });
  await page.reload();
  await page.waitForSelector('.summary-diff-card[data-path="base.txt"] .diff-content');
  await page.waitForSelector('.editor-input[aria-label="Edit base.txt"]');
  await page.locator(".editor-input").fill(original + "unsaved draft\n");
  await page.waitForSelector('.editor-overview-marker.added[aria-label="Added line 4"]');
  assert.equal(await page.$$('.editor-row.added').then(rows => rows.length), 2, "All changed lines, including an unsaved line outside the opened hunk, are colored");
  const draftReads = fileReadRequests;
  await openWithModifier(page, baseLine);
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 2");
  assert.equal(await page.$eval(".editor-input", input => input.value), original + "unsaved draft\n", "Repeated opening must preserve unsaved changes");
  assert.ok(await page.$(".editor-tab-close.dirty"));
  assert.equal(fileReadRequests, draftReads, "Navigating an unsaved editor must not read or replace its buffer");

  await click(page, "button[title='Settings']");
  const oldEditor = await page.$eval('select[aria-label="External editor"]', input => input.value);
  const oldExecutable = await page.$eval('input[aria-label="Editor command override"]', input => input.value);
  await page.select('select[aria-label="External editor"]', "vscode");
  await page.locator('input[aria-label="Editor command override"]').fill("/custom/Code Editor");
  await click(page, ".settings-footer button");
  await page.$eval(".editor-input", input => { input.focus(); const offset = input.value.indexOf("three"); input.setSelectionRange(offset, offset); });
  const previousOpens = externalEditorRequests.length;
  await click(page, ".editor-open-external");
  await waitUntil(() => externalEditorRequests.length > previousOpens, "open side-editor file externally");
  assert.deepEqual(externalEditorRequests.at(-1), { repo: repository, file: "base.txt", line: 3, editor: "vscode", executable: "/custom/Code Editor" });
  assert.equal(await page.$eval(".editor-input", input => input.value), original + "unsaved draft\n", "External opening must retain the unsaved buffer");
  assert.equal(fs.readFileSync(base, "utf8"), original, "External opening must not save the file");
  editorOpenError = "Could not launch test-editor: executable missing";
  await click(page, ".editor-open-external");
  await page.waitForFunction(() => document.querySelector(".editor-error")?.textContent.includes("test-editor"));
  assert.ok(await page.$(".editor-tab-close.dirty"));
  editorOpenError = null;
  await click(page, ".editor-open-external");
  await page.waitForFunction(() => !document.querySelector(".editor-error"));
  await click(page, "button[title='Settings']");
  await page.select('select[aria-label="External editor"]', oldEditor);
  await page.locator('input[aria-label="Editor command override"]').fill(oldExecutable);
  await click(page, ".settings-footer button");
  await waitUntil(() => snapshotGate.paths.includes(loadingRepo), "loading editor repository");
  await click(page, '.tab-main[title^="editor-loading"]');
  await page.waitForSelector(".repo-startup");
  assert.ok(await page.$(".editor-tab-close.dirty"), "Loading another repository must retain the editor draft");
  await page.waitForSelector(".editor-pane", { hidden: true });
  await click(page, '.tab-main[title^="small"]');
  assert.equal(await page.$eval(".editor-input", input => input.value), original + "unsaved draft\n");
  snapshotGate = null; releaseSnapshot();
  await click(page, '.tab-main[title^="editor-loading"]');
  await page.waitForSelector(".details-pane", { visible: true });
  await page.waitForSelector(".editor-pane", { hidden: true });
  await page.waitForSelector(".editor-splitter", { hidden: true });
  assert.equal(await page.$(".workspace.with-editor"), null, "An inactive file must not reserve editor space");
  await click(page, '.tab-main[title^="editor-missing"]');
  await page.waitForSelector(".repo-startup button");
  await page.waitForSelector(".editor-pane", { hidden: true });
  assert.ok(await page.$(".editor-tab-close.dirty"), "An unavailable tab must retain the editor draft");
  await click(page, '.tab-main[title^="small"]');
  await page.waitForSelector(".editor-pane", { visible: true });
  assert.equal(await page.$eval(".editor-input", input => input.value), original + "unsaved draft\n");
  await click(page, '.repo-tab:has(.tab-main[title^="editor-loading"]) .tab-close');
  await click(page, '.repo-tab:has(.tab-main[title^="editor-missing"]) .tab-close');

  let releaseSave;
  saveGate = { started: false, promise: new Promise(resolve => { releaseSave = resolve; }) };
  await click(page, ".editor-save");
  await waitUntil(() => saveGate.started, "delayed editor save");
  await openWithModifier(page, '.summary-diff-card[data-path="new.txt"] .line-text');
  await page.waitForSelector(".action-dialog");
  await submitActionDialog(page);
  await page.waitForSelector('.editor-input[aria-label="Edit new.txt"]');
  saveGate = null; releaseSave();
  await page.waitForFunction(() => !document.querySelector(".editor-input")?.readOnly);
  assert.equal(await page.$eval(".editor-input", input => input.value), otherOriginal.replace(/\r\n?/g, "\n"));
  assert.equal(await page.$(".editor-tab-close.dirty"), null, "A previous file's save must not dirty the newly opened file");
  await page.locator(".editor-input").fill(otherOriginal + "saved second file\n");
  await click(page, ".editor-save");
  await waitUntil(() => fs.readFileSync(otherFile, "utf8").includes("saved second file"), "save newly opened file against its own source");
  await page.waitForFunction(() => document.querySelector(".editor-save")?.disabled && !document.querySelector(".editor-tab-close.dirty"));
  await click(page, "button[aria-label='Close editor']");
  fs.writeFileSync(base, original); fs.writeFileSync(otherFile, otherOriginal);
  await shortcut(page, "r");
  await page.waitForFunction(() => [...document.querySelectorAll('.summary-diff-card[data-path="base.txt"] .line-text')].some(row => row.textContent === "two changed"));
  const unborn = path.join(sandbox, "editor-unborn");
  fs.mkdirSync(unborn);
  git(unborn, "init", "-b", "main");
  const fresh = "export const fresh = true;\n" + Array.from({ length: 200 }, (_, index) => `// line ${index + 2}\n`).join("");
  const updatedFresh = fresh.replace("true", "false");
  fs.writeFileSync(path.join(unborn, "fresh.ts"), fresh);
  await openRepo(page, unborn);
  await page.waitForSelector('.summary-diff-card[data-path="fresh.ts"] .line-text');
  await openWithModifier(page, '.summary-diff-card[data-path="fresh.ts"] .line-text');
  await page.waitForSelector(".editor-overview-marker.added");
  const restoredLine = 160;
  await page.evaluate(line => {
    const key = "gitferry.sideEditor";
    const target = JSON.parse(localStorage.getItem(key));
    localStorage.setItem(key, JSON.stringify({ ...target, line }));
  }, restoredLine);
  let finishUnbornRestore;
  snapshotGate = { paths: [], holdPaths: [unborn], promise: new Promise(resolve => { finishUnbornRestore = resolve; }) };
  await page.reload();
  await waitUntil(() => snapshotGate.paths.includes(unborn), "unborn repository restore");
  await page.waitForFunction(() => document.querySelector(".editor-overview")?.title.includes("Repository is not ready"));
  snapshotGate = null; finishUnbornRestore();
  await page.waitForFunction(() => !document.querySelector(".repo-startup") && document.querySelector(".editor-overview-marker.added") && !document.querySelector(".editor-overview")?.title.includes("unavailable"));
  await page.waitForFunction(line => {
    const row = document.querySelector(`.editor-row:nth-child(${line})`).getBoundingClientRect();
    const viewport = document.querySelector(".editor-scroll").getBoundingClientRect();
    return row.height > 0 && row.top >= viewport.top && row.bottom <= viewport.bottom
      && document.querySelector(".editor-status > span").textContent === `Ln ${line}`;
  }, {}, restoredLine);
  assert.equal(await page.$eval(".editor-input", input => input.value), fresh);
  assert.equal(git(unborn, "status", "--porcelain"), "?? fresh.ts", "Restoring markers never commits or stages an unborn file");
  git(unborn, "config", "user.name", "GitFerry Test");
  git(unborn, "config", "user.email", "gitferry@example.test");
  git(unborn, "add", "fresh.ts");
  git(unborn, "commit", "-m", "Track editor file");
  await page.waitForFunction(() => !document.querySelector(".editor-overview-marker"));
  await openRepo(page, repository);
  fs.writeFileSync(path.join(unborn, "fresh.ts"), updatedFresh);
  git(unborn, "commit", "-am", "Update clean editor file");
  assert.equal(git(unborn, "status", "--porcelain"), "");
  await openRepo(page, unborn);
  await page.waitForFunction(text => document.querySelector(".editor-input")?.value === text, {}, updatedFresh);
  await page.waitForFunction(() => !document.querySelector(".editor-overview-marker"));
  await openRepo(page, repository);
  fs.unlinkSync(path.join(unborn, "fresh.ts"));
  git(unborn, "add", "--", "fresh.ts");
  await openRepo(page, unborn);
  await page.waitForSelector(".editor-error");
  assert.equal(await page.$eval(".editor-input", input => input.value), updatedFresh, "External removal reports an error while keeping the last buffer copyable");
  await click(page, "button[aria-label='Close editor']");
  await mcp(page, "close_repository", { repository: unborn });
  await openRepo(page, repository);
  console.log("Side editor: repeated navigation, drafts, clean-file commits, removals and restored unborn repository markers passed");
}

async function exerciseDiffNavigation(page) {
  const folder = makeRepo("diff-navigation");
  fs.writeFileSync(path.join(folder, "base.txt"), "one edited\nextra\ntwo\nthree edited\n");
  const patch = "diff --git a/example b/example\n@@ -20 +20 @@\n-original\n+replacement\n";
  fs.writeFileSync(path.join(folder, "new.txt"), patch);
  await openRepo(page, folder);
  const base = '.summary-diff-card[data-path="base.txt"]';
  await page.waitForSelector(base + ' .diff-line.deleted[data-old-line="3"]');
  assert.equal((await page.$$(base + " .diff-line.hunk")).length, 1);
  await openWithMenu(page, base + ' .diff-line.deleted[data-old-line="3"] .line-text');
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 4");
  await openWithModifier(page, base + ' .diff-line.deleted[data-old-line="1"] .line-number');
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 1");
  await click(page, ".editor-tab-close");
  const raw = '.summary-diff-card[data-path="new.txt"]';
  await page.waitForSelector(raw + ' .diff-line[data-new-line="4"]');
  assert.equal(await page.$(raw + " .diff-line.hunk"), null);
  await openWithModifier(page, raw + ' .diff-line[data-new-line="4"] .line-text');
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 4");
  assert.equal(await page.$eval(".editor-input", input => input.value), patch);
  await click(page, ".editor-tab-close");
  git(folder, "add", "base.txt");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const staged = base + '[data-target="staged"] .diff-line.added[data-new-line="4"] .line-text';
  await click(page, staged, { button: "right" });
  await page.waitForSelector(".file-action-popover");
  const working = "preface\none edited\nextra\ntwo\nthree edited\n";
  fs.writeFileSync(path.join(folder, "base.txt"), working);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForSelector(base + '[data-target="working"] .diff-line.added[data-new-line="1"]');
  await click(page, ".file-action-popover button::-p-text(Open in side editor)");
  assert.equal(await page.$(".editor-pane"), null, "A changed working file invalidates an old staged menu");
  await openWithModifier(page, staged);
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 5");
  assert.equal(await page.$eval(".editor-input", input => input.value), working);
  const reads = fileReadRequests;
  await page.$eval(".editor-input", input => {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  await page.keyboard.type("draft");
  await openWithMenu(page, base + '[data-target="staged"] .diff-line.deleted[data-old-line="1"] .line-text');
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 2");
  assert.equal(fileReadRequests, reads);
  assert.equal(await page.$eval(".editor-input", input => input.value), working + "draft");
  // A newer working file must not move navigation inside the retained draft.
  const newer = "inserted on disk\n" + working;
  fs.writeFileSync(path.join(folder, "base.txt"), newer);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const unstaged = base + '[data-target="working"] .diff-line.added[data-new-line="1"] .line-text';
  await page.waitForFunction(selector => document.querySelector(selector)?.textContent.includes("inserted on disk"), {}, unstaged);
  await openWithMenu(page, staged);
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 5");
  assert.equal(await page.$eval(".editor-input", input => input.value), working + "draft");
  const mappedReads = diffRequests;
  await page.$eval(".editor-input", input => { input.focus(); input.setSelectionRange(0, 0); });
  await page.keyboard.type("draft header");
  await page.keyboard.press("Enter");
  await openWithModifier(page, staged);
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 6");
  assert.equal(diffRequests, mappedReads, "Draft edits reuse the pinned staged source");
  assert.equal(fileReadRequests, reads, "Staged navigation does not reload a dirty editor");
  assert.equal(await page.$eval(".editor-input", input => input.value), "draft header\n" + working + "draft");
  assert.equal(fs.readFileSync(path.join(folder, "base.txt"), "utf8"), newer);
  await page.locator(".editor-input").fill(working);
  await click(page, ".editor-tab-close");
  // The working copy omits an indexed line. Restoring it in a draft must
  // not first map the click to the next surviving working-copy line.
  const missingLine = "one edited\ntwo\nthree edited\n";
  fs.writeFileSync(path.join(folder, "base.txt"), missingLine);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForSelector(base + '[data-target="working"] .diff-line.deleted[data-old-line="2"]');
  await openWithModifier(page, staged);
  await page.waitForFunction(text => document.querySelector(".editor-input")?.value === text, {}, missingLine);
  const restored = "one edited\nextra\ntwo\nthree edited\n";
  await page.locator(".editor-input").fill(restored);
  await page.waitForSelector(".editor-tab-close.dirty");
  await openWithMenu(page, base + '[data-target="staged"] .diff-line.added[data-new-line="2"] .line-text');
  await page.waitForFunction(() => document.querySelector(".editor-status > span")?.textContent === "Ln 2");
  assert.equal(await page.$eval(".editor-input", input => input.value), restored);
  assert.equal(fs.readFileSync(path.join(folder, "base.txt"), "utf8"), missingLine);
  await page.locator(".editor-input").fill(missingLine);
  await click(page, ".editor-tab-close");
  await click(page, '.repo-tab:has(.tab-main[title^="diff-navigation"]) .tab-close');
}

async function exerciseComparisonBase(page) {
  const folder = path.join(sandbox, "comparison-base");
  fs.mkdirSync(folder);
  git(folder, "init", "-b", "master");
  git(folder, "config", "user.name", "GitFerry Test");
  git(folder, "config", "user.email", "gitferry@example.test");
  fs.writeFileSync(path.join(folder, "shared.txt"), "50Gi\n");
  git(folder, "add", "."); git(folder, "commit", "-m", "Old local master");
  git(folder, "switch", "-c", "feature/viewer");
  fs.writeFileSync(path.join(folder, "shared.txt"), "100Gi\n");
  git(folder, "commit", "-am", "Already merged remotely");
  git(folder, "update-ref", "refs/remotes/origin/master", "HEAD");
  fs.writeFileSync(path.join(folder, "viewer.txt"), "branch change\n");
  git(folder, "add", "."); git(folder, "commit", "-m", "Viewer change");
  await openRepo(page, folder);
  await page.waitForFunction(() => document.querySelector(".compare-main strong")?.textContent === "feature/viewer vs origin/master" && document.querySelector(".compare-main small")?.textContent.includes("1 commit"));
  await click(page, ".compare-main");
  await page.waitForSelector('.summary-diff-card[data-path="viewer.txt"] .diff-content');
  assert.deepEqual(await page.$$eval(".summary-diff-card", cards => cards.map(card => card.dataset.path)), ["viewer.txt"], "Changes already on origin/master must not appear against a stale local master");
  git(folder, "update-ref", "refs/heads/master", "HEAD");
  await shortcut(page, "r");
  await page.waitForFunction(() => document.querySelector(".compare-main small")?.textContent.includes("1 commit"));
  assert.equal(await page.$eval(".compare-main strong", heading => heading.textContent), "feature/viewer vs origin/master", "A newer local master must not hide work that has not reached the remote");
  // A moving comparison keeps its old rows mounted until the new patch arrives.
  const base = git(folder, "rev-parse", "origin/master");
  let content = "branch change\n";
  for (const line of [1, 2, 3]) {
    const unchanged = line === 3;
    if (line === 2) {
      await click(page, '.summary-diff-card[data-path="viewer.txt"] .summary-open-tab');
      await page.waitForSelector(".diff-heading");
    }
    const row = n => `.diff-line.added[data-new-line="${n}"] .line-text`;
    await click(page, row(line), { button: "right" });
    await page.waitForSelector(".file-action-popover");
    await page.coverage.startJSCoverage({ includeRawScriptCoverage: true });
    if (unchanged) git(folder, "commit", "--allow-empty", "-m", "Advance without changing the patch");
    else {
      content = `new line ${line}\n` + content;
      fs.writeFileSync(path.join(folder, "viewer.txt"), content);
      git(folder, "commit", "-am", "Move the reviewed line");
    }
    let release;
    const gate = diffGate = { path: folder, file: "viewer.txt", target: base + ".." + git(folder, "rev-parse", "HEAD"),
      started: false, promise: new Promise(resolve => { release = resolve; }) };
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await waitUntil(() => gate.started, "delayed comparison patch");
      if (unchanged) {
        // Keep the old menu through a completed refresh that reuses the same rows.
        await page.waitForSelector(row(line) + ":not([title])");
        release();
        await page.waitForSelector(row(line) + "[title]");
      }
      await click(page, ".file-action-popover button::-p-text(Open in side editor)");
      assert.equal(await page.$(".editor-pane"), null, "A menu from the old revision cannot open the new revision");
      if (!unchanged) {
        await openWithModifier(page, row(line));
        assert.equal(await page.$(".editor-pane"), null, "An old row cannot open a file during refresh");
      }
    } finally { diffGate = null; release(); }
    const next = unchanged ? line : line + 1;
    await page.waitForSelector(row(next) + "[title]");
    // Check a changed patch too, so a missing profiler result cannot pass as zero work.
    const scripts = await page.coverage.stopJSCoverage();
    const calls = scripts.filter(script => script.url.includes("/src/diffHighlight.ts"))
      .flatMap(script => script.rawScriptCoverage.functions)
      .filter(fn => fn.functionName === "highlightDiff")
      .reduce((sum, fn) => sum + fn.ranges[0].count, 0);
    assert.equal(calls, unchanged ? 0 : 1, "Only changed comparison text should be highlighted again");
    await openWithMenu(page, row(next));
    await page.waitForFunction(n => document.querySelector(".editor-status > span")?.textContent === `Ln ${n}`, {}, next);
    assert.equal(await page.$eval(".editor-input", input => input.value), content);
    await click(page, ".editor-tab-close");
  }
  await page.locator('.repo-tab:has(.tab-main[title^="comparison-base"]) .tab-close').click();
  console.log("Comparison base: remote master wins over both stale and newer local master");
}

async function openSummaryFile(page, file, target) {
  await click(page, ".details-tab:first-child");
  await page.waitForFunction(({ file, target }) => [...document.querySelectorAll(".summary-diff-card")].some(card => card.querySelector(".file-path")?.textContent === file && Boolean(card.querySelector(".file-tag")) === (target === "STAGED")), {}, { file, target });
  await page.evaluate(({ file, target }) => [...document.querySelectorAll(".summary-diff-card")].find(card => card.querySelector(".file-path")?.textContent === file && Boolean(card.querySelector(".file-tag")) === (target === "STAGED"))?.querySelector(".summary-open-tab")?.click(), { file, target });
  await page.waitForFunction(value => document.querySelector(".diff-heading-target")?.textContent === value, {}, target);
}

async function selectFileView(page, name) {
  await page.evaluate(label => [...document.querySelectorAll(".file-view-switch button")].find(button => button.textContent.trim() === label)?.click(), name);
}

// Watches the diff under root while it updates; the returned check says it stayed mounted and never showed "Loading diff…".
async function watchDiffInPlace(page, root) {
  await page.evaluate(selector => {
    const element = document.querySelector(selector);
    window.__diffWatch = { content: element.querySelector(".diff-content"), blanked: false };
    window.__diffWatch.observer = new MutationObserver(() => { if (element.querySelector(".empty-note")) window.__diffWatch.blanked = true; });
    window.__diffWatch.observer.observe(element, { childList: true, subtree: true });
  }, root);
  return () => page.evaluate(() => { window.__diffWatch.observer.disconnect(); return document.contains(window.__diffWatch.content) && !window.__diffWatch.blanked; });
}

async function metrics(page) {
  return page.evaluate(() => {
    const rect = selector => { const r = document.querySelector(selector)?.getBoundingClientRect(); return r && { top: r.top, bottom: r.bottom, height: r.height }; };
    const list = document.querySelector(".locations-list");
    return { viewport: innerHeight, footer: rect(".statusbar"), workspace: rect(".workspace"), locations: rect(".locations"), list: rect(".locations-list"), listScrollHeight: list?.scrollHeight, listClientHeight: list?.clientHeight, documentScrollHeight: document.documentElement.scrollHeight, longTasks: window.__longTasks };
  });
}

async function main() {
  assert.ok(fs.existsSync(agentPath), `Build ${agentPath} first`);
  assert.ok(fs.existsSync(chromePath), `Chrome not found at ${chromePath}`);
  const mcpRepo = makeMcpRepo();
  const small = makeRepo("small");
  fs.writeFileSync(path.join(small, "another-untracked.txt"), "second new file\n");
  const large = makeRepo("large", true);
  const lineRepo = makeLineRepo();
  const whitespaceRepo = makeWhitespaceRepo();
  const conflictRepo = makeConflictRepo();
  const rebaseRepo = makeRebaseRepo();
  const remote = path.join(sandbox, "remote.git");
  fs.mkdirSync(remote);
  git(remote, "init", "--bare", "-b", "main");
  git(small, "remote", "add", "origin", remote);
  git(small, "push", "-u", "origin", "main");
  agent = spawn(agentPath, [], { cwd: project, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  readline.createInterface({ input: agent.stdout }).on("line", line => {
    const response = JSON.parse(line);
    if (response.kind === "progress") { progressEvents.push(response.value); return; }
    const waiter = pending.get(response.id);
    if (waiter) { pending.delete(response.id); waiter.resolve(response); }
  });
  const plainWhitespace = await rpc("diff", { path: whitespaceRepo, target: "working", file: "space.txt" });
  const ignoredWhitespace = await rpc("diff", { path: whitespaceRepo, target: "working", file: "space.txt", ignore_whitespace: true });
  assert.match(plainWhitespace.value.text, /alpha    beta/);
  assert.equal(ignoredWhitespace.value.text, "", "ignore-whitespace diff must hide whitespace-only edits");
  const vitePath = path.join(project, "app/node_modules/vite/bin/vite.js");
  vite = spawn(process.execPath, [vitePath, "--host", "127.0.0.1"], { cwd: path.join(project, "app"), windowsHide: true, stdio: "ignore" });
  await waitForServer("http://127.0.0.1:1420/");
  browser = await puppeteer.launch({ executablePath: chromePath, headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1429, height: 918, deviceScaleFactor: 1 });
  await page.exposeFunction("__gitferryInvoke", bridge);
  await page.evaluateOnNewDocument(() => {
    window.isTauri = true;
    window.__longTasks = [];
    window.__snapshotResponses = 0;
    window.__fileReadResponses = 0;
    new PerformanceObserver(list => window.__longTasks.push(...list.getEntries().map(item => Math.round(item.duration)))).observe({ entryTypes: ["longtask"] });
    window.__callbackId = 0;
    window.__callbacks = new Map(); window.__eventCallbacks = {};
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    window.__mcpId = 0; window.__mcpWaiters = new Map();
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: callback => { const id = ++window.__callbackId; window.__callbacks.set(id, callback); return id; },
      unregisterCallback: () => {},
      invoke: async (command, args) => {
        if (command === "plugin:event|listen") { window.__eventCallbacks[args.event] = window.__callbacks.get(args.handler); return args.handler; }
        if (command === "mcp_request_active") return window.__mcpWaiters.has(args.id);
        if (command === "mcp_reply") { window.__mcpWaiters.get(args.id)?.(args); window.__mcpWaiters.delete(args.id); return; }
        const result = await window.__gitferryInvoke(command, args);
        if (command === "repo_snapshot") window.__snapshotResponses++;
        if (command === "repo_read_file") window.__fileReadResponses++;
        return result;
      },
    };
  });
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("dialog", dialog => { pageErrors.push(`Unexpected browser dialog: ${dialog.type()}`); void dialog.dismiss(); });
  if (process.env.GITFERRY_FILE_LINKS_ONLY) {
    fileLinkFixture = makeFileLinkFixture();
    incomingFileLinks.push({ id: ++fileLinkId, url: fileLinkUrl(path.join(fileLinkFixture.root, fileLinkFixture.clean), 77), error: null });
  }
  await page.goto("http://127.0.0.1:1420/");
  // The app renders only after restoring saved settings, so shortcuts pressed earlier are lost.
  await page.waitForSelector(".statusbar");
  if (process.env.GITFERRY_READING_ONLY) {
    await exerciseReadingPosition(page);
    assert.deepEqual(pageErrors, [], "Reading-position refreshes must have no uncaught errors");
    return;
  }
  if (process.env.GITFERRY_TEST_EXPANSION_ONLY) {
    await exerciseKeepTestsClosed(page);
    assert.deepEqual(pageErrors, [], "Test expansion must have no uncaught errors");
    return;
  }
  if (process.env.GITFERRY_DIALOGS_ONLY) {
    await require('./dialog-overflow.cjs')({ page, rebaseRepo, git, click, openRepo, screenshots, path, actionRequests });
    assert.deepEqual(pageErrors, [], 'Short-window dialogs must have no uncaught errors');
    return;
  }
  if (process.env.GITFERRY_FILE_LINKS_ONLY) {
    await exerciseFileLinks(page);
    assert.deepEqual(pageErrors, [], "File-link navigation must have no uncaught errors");
    return;
  }
  if (process.env.GITFERRY_FIND_ONLY) {
    await exerciseFindInView(page);
    assert.deepEqual(pageErrors, [], "Find and selection must have no uncaught errors");
    return;
  }
  if (process.env.GITFERRY_MOVES_ONLY) {
    await exerciseMovedCode(page);
    assert.deepEqual(pageErrors, [], "Moved code navigation must have no uncaught errors");
    return;
  }
  if (process.env.GITFERRY_REWORD_ONLY) {
    await exerciseCommitMessage(page);
    assert.deepEqual(pageErrors, [], "Commit message UI must have no uncaught errors");
    console.log(`Commit message UI checks passed; screenshot: ${path.join(screenshots, "edit-commit-message.png")}`);
    return;
  }
  if (process.env.GITFERRY_NOTES_ONLY) {
    await exerciseComparisonNotes(page);
    await mcp(page, "open_repository", { repository: mcpRepo.folder });
    await exerciseNotes(page, mcpRepo);
    assert.deepEqual(pageErrors, [], "Note navigation must have no uncaught errors");
    return;
  }
  if (process.env.GITFERRY_WORKTREE_REMOVE_ONLY) {
    await exerciseWorktreeRemoval(page);
    assert.deepEqual(pageErrors, [], "Worktree removal must have no uncaught errors");
    return;
  }
  if (process.env.GITFERRY_README_SHOWCASE) {
    await require("./readme-showcase.cjs")({ page, sandbox, screenshots, git, click, openRepo, mcp, selectTheme });
    assert.deepEqual(pageErrors, [], "showcase must have no uncaught browser errors");
    console.log(`README screenshots: ${screenshots}`);
    return;
  }
  await shortcut(page, "p");
  await page.waitForSelector(".palette input");
  await page.locator(".palette input").fill("Open repository");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".open-modal");
  assert.equal(await page.$$eval(".palette", items => items.length), 0);
  await click(page, ".open-kind button:nth-child(2)");
  await page.locator(".remote-form label:first-child input").fill("tester@example.test");
  await page.locator(".remote-form label:nth-child(2) input").fill("relative/repo");
  assert.equal(await page.$eval(".remote-form button[type='submit']", button => button.disabled), true);
  await page.locator(".remote-form label:nth-child(2) input").fill("/tmp/repo");
  assert.equal(await page.$eval(".remote-form button[type='submit']", button => button.disabled), false);
  await click(page, ".open-kind button:first-child");
  await page.locator(".open-modal .modal-body input").fill(path.join(sandbox, "missing"));
  await click(page, ".open-modal .modal-body button[type='submit']");
  await page.waitForSelector(".modal-error");
  await page.keyboard.press("Escape");
  await shortcut(page, "o");
  await page.waitForSelector(".open-modal");
  await page.keyboard.press("Escape");
  await openRepo(page, small);
  await exerciseKeepWindowWidth(page);
  await exerciseQuietAnnotations(page);
  await openRepo(page, small);
  await exerciseKeepTestsClosed(page);
  await exerciseReadingPosition(page);
  await openRepo(page, small);
  await exerciseStatusMessages(page, small);
  if (process.env.GITFERRY_STATUS_ONLY) {
    assert.deepEqual(pageErrors, [], "status UI must have no uncaught errors");
    return;
  }
  await exerciseWorktreeRemoval(page);
  await exerciseComparisonNotes(page);
  await exerciseMcp(page, mcpRepo, small);
  if (process.env.GITFERRY_MCP_ONLY) {
    assert.deepEqual(pageErrors, [], "browser must have no uncaught errors");
    console.log(`MCP-only UI smoke passed; diff selection screenshot: ${path.join(screenshots, "diff-word-selection.png")}`);
    return;
  }
  await exerciseMovedCode(page);
  await exerciseCommitMessage(page);
  await mcp(page, "close_repository", { repository: path.join(sandbox, "message-edit") });
  await page.waitForSelector(".summary-diff-card .diff-content");
  await exerciseSideEditor(page, small);
  await exerciseDiffNavigation(page);
  await exerciseComparisonBase(page);
  const snapshotResponses = await page.evaluate(() => {
    window.__unchangedCard = [...document.querySelectorAll(".summary-diff-card")].find(card => card.querySelector(".file-path")?.textContent === "new.txt");
    return window.__snapshotResponses;
  });
  await click(page, "button[title='More actions']");
  await click(page, ".push-menu button[title='Refresh']");
  await page.waitForFunction(count => window.__snapshotResponses > count, {}, snapshotResponses);
  assert.equal(await page.evaluate(() => document.contains(window.__unchangedCard)), true, "refresh must preserve an unchanged file card and its loaded diff");
  const groupExpanded = name => page.evaluate(groupName => {
    const heading = [...document.querySelectorAll(".file-group-heading")].find(item => item.textContent.trim().startsWith(groupName));
    if (!heading) return null;
    const rows = [];
    for (let node = heading.nextElementSibling; node && !node.classList.contains("file-group-heading"); node = node.nextElementSibling) {
      const row = node.querySelector(".file-row");
      if (row) rows.push(row.getAttribute("aria-expanded"));
    }
    return rows;
  }, name);
  assert.deepEqual(await groupExpanded("UNSTAGED"), ["true"]);
  assert.deepEqual(await groupExpanded("UNTRACKED"), ["true", "true"]);
  assert.equal(await page.$eval(".summary-diff-card", () => {
    const card = [...document.querySelectorAll(".summary-diff-card")].find(item => item.querySelector(".file-path")?.textContent === "new.txt");
    return card.querySelector(".row-action.stage").textContent;
  }), "Stage", "untracked files must not be labeled as conflicts");
  const groupControl = await page.evaluate(() => {
    const heading = [...document.querySelectorAll(".file-group-heading")].find(item => item.textContent.trim().startsWith("UNTRACKED"));
    const button = heading.querySelector(".group-disclosure");
    const bounds = button.getBoundingClientRect();
    const title = heading.querySelector(".file-group-title").getBoundingClientRect();
    // The group's Stage/Discard/Delete buttons sit at the right; the disclosure fills the rest of the heading.
    const actionsWidth = heading.querySelector(".group-actions")?.getBoundingClientRect().width ?? 0;
    return { text: button.textContent.trim(), hasIcon: Boolean(button.querySelector("svg")), width: bounds.width, headingWidth: heading.getBoundingClientRect().width - actionsWidth,
      iconRight: button.querySelector("svg").getBoundingClientRect().right, titleLeft: title.left,
      rightEdge: { x: bounds.right - 8, y: bounds.top + bounds.height / 2 }, titleCenter: { x: title.left + title.width / 2, y: title.top + title.height / 2 } };
  });
  assert.match(groupControl.text, /^UNTRACKED 2$/, "group heading should expose the file count");
  assert.equal(groupControl.hasIcon, true);
  assert.ok(groupControl.width >= groupControl.headingWidth - 1 && groupControl.iconRight < groupControl.titleLeft, "the heading must be clickable up to its actions, with the icon on the left");
  await page.mouse.click(groupControl.rightEdge.x, groupControl.rightEdge.y);
  assert.deepEqual(await groupExpanded("UNTRACKED"), ["false", "false"], "clicking the empty right side of the heading must close its files");
  await page.mouse.click(groupControl.titleCenter.x, groupControl.titleCenter.y);
  assert.deepEqual(await groupExpanded("UNTRACKED"), ["true", "true"], "clicking the heading label must reopen its files");
  await click(page, "button[aria-label='Close all unstaged changes']");
  assert.deepEqual(await groupExpanded("UNSTAGED"), ["false"]);
  assert.deepEqual(await groupExpanded("UNTRACKED"), ["true", "true"]);
  await click(page, "button[aria-label='Close all untracked changes']");
  assert.deepEqual(await groupExpanded("UNTRACKED"), ["false", "false"]);
  await click(page, "button[aria-label='Open all unstaged changes']");
  await click(page, "button[aria-label='Open all untracked changes']");
  await page.screenshot({ path: path.join(screenshots, "summary-open-groups.png") });
  const textSizes = await page.evaluate(() => Object.fromEntries([
    ".commit-editor-actions label", ".commit-editor-actions button", ".commit-editor textarea",
    ".file-row", ".commit-meta", ".section-heading", ".statusbar",
  ].map(selector => [selector, Number.parseFloat(getComputedStyle(document.querySelector(selector)).fontSize)])));
  for (const [selector, size] of Object.entries(textSizes)) assert.ok(size >= 13, `${selector} must be readable: ${size}px`);
  assert.ok(textSizes[".commit-editor-actions label"] >= 14, "amend control must use larger text");
  assert.ok(textSizes[".commit-editor-actions button"] >= 14, "commit button must use larger text");
  await page.waitForSelector(".diff-line");
  await toggleIgnoreWhitespace(page);
  // Filtered hunks must not be stageable, and the saved filter must say so.
  await page.waitForFunction(() => !document.querySelector(".hunk-action"));
  await page.waitForSelector(".diff-filter-note::-p-text(Whitespace-only changes are hidden)");
  await toggleIgnoreWhitespace(page);
  await page.waitForSelector(".hunk-action");
  assert.ok(await page.$eval(".details-tab:first-child", tab => tab.classList.contains("active")), "opening a Summary file must keep Summary active");
  assert.equal(await page.$eval(".file-row", row => row.getAttribute("aria-expanded")), "true");
  assert.match(await page.$eval(".diff-content", element => element.innerText), /two changed|new file/);
  await click(page, ".file-row");
  assert.equal(await page.$eval(".file-row", row => row.getAttribute("aria-expanded")), "false");
  await click(page, ".file-row");
  await click(page, ".hunk-action");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-group-heading")].some(item => item.textContent.trim().startsWith("STAGED ")) || document.querySelector(".error-bar"));
  assert.ok(git(small, "diff", "--cached", "--", "base.txt").includes("two changed"), JSON.stringify({ status: git(small, "status", "--short"), error: await page.$eval(".error-bar", item => item.textContent).catch(() => "") }));
  await waitForAction(page);
  if (await page.$eval(".file-row", row => row.getAttribute("aria-expanded") === "false")) await click(page, ".file-row");
  await page.waitForSelector(".hunk-action");
  await click(page, ".hunk-action");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-group-heading")].some(item => item.textContent.trim().startsWith("UNSTAGED ")));
  assert.equal(git(small, "diff", "--cached", "--", "base.txt"), "");
  await waitForAction(page);
  if (await page.$eval(".file-row", row => row.getAttribute("aria-expanded") === "false")) await click(page, ".file-row");
  await page.waitForSelector(".row-action.stage");
  await click(page, ".row-action.stage");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-group-heading")].some(item => item.textContent.trim().startsWith("STAGED ")));
  await waitForAction(page);
  if (await page.$eval(".file-row", row => row.getAttribute("aria-expanded") === "false")) await click(page, ".file-row");
  await page.waitForSelector(".row-action.stage");
  await click(page, ".row-action.stage");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-group-heading")].some(item => item.textContent.trim().startsWith("UNSTAGED ")));
  await waitForAction(page);
  await page.evaluate(() => [...document.querySelectorAll(".summary-diff-card")].find(card => card.querySelector(".file-path")?.textContent === "base.txt")?.querySelector(".summary-open-tab")?.click());
  await page.waitForSelector(".file-view-switch");
  await page.evaluate(() => [...document.querySelectorAll(".file-view-switch button")].find(button => button.textContent.trim() === "Edit")?.click());
  await page.waitForSelector('.file-edit-textarea[aria-label="Edit base.txt"]');
  await page.locator(".file-edit-textarea").fill("one\ntwo edited in GitFerry\nthree\n");
  await shortcut(page, "s");
  await waitUntil(() => fs.readFileSync(path.join(small, "base.txt"), "utf8").includes("two edited in GitFerry"), "save unstaged edit");
  await page.waitForFunction(() => document.querySelector(".file-edit-save")?.textContent.trim() === "Save · Ctrl+S" && document.querySelector(".file-edit-save")?.disabled);
  assert.equal(git(small, "diff", "--cached", "--", "base.txt"), "", "editing an unstaged file must not stage it");
  await click(page, ".details-tab:first-child");
  fs.writeFileSync(path.join(small, "new.txt"), "new file\r\n");
  await click(page, "button[title='More actions']");
  await click(page, ".push-menu button[title='Refresh']");
  await page.evaluate(() => [...document.querySelectorAll(".summary-diff-card")].find(card => card.querySelector(".file-path")?.textContent === "new.txt")?.querySelector(".summary-open-tab")?.click());
  await page.waitForSelector(".file-view-switch");
  await page.evaluate(() => [...document.querySelectorAll(".file-view-switch button")].find(button => button.textContent.trim() === "Edit")?.click());
  await page.waitForSelector('.file-edit-textarea[aria-label="Edit new.txt"]');
  await page.locator(".file-edit-textarea").fill("new file\nsecond\n");
  await shortcut(page, "s");
  await waitUntil(() => fs.readFileSync(path.join(small, "new.txt"), "utf8") === "new file\r\nsecond\r\n", "preserve CRLF on save");
  await page.waitForFunction(() => document.querySelector(".file-edit-save")?.textContent.trim() === "Save · Ctrl+S" && document.querySelector(".file-edit-save")?.disabled);
  await click(page, ".details-tab:first-child");
  assert.equal(await page.$$(".details-tab").then(tabs => tabs.length), 2, "returning to Summary must keep the file tab available");
  await click(page, ".details-tab-close");
  assert.equal(await page.$$(".details-tab").then(tabs => tabs.length), 1, "the file tab must close with its close button");
  // The whole Changed Files bar toggles every file; its own buttons keep their own actions.
  await click(page, ".files-heading", { offset: { x: 4, y: 10 } });
  assert.equal(await page.$eval(".file-row", row => row.getAttribute("aria-expanded")), "false", "clicking the bar must collapse all files");
  await click(page, ".files-disclosure");
  assert.equal(await page.$eval(".file-row", row => row.getAttribute("aria-expanded")), "true", "clicking the title must expand all files");
  await click(page, ".files-heading button::-p-text(Browse files)");
  await page.keyboard.press("Escape");
  assert.equal(await page.$eval(".file-row", row => row.getAttribute("aria-expanded")), "true", "Browse files must not toggle the files");
  assert.equal(await page.$eval(".files-heading button:last-child", item => item.textContent.trim()), "Stage All");
  await click(page, ".files-heading button:last-child");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-group-heading")].some(item => item.textContent.trim().startsWith("STAGED ")) || document.querySelector(".error-bar"));
  assert.ok(git(small, "diff", "--cached", "--name-only"), await page.$eval(".error-bar", item => item.textContent).catch(() => "Stage All did not stage files"));
  await waitForAction(page);
  await page.evaluate(() => [...document.querySelectorAll(".summary-diff-card")].find(card => card.querySelector(".file-path")?.textContent === "base.txt" && card.querySelector(".file-tag"))?.querySelector(".summary-open-tab")?.click());
  await page.waitForSelector(".file-view-switch");
  await page.evaluate(() => [...document.querySelectorAll(".file-view-switch button")].find(button => button.textContent.trim() === "Edit")?.click());
  await page.waitForSelector('.file-edit-textarea[aria-label="Edit base.txt"]');
  await page.locator(".file-edit-textarea").fill("one\ntwo staged in GitFerry\nthree\n");
  await shortcut(page, "s");
  await waitUntil(() => git(small, "show", ":base.txt").includes("two staged in GitFerry"), "save staged edit");
  await page.waitForFunction(() => document.querySelector(".file-edit-save")?.textContent.trim() === "Save · Ctrl+S" && document.querySelector(".file-edit-save")?.disabled);
  assert.equal(git(small, "diff", "--", "base.txt"), "", "saving a staged file must stage the full edited contents");
  await page.screenshot({ path: path.join(screenshots, "in-app-file-editor.png") });
  await click(page, ".details-tab:first-child");
  await page.locator(".commit-editor textarea").fill("Test UI commit");
  await shortcut(page, "Enter");
  await page.waitForFunction(() => document.querySelector(".commit-subject")?.textContent.includes("Test UI commit"));
  assert.equal(git(small, "log", "-1", "--pretty=%s"), "Test UI commit");
  await waitForAction(page);
  await click(page, "button[title='Push']");
  // The status bar shows a notice's first line; the full Git output is in its tooltip.
  await page.waitForFunction(() => document.querySelector(".notice-bar")?.title.includes("main"));
  await page.waitForFunction(() => !document.querySelector("button[title='Pull']")?.disabled);
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), git(small, "rev-parse", "HEAD"));
  assert.ok(progressEvents.length, "Git transfer progress must stream before the final RPC response");
  const other = path.join(sandbox, "other");
  git(sandbox, "clone", remote, other);
  git(other, "config", "user.name", "GitFerry Test");
  git(other, "config", "user.email", "gitferry@example.test");
  fs.writeFileSync(path.join(other, "remote.txt"), "from the remote\n");
  git(other, "add", "remote.txt");
  git(other, "commit", "-m", "Remote update");
  git(other, "push");
  git(small, "switch", "-c", "ui-base-pull");
  const featureHead = git(small, "rev-parse", "HEAD");
  const featureIndex = git(small, "write-tree");
  const featureContent = fs.readFileSync(path.join(small, "base.txt"), "utf8");
  fs.writeFileSync(path.join(small, "base.txt"), `${featureContent}unsaved feature work\n`);
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "ui-base-pull");
  await click(page, '.ref-action-trigger[aria-label="Actions for main"]');
  await page.waitForSelector('.ref-action-popover button[title="Fast-forward main from its upstream"]');
  await page.screenshot({ path: path.join(screenshots, "pull-base-branch-menu.png") });
  await click(page, '.ref-action-popover button[title="Fast-forward main from its upstream"]');
  await waitUntil(() => git(small, "rev-parse", "main") === git(other, "rev-parse", "HEAD"), "pull main while on feature");
  await waitForAction(page);
  assert.equal(git(small, "branch", "--show-current"), "ui-base-pull");
  assert.equal(git(small, "rev-parse", "HEAD"), featureHead);
  assert.equal(git(small, "write-tree"), featureIndex);
  assert.equal(fs.readFileSync(path.join(small, "base.txt"), "utf8"), `${featureContent}unsaved feature work\n`);
  assert.equal(fs.existsSync(path.join(small, "remote.txt")), false, "pulling main must not update feature files");
  fs.writeFileSync(path.join(small, "base.txt"), featureContent);
  git(small, "switch", "main");
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main");
  await click(page, "button[title='More pull options']");
  await click(page, ".push-menu button[title='Fetch']");
  await waitUntil(() => git(small, "rev-parse", "refs/remotes/origin/main") === git(remote, "rev-parse", "refs/heads/main"), "Fetch").catch(async error => { throw new Error(`${error.message}: ${await page.$eval(".error-bar", item => item.textContent).catch(() => "no UI error")}`); });
  await page.waitForFunction(() => !document.querySelector("button[title='Pull']")?.disabled);
  assert.equal(git(small, "rev-parse", "refs/remotes/origin/main"), git(remote, "rev-parse", "refs/heads/main"));
  await click(page, "button[title='Pull']");
  await waitUntil(() => git(small, "rev-parse", "HEAD") === git(remote, "rev-parse", "refs/heads/main"), "Pull");
  await page.waitForFunction(() => !document.querySelector("button[title='Pull']")?.disabled);
  assert.equal(git(small, "rev-parse", "HEAD"), git(remote, "rev-parse", "refs/heads/main"));
  git(small, "commit", "--amend", "-m", "Remote update amended");
  fs.writeFileSync(path.join(other, "remote-later.txt"), "new remote work\n");
  git(other, "add", "remote-later.txt");
  git(other, "commit", "-m", "Later remote update");
  git(other, "push");
  const advancedRemote = git(remote, "rev-parse", "refs/heads/main");
  await click(page, "button[title='More push options']");
  await page.waitForSelector(".push-menu button[title='Force push with lease']");
  await page.screenshot({ path: path.join(screenshots, "force-push-menu.png") });
  await click(page, ".push-menu button[title='Force push with lease']");
  await submitActionDialog(page);
  await page.waitForSelector(".error-bar");
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), advancedRemote, "stale lease must reject the push");
  await waitForAction(page);
  await click(page, "button[title='More pull options']");
  await click(page, ".push-menu button[title='Fetch']");
  await waitUntil(() => git(small, "rev-parse", "refs/remotes/origin/main") === advancedRemote, "fetch advanced lease");
  await waitForAction(page);
  git(small, "branch", "extra");
  git(remote, "update-ref", "refs/heads/extra", advancedRemote);
  git(small, "update-ref", "refs/remotes/origin/extra", advancedRemote);
  git(small, "config", "push.default", "matching");
  await click(page, "button[title='More push options']");
  await click(page, ".push-menu button[title='Force push with lease']");
  await submitActionDialog(page);
  await waitUntil(() => git(remote, "rev-parse", "refs/heads/main") === git(small, "rev-parse", "HEAD"), "force push with lease");
  await waitForAction(page);
  assert.equal(git(remote, "rev-parse", "refs/heads/extra"), advancedRemote, "force push must leave other branches untouched");
  await click(page, "button[title='Delete a remote branch by name']");
  assert.equal(await page.$eval(".action-dialog select", select => select.value), "origin");
  await submitActionDialog(page, { text: "extra" });
  await waitUntil(() => git(remote, "branch", "--list", "extra") === "", "remote branch deletion dialog");
  await waitForAction(page);
  git(small, "tag", "ui-remote-tag");
  await click(page, "button[title='More actions']");
  await click(page, ".push-menu button[title='Refresh']");
  await page.waitForSelector('[aria-label="Actions for ui-remote-tag"]');
  await page.evaluate(() => document.querySelector('[aria-label="Actions for ui-remote-tag"]')?.click());
  await page.evaluate(() => [...document.querySelectorAll(".ref-action-popover button")].find(button => button.textContent.includes("Push tag"))?.click());
  assert.equal(await page.$eval(".action-dialog select", select => select.value), "origin");
  await submitActionDialog(page);
  await waitUntil(() => git(remote, "tag", "--list", "ui-remote-tag") === "ui-remote-tag", "remote tag push dialog");
  await waitForAction(page);
  await page.evaluate(() => document.querySelector('[aria-label="Actions for ui-remote-tag"]')?.click());
  await page.evaluate(() => [...document.querySelectorAll(".ref-action-popover button")].find(button => button.textContent.includes("Delete remote tag"))?.click());
  await submitActionDialog(page);
  await waitUntil(() => git(remote, "tag", "--list", "ui-remote-tag") === "", "remote tag deletion dialog");
  await waitForAction(page);
  await click(page, "button[title='Search commits']");
  await page.locator(".search-box input").fill("Test UI commit");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".commits-pane .pane-heading")?.textContent.includes("SEARCH RESULTS"));
  await page.waitForFunction(() => document.querySelector(".commit-scroll")?.textContent.includes("Test UI commit") || document.querySelector(".error-bar"));
  assert.ok((await page.$eval(".commit-scroll", element => element.textContent)).includes("Test UI commit"));
  assert.equal(await page.$$(".graph-canvas").then(items => items.length), 0, "Search results must not show partial graph lanes");
  await click(page, ".search-box button");
  await page.waitForSelector(".graph-canvas");
  git(remote, "update-ref", "refs/heads/team/ui-track", git(small, "rev-parse", "HEAD"));
  git(small, "fetch", "origin");
  git(small, "remote", "set-head", "origin", "-a");
  await click(page, "button[title='More actions']");
  await click(page, ".push-menu button[title='Refresh']");
  await page.waitForSelector(".branch-chip");
  await click(page, ".branch-chip");
  await page.waitForSelector(".branch-menu-remote button[title='Create tracking branch from origin/team/ui-track']");
  assert.equal(await page.$$(".branch-menu-remote button[title='Create tracking branch from origin/HEAD']").then(items => items.length), 0, "remote HEAD alias must not appear");
  await page.locator(".branch-menu-filter").fill("TEAM/UI");
  assert.equal(await page.$$(".branch-menu-row:not(.branch-menu-remote)").then(items => items.length), 0, "filter must hide nonmatching local branches");
  assert.equal(await page.$$(".branch-menu-remote").then(items => items.length), 1, "filter must find remote branches case-insensitively");
  await click(page, ".branch-menu-remote button");
  await waitUntil(() => git(small, "branch", "--show-current") === "team/ui-track", "remote tracking checkout");
  await waitForAction(page);
  assert.equal(git(small, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"), "origin/team/ui-track");
  await page.waitForFunction(() => document.querySelector(".compare-main strong")?.textContent === "team/ui-track vs origin/main");
  assert.equal(await page.$(".compare-close"), null, "Automatic feature comparisons should stay available");
  assert.ok(await page.$(".working-row.selected"), "Automatic comparisons must preserve the selected view");
  await click(page, ".compare-main");
  await page.waitForSelector(".compare-row.selected");
  await click(page, ".branch-chip");
  await page.locator(".branch-menu-filter").fill("main");
  await click(page, ".branch-menu-row:not(.branch-menu-remote) button:first-child");
  await waitUntil(() => git(small, "branch", "--show-current") === "main", "switch back to main");
  await waitForAction(page);
  await page.waitForFunction(() => !document.querySelector(".compare-row"));
  assert.ok(await page.$(".working-row.selected"), "Returning to main should exit the automatic comparison");
  const longBranch = "feat/x-mac-warmup-gologin-driver-visibility-check";
  await click(page, ".branch-chip");
  await page.locator(".branch-menu form input").fill(longBranch);
  await click(page, ".branch-menu form button");
  await waitUntil(() => git(small, "branch", "--show-current") === longBranch, "branch creation").catch(async error => { throw new Error(`${error.message}: ${await page.$eval(".error-bar", item => item.textContent).catch(() => "no UI error")}`); });
  await page.waitForFunction(branch => document.querySelector(".branch-name")?.textContent === branch, {}, longBranch);
  assert.equal(git(small, "branch", "--show-current"), longBranch);
  await page.waitForFunction(branch => document.querySelector(".compare-main strong")?.textContent === `${branch} vs origin/main`, {}, longBranch);
  await waitForAction(page);
  await click(page, "button[title='Push']");
  await waitUntil(() => git(remote, "branch", "--list", longBranch).includes(longBranch), "new branch push");
  assert.equal(git(remote, "rev-parse", `refs/heads/${longBranch}`), git(small, "rev-parse", "HEAD"));
  await waitForAction(page);
  assert.equal(git(small, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"), `origin/${longBranch}`);
  const branchFits = () => page.$eval(".branch-chip", chip => { const name = chip.querySelector(".branch-name"); return { text: name.textContent, clipped: name.scrollWidth > name.clientWidth || name.scrollHeight > name.clientHeight, chipRight: chip.getBoundingClientRect().right, viewport: innerWidth, document: document.documentElement.scrollWidth }; });
  for (const width of [1429, 960]) {
    await page.setViewport({ width, height: 918, deviceScaleFactor: 1 });
    const layout = await branchFits();
    assert.equal(layout.text, longBranch);
    assert.equal(layout.clipped, false, `branch name must be fully visible at ${width}px`);
    assert.ok(layout.chipRight <= layout.viewport, `branch chip must fit at ${width}px`);
    assert.equal(layout.document, layout.viewport, `toolbar must not overflow at ${width}px`);
    if (width === 1429) await page.screenshot({ path: path.join(screenshots, "long-branch-desktop.png") });
  }
  await page.screenshot({ path: path.join(screenshots, "long-branch-compact.png") });
  await page.setViewport({ width: 1429, height: 918, deviceScaleFactor: 1 });
  await click(page, ".branch-chip");
  await page.evaluate(() => [...document.querySelectorAll(".branch-menu-row button")].find(button => button.textContent.trim() === "main")?.click());
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.textContent.includes("main"));
  assert.equal(git(small, "branch", "--show-current"), "main");
  await page.waitForFunction(() => !document.querySelector("button[title='Pull']")?.disabled);
  await click(page, ".branch-chip");
  await page.evaluate(branch => [...document.querySelectorAll(".branch-menu-row")].find(row => row.textContent.includes(branch))?.querySelector(".branch-delete")?.click(), longBranch);
  await submitActionDialog(page);
  await waitUntil(() => !git(small, "branch", "--list", longBranch), "branch deletion");
  await page.waitForFunction(() => !document.querySelector("button[title='Pull']")?.disabled);
  await click(page, ".working-row");
  fs.writeFileSync(path.join(small, "base.txt"), "temporary unwanted change\n");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-row")].some(row => row.textContent.includes("base.txt")), { timeout: 10000 });
  await page.evaluate(() => { const row = [...document.querySelectorAll(".file-row")].find(item => item.textContent.includes("base.txt")); if (row?.getAttribute("aria-expanded") === "false") row.click(); });
  // Discard is confirmed in place: the first click arms it, a second click within the timeout runs it.
  const discardFile = ".summary-diff-heading .row-action::-p-text(Discard)";
  await page.waitForSelector(discardFile);
  // Shorten ConfirmButton's 10 s timeout to check it disarms on its own.
  await page.evaluate(() => { const original = window.setTimeout; window.setTimeout = (handler, delay, ...rest) => { if (delay === 10_000) { window.setTimeout = original; delay = 2000; } return original(handler, delay, ...rest); }; });
  await click(page, discardFile);
  await page.waitForSelector(".summary-diff-heading .row-action.armed");
  await page.waitForFunction(() => !document.querySelector(".row-action.armed"));
  assert.notEqual(git(small, "status", "--porcelain"), "", "Timed-out Discard must not run");
  await click(page, discardFile);
  await page.waitForSelector(".summary-diff-heading .row-action.armed");
  assert.notEqual(git(small, "status", "--porcelain"), "", "First Discard click must only arm");
  await click(page, ".summary-diff-heading .row-action.armed");
  await waitUntil(() => git(small, "status", "--porcelain") === "", "discard file").catch(async error => {
    throw new Error(`${error.message}: ${await page.$eval(".error-bar", item => item.textContent).catch(() => "no UI error")}; status=${git(small, "status", "--short")}`);
  });
  await page.waitForFunction(() => !document.querySelector("button[title='Pull']")?.disabled);
  fs.writeFileSync(path.join(small, "stash.tmp"), "temporary stash\n");
  await click(page, "button[title='More actions']");
  await click(page, ".push-menu button[title='Refresh']");
  await page.waitForFunction(() => [...document.querySelectorAll(".file-row")].some(row => row.textContent.includes("stash.tmp")));
  await click(page, "button[title='Stash']");
  await page.waitForSelector(".action-dialog input");
  assert.equal(await page.$eval(".action-dialog input", input => input.value), "Work in progress");
  await submitActionDialog(page, { text: "Headless stash" });
  await waitUntil(() => git(small, "status", "--porcelain") === "", "stash").catch(async error => {
    throw new Error(`${error.message}: ${await page.$eval(".error-bar", item => item.textContent).catch(() => "no UI error")}; status=${git(small, "status", "--short")}`);
  });
  assert.match(git(small, "stash", "list", "-1"), /Headless stash/);
  await page.waitForFunction(() => [...document.querySelectorAll(".commit-subject")].some(item => item.textContent.includes("Headless stash")));
  assert.equal(await page.$$eval(".commit-subject", items => items.some(item => /^(index on|untracked files on) /i.test(item.textContent.trim()))), false, "stash helper commits must be absent from history");
  await page.waitForFunction(() => !document.querySelector("button[title='Unstash']")?.disabled);
  await selectTheme(page, "claude");
  await click(page, "button[title='Unstash']");
  await page.waitForFunction(() => document.querySelector(".stash-menu")?.textContent.includes("Headless stash"));
  await page.screenshot({ path: path.join(screenshots, "claude-unstash-menu.png") });
  await click(page, ".stash-menu-actions button:first-child");
  await waitUntil(() => fs.existsSync(path.join(small, "stash.tmp")), "stash apply file");
  assert.match(git(small, "stash", "list", "-1"), /Headless stash/, "Apply must keep the stash");
  fs.unlinkSync(path.join(small, "stash.tmp"));
  await page.waitForFunction(() => !document.querySelector("button[title='Unstash']")?.disabled);
  await click(page, "button[title='More actions']");
  await click(page, ".push-menu button[title='Refresh']");
  await click(page, "button[title='Unstash']");
  await page.waitForSelector(".stash-menu-actions button:last-child");
  await click(page, ".stash-menu-actions button:last-child");
  await waitUntil(() => fs.existsSync(path.join(small, "stash.tmp")), "unstash file");
  await waitUntil(() => git(small, "stash", "list") === "", "stash pop");
  await page.waitForFunction(() => !document.querySelector(".stash-menu"));
  assert.equal(fs.readFileSync(path.join(small, "stash.tmp"), "utf8"), "temporary stash\n");
  await page.evaluate(() => [...document.querySelectorAll(".commit-row")].find(button => button.textContent.includes("Test UI commit"))?.click());
  await page.waitForFunction(() => document.querySelector(".detail-header .commit-message")?.textContent.includes("Test UI commit"));
  await page.waitForSelector(".diff-line");
  assert.ok(await page.$eval(".details-tab:first-child", tab => tab.classList.contains("active")), "committed file must expand in Summary");
  await page.screenshot({ path: path.join(screenshots, "small-commit.png") });

  await openRepo(page, conflictRepo);
  await click(page, "button[title='More pull options']");
  assert.match(await page.$eval(".push-menu", item => item.textContent), /Pull with merge/);
  assert.match(await page.$eval(".push-menu", item => item.textContent), /Pull with rebase/);
  await click(page, ".branch-chip");
  await click(page, "button[title='Rebase main onto topic']");
  await submitActionDialog(page);
  await page.waitForFunction(() => document.querySelector(".operation-panel strong")?.textContent === "Rebase in progress");
  await page.waitForFunction(() => !document.querySelector(".operation-buttons button:last-child")?.disabled);
  assert.equal(git(conflictRepo, "status", "--porcelain").includes("UU shared.txt"), true);
  await page.screenshot({ path: path.join(screenshots, "rebase-conflict.png") });
  await click(page, ".operation-buttons button:last-child");
  await submitActionDialog(page);
  await page.waitForFunction(() => !document.querySelector(".operation-panel"));
  await waitForAction(page);
  assert.equal(git(conflictRepo, "branch", "--show-current"), "main");
  await click(page, ".branch-chip");
  await click(page, "button[title='Merge topic into main']");
  await submitActionDialog(page);
  await page.waitForFunction(() => document.querySelector(".operation-panel strong")?.textContent === "Merge in progress");
  await page.waitForFunction(() => [...document.querySelectorAll(".conflict-row button")].find(button => button.textContent === "Use ours")?.disabled === false);
  await click(page, ".conflict-row button::-p-text(Use ours)");
  await submitActionDialog(page);
  await page.waitForFunction(() => document.querySelector(".operation-panel") && !document.querySelector(".conflict-row"));
  await page.waitForFunction(() => !document.querySelector(".operation-buttons button:first-child")?.disabled);
  assert.equal(fs.readFileSync(path.join(conflictRepo, "shared.txt"), "utf8"), "main\n");
  await click(page, ".operation-buttons button:first-child");
  await page.waitForFunction(() => !document.querySelector(".operation-panel"));
  await waitForAction(page);
  assert.equal(git(conflictRepo, "rev-list", "--parents", "-n", "1", "HEAD").split(" ").length, 3);
  await click(page, ".commit-row");
  await page.waitForSelector(".commit-actions summary");
  assert.equal(await page.$(".in-app-edit-button"), null, "Committed files must not show the in-app edit control");
  await click(page, ".commit-actions summary");
  await page.evaluate(() => [...document.querySelectorAll(".commit-actions button")].find(button => button.textContent === "Create tag")?.click());
  await page.waitForSelector(".action-dialog input");
  assert.equal(await page.$eval(".action-dialog-submit", button => button.disabled), true, "Blank tag name should disable creation");
  await submitActionDialog(page, { text: "ui-test-tag" });
  await page.waitForFunction(() => document.querySelector(".commit-actions")?.textContent.includes("Delete tag ui-test-tag"));
  assert.equal(git(conflictRepo, "rev-parse", "refs/tags/ui-test-tag"), git(conflictRepo, "rev-parse", "HEAD"));
  await page.waitForFunction(() => ![...document.querySelectorAll(".commit-actions button")].find(button => button.textContent === "Delete tag ui-test-tag")?.disabled);
  await page.evaluate(() => [...document.querySelectorAll(".commit-actions button")].find(button => button.textContent === "Delete tag ui-test-tag")?.click());
  await submitActionDialog(page);
  await waitUntil(() => !git(conflictRepo, "tag", "--list", "ui-test-tag"), "delete tag");
  await waitForAction(page);
  await click(page, ".repo-tab:nth-child(2) .tab-close");

  await openRepo(page, rebaseRepo);
  await page.waitForFunction(() => document.querySelector(".compare-main strong")?.textContent === "topic vs main");
  await click(page, ".compare-main");
  await page.waitForSelector('.summary-diff-card[data-path="a.txt"] .diff-content');
  await page.screenshot({ path: path.join(screenshots, "automatic-feature-comparison.png") });
  await click(page, ".working-row");
  await click(page, ".branch-chip");
  await click(page, "button[title='Plan an interactive rebase onto main']");
  await page.waitForSelector(".rebase-modal .rebase-step:nth-child(3)");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".rebase-modal"));
  await click(page, ".branch-chip");
  await click(page, "button[title='Plan an interactive rebase onto main']");
  await page.waitForSelector(".rebase-modal .rebase-step:nth-child(3)");
  assert.match(await page.$eval(".rebase-intro", element => element.textContent), /topic onto main/);
  assert.deepEqual(await page.$$eval(".rebase-step:first-child select option", options => options.map(option => option.value)), ["pick", "reword", "edit", "squash", "fixup", "drop"]);
  await page.select(".rebase-step:first-child select", "reword");
  await page.waitForSelector("textarea[aria-label='New message for Add A']");
  await page.locator("textarea[aria-label='New message for Add A']").fill("Reworded A\n\nDetails");
  assert.equal(await page.$eval("textarea[aria-label='New message for Add A']", element => element.value), "Reworded A\n\nDetails");
  await page.select(".rebase-step:first-child select", "pick");
  await page.select(".rebase-step:first-child select", "squash");
  assert.equal(await page.$eval(".rebase-start", button => button.disabled), true);
  await page.select(".rebase-step:first-child select", "pick");
  await click(page, ".rebase-step:nth-child(2) .rebase-move button:first-child");
  assert.match(await page.$eval(".rebase-step:first-child", element => element.textContent), /Add B/);
  await page.select(".rebase-step:first-child select", "drop");
  await page.select(".rebase-step:nth-child(3) select", "fixup");
  await page.screenshot({ path: path.join(screenshots, "interactive-rebase-plan.png") });
  await click(page, ".rebase-start");
  await waitForAction(page);
  await waitUntil(() => git(rebaseRepo, "log", "--format=%s", "main..topic") === "Add A", "interactive rebase");
  assert.equal(fs.existsSync(path.join(rebaseRepo, "b.txt")), false, "dropped commit must not appear");
  assert.equal(fs.readFileSync(path.join(rebaseRepo, "c.txt"), "utf8"), "c\n", "fixup content must be kept");
  // A commit on a compared branch updates each open card in place instead of rebuilding the list.
  await page.evaluate(() => document.querySelector('.ref-action-trigger[aria-label="Actions for topic"]')?.click());
  await page.evaluate(() => [...document.querySelectorAll(".ref-action-popover button")].find(button => button.textContent.startsWith("Compare with"))?.click());
  await page.waitForSelector('.summary-diff-card[data-path="a.txt"] .diff-content');
  const cardKeptInPlace = await watchDiffInPlace(page, '.summary-diff-card[data-path="a.txt"]');
  git(rebaseRepo, "switch", "topic");
  fs.writeFileSync(path.join(rebaseRepo, "a.txt"), "a\nmore\n");
  git(rebaseRepo, "commit", "-am", "More A");
  await page.waitForFunction(() => [...document.querySelectorAll('.summary-diff-card[data-path="a.txt"] .diff-line.added .line-text')].some(text => text.textContent === "more"), { timeout: 10000 });
  assert.ok(await cardKeptInPlace(), "a branch move must update compared files in place");
  await click(page, ".repo-tab:nth-child(2) .tab-close");

  await openRepo(page, large);
  assert.equal(await page.$eval(".file-row", row => row.getAttribute("aria-expanded")), "false", "large repositories should open with stable collapsed file rows");
  const initialFileHeight = await page.$eval(".details-scroll", pane => pane.scrollHeight);
  await page.evaluate(() => { document.querySelector(".details-scroll").scrollTop = document.querySelector(".details-scroll").scrollHeight; });
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(await page.$eval(".details-scroll", pane => pane.scrollHeight), initialFileHeight, "scrolling a large collapsed file list must not change scrollbar size");
  await page.evaluate(() => { document.querySelector(".details-scroll").scrollTop = 0; });
  assert.equal(await page.$$eval(".notice-bar", items => items.length), 0, "switching repositories must clear old action notices");
  const originalLocationWidth = await page.$eval(".locations", element => element.getBoundingClientRect().width);
  const splitter = await page.$eval(".locations-splitter", element => { const bounds = element.getBoundingClientRect(); return { x: bounds.x + bounds.width / 2, y: bounds.y + 100 }; });
  await page.mouse.move(splitter.x, splitter.y);
  await page.mouse.down();
  await page.mouse.move(splitter.x + 36, splitter.y, { steps: 4 });
  await page.mouse.up();
  assert.ok((await page.$eval(".locations", element => element.getBoundingClientRect().width)) > originalLocationWidth, "locations splitter must resize the pane");
  await click(page, ".ref-section:nth-child(2) .ref-folder");
  const remoteFolders = await page.$$(".ref-section:nth-child(2) .ref-folder");
  await remoteFolders[remoteFolders.length - 1].click();
  const before = await metrics(page);
  console.log("Large layout", JSON.stringify(before));
  assert.equal(before.footer.bottom, before.viewport, "footer must stay at bottom");
  assert.ok(before.listScrollHeight > before.listClientHeight, "locations must scroll internally");
  assert.equal(before.documentScrollHeight, before.viewport, "document must not overflow");
  await page.screenshot({ path: path.join(screenshots, "large-summary.png") });
  const start = Date.now();
  await click(page, ".file-row");
  await page.waitForSelector(".diff-line");
  const fileClickMs = Date.now() - start;
  const after = await metrics(page);
  assert.equal(after.footer.bottom, after.viewport, "file diff must not move footer");
  await page.screenshot({ path: path.join(screenshots, "large-diff.png") });
  assert.equal(await page.$eval(".files-disclosure", button => button.getAttribute("aria-expanded")), "false", "large diffs must start with files collapsed");
  const allStart = Date.now();
  await click(page, ".files-disclosure");
  const allClickMs = Date.now() - allStart;
  assert.equal(await page.$$(".details-tab").then(tabs => tabs.length), 1, "Summary and All Changes must share one tab");
  await page.waitForFunction(() => document.querySelectorAll(".all-diff-card .diff-content").length > 0);
  await page.evaluate(() => { const pane = document.querySelector(".details-scroll"); pane.scrollTop = pane.scrollHeight; });
  await page.waitForFunction(() => [...document.querySelectorAll(".all-diff-card")].at(-1)?.querySelector(".diff-content"));
  await page.evaluate(() => { document.querySelector(".details-scroll").scrollTop = 0; });
  await page.screenshot({ path: path.join(screenshots, "large-merged-changes.png") });
  for (const selectedTheme of ["vscode", "sublime", "antigravity", "claude"]) {
    await selectTheme(page, selectedTheme);
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), selectedTheme);
  }
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "claude");
  await page.screenshot({ path: path.join(screenshots, "claude-theme.png") });
  await click(page, "button.layout-toggle");
  await page.setViewport({ width: 960, height: 600, deviceScaleFactor: 1 });
  const compactWidth = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth, footerBottom: document.querySelector(".statusbar").getBoundingClientRect().bottom, detailsHeight: document.querySelector(".details-pane").getBoundingClientRect().height }));
  assert.equal(compactWidth.document, compactWidth.viewport, "minimum-size layout must not overflow horizontally");
  assert.equal(compactWidth.footerBottom, 600, "minimum-size footer must stay visible");
  assert.ok(compactWidth.detailsHeight >= 200, "minimum-size details pane must remain usable");
  await page.screenshot({ path: path.join(screenshots, "compact-layout.png") });
  await page.setViewport({ width: 1429, height: 918, deviceScaleFactor: 1 });
  await click(page, "button[title='Toggle locations']");
  assert.equal(await page.$$eval(".locations", items => items.length), 0);
  await click(page, "button[title='Toggle locations']");
  assert.equal(await page.$$eval(".locations", items => items.length), 1);
  assert.equal((await metrics(page)).footer.bottom, 918);
  const bottomWidth = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth, commits: document.querySelector(".commits-pane").getBoundingClientRect().right }));
  assert.equal(bottomWidth.document, bottomWidth.viewport, "bottom layout must not overflow horizontally");
  assert.ok(bottomWidth.commits <= bottomWidth.viewport, "history pane must fit viewport");
  await page.screenshot({ path: path.join(screenshots, "bottom-layout.png") });
  await click(page, "button.layout-toggle");
  await click(page, ".repo-tab:first-child .tab-main");
  assert.ok((await page.$eval(".statusbar", element => element.textContent)).includes(small));
  await click(page, ".repo-tab:nth-child(2) .tab-main");
  assert.ok((await page.$eval(".statusbar", element => element.textContent)).includes(large));
  await click(page, ".repo-tab:first-child .tab-close");
  assert.equal(await page.$$eval(".repo-tab", tabs => tabs.length), 1);
  await openRepo(page, lineRepo);
  await click(page, ".summary-open-tab");
  await page.waitForSelector("button.line-number.selectable");
  // A change on disk (e.g. by an AI agent) updates the open file tab in place: no "Loading diff…" blank, no remount.
  const linesFile = path.join(lineRepo, "lines.txt");
  const linesBefore = fs.readFileSync(linesFile, "utf8");
  const fileKeptInPlace = await watchDiffInPlace(page, ".details-scroll");
  fs.writeFileSync(linesFile, linesBefore.replace("line 28\n", "AI 28\n"));
  await page.waitForFunction(() => [...document.querySelectorAll(".diff-line.added .line-text")].some(text => text.textContent === "AI 28"), { timeout: 10000 });
  assert.ok(await fileKeptInPlace(), "a file changed on disk must update the open diff in place");
  await selectFileView(page, "History");
  await page.waitForSelector(".file-history-row");
  assert.match(await page.$eval(".file-history-row", row => row.textContent), /Initial lines/);
  const diffsBefore = diffRequests;
  fs.writeFileSync(linesFile, linesBefore);
  await waitUntil(() => diffRequests > diffsBefore, "reload of the file changed back");
  assert.equal(await page.$eval(".file-view-switch button.active", button => button.textContent.trim()), "History", "a file change must not leave History");
  await selectFileView(page, "Blame");
  await page.waitForSelector(".blame-row");
  assert.equal(await page.$eval(".blame-row .blame-content", code => code.textContent), "line 1");
  assert.equal(await page.$$eval(".blame-row", rows => rows.length), 30);
  await selectFileView(page, "Diff");
  await page.waitForSelector("button.line-number.selectable");
  await page.waitForFunction(() => ![...document.querySelectorAll(".diff-line .line-text")].some(text => text.textContent === "AI 28"));
  await click(page, ".details-tab:first-child");
  await page.evaluate(() => [...document.querySelectorAll(".files-heading button")].find(button => button.textContent === "Browse files")?.click());
  await page.waitForSelector(".file-finder-modal");
  await page.locator(".file-finder-modal input").fill("lines.txt");
  await page.waitForSelector(".file-finder-list button");
  await click(page, ".file-finder-list button");
  await page.waitForSelector(".file-history-row");
  assert.equal(await page.$eval(".diff-heading-target", target => target.textContent), "TRACKED");
  await click(page, ".details-tab:first-child");
  await click(page, ".summary-open-tab");
  await page.waitForSelector("button.line-number.selectable");
  assert.ok(await page.$eval(".file-tab", tab => tab.classList.contains("active")), "the open-tab button must show the dedicated file tab");
  assert.equal(await page.$eval(".diff-content", element => Number.parseFloat(getComputedStyle(element).fontSize)), await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--code-size"))), "diff code must use the configured font size");
  const gutterNumbers = await page.evaluate(() => {
    const values = ["diff --git a/lines.txt b/lines.txt", " line 1", "-line 3", "+NEW 3", " line 4", "-line 25", "+NEW 25"];
    return values.map(value => {
      const row = [...document.querySelectorAll(".diff-line")].find(item => item.dataset.copyPrefix === (value.startsWith("diff --git") ? "" : value[0]) && item.querySelector(".line-text")?.textContent === (value.startsWith("diff --git") ? value : value.slice(1)));
      return [row?.querySelector(".old-line")?.textContent ?? null, row?.querySelector(".new-line")?.textContent ?? null];
    });
  });
  assert.deepEqual(gutterNumbers, [["", ""], ["1", "1"], ["3", ""], ["", "3"], ["4", "4"], ["25", ""], ["", "25"]], "diff gutter must show old and new file line numbers");
  const dragLines = await page.evaluate(() => ["-line 3", "+NEW 3"].map(value => {
    const rect = [...document.querySelectorAll(".diff-line")].find(row => row.dataset.copyPrefix === value[0] && row.querySelector(".line-text")?.textContent === value.slice(1))?.querySelector("button.line-number")?.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }));
  await page.mouse.move(dragLines[0].x, dragLines[0].y);
  await page.mouse.down();
  await page.mouse.move(dragLines[1].x, dragLines[1].y, { steps: 4 });
  await page.mouse.up();
  assert.match(await page.$eval(".line-selection-toolbar", element => element.textContent), /2 lines selected/);
  assert.equal(await page.$eval(".line-selection-toolbar", element => element.dataset.mode), "lines");
  await clickChangedLine(page, "-line 3");
  await clickChangedLine(page, "+NEW 3");
  assert.equal(await page.$eval(".line-selection-toolbar", element => element.dataset.mode), "hunk", "clicking selected line numbers again must return to hunk mode");
  await page.screenshot({ path: path.join(screenshots, "hunk-mode.png") });
  await clickChangedLine(page, "-line 3");
  await clickChangedLine(page, "+NEW 25");
  assert.match(await page.$eval(".line-selection-toolbar", element => element.textContent), /2 lines selected/, "multiple lines should select without Shift");
  await clickChangedLine(page, "+NEW 25");
  await clickChangedLine(page, "-line 3");
  assert.equal(await page.$eval(".line-selection-toolbar", element => element.dataset.mode), "hunk");
  await clickChangedLine(page, "+NEW 3");
  await page.waitForFunction(() => document.querySelector(".line-selection-toolbar")?.textContent.includes("1 line selected"));
  await page.screenshot({ path: path.join(screenshots, "selected-diff-line.png") });
  await click(page, ".stage-lines");
  await waitUntil(() => git(lineRepo, "diff", "--cached").includes("+NEW 3"), "single line staging");
  assert.ok(!git(lineRepo, "diff", "--cached").includes("-line 3"), "adjacent deleted line must remain unstaged");
  assert.ok(!git(lineRepo, "diff", "--cached").includes("NEW 25"), "other hunk must remain unstaged");
  await waitForAction(page);
  await openSummaryFile(page, "lines.txt", "UNSTAGED");
  await page.waitForSelector("button.line-number.selectable");
  await clickChangedLine(page, "-line 25");
  await clickChangedLine(page, "+NEW 25", true);
  assert.match(await page.$eval(".line-selection-toolbar", element => element.textContent), /2 lines selected/);
  await click(page, ".stage-lines");
  await waitUntil(() => git(lineRepo, "diff", "--cached").includes("+NEW 25"), "range line staging");
  assert.ok(git(lineRepo, "diff", "--cached").includes("-line 25"), "selected deletion must stage with selected addition");
  await waitForAction(page);
  await openSummaryFile(page, "lines.txt", "UNSTAGED");
  await page.waitForSelector("button.line-number.selectable");
  await clickChangedLine(page, "+++prefixed");
  await click(page, ".stage-lines");
  await waitUntil(() => git(lineRepo, "diff", "--cached").includes("+++prefixed"), "stage prefixed source line");
  assert.ok(!git(lineRepo, "diff", "--cached").includes("-line 15"), "unselected replacement line must remain unstaged");
  await waitForAction(page);
  await openSummaryFile(page, "lines.txt", "STAGED");
  await page.waitForFunction(() => document.querySelector(".diff-heading-target")?.textContent === "STAGED" && [...document.querySelectorAll(".diff-content .diff-line.added")].some(row => row.querySelector(".line-text")?.textContent === "NEW 3"), { timeout: 8000 }).catch(async error => {
    const ui = await page.evaluate(() => ({ target: document.querySelector(".diff-heading-target")?.textContent, rows: [...document.querySelectorAll(".diff-content .diff-line")].map(row => [row.className, row.dataset.copyPrefix, row.querySelector(".line-text")?.textContent]).slice(0, 30), cards: [...document.querySelectorAll(".summary-diff-card")].map(card => [card.querySelector(".file-path")?.textContent, card.querySelector(".file-tag")?.textContent]), error: document.querySelector(".error-bar")?.textContent }));
    throw new Error(`${error.message}: ui=${JSON.stringify(ui)} cached=${git(lineRepo, "diff", "--cached", "--", "lines.txt")}`);
  });
  await clickChangedLine(page, "+NEW 3");
  assert.match(await page.$eval(".line-selection-toolbar .stage-lines", button => button.textContent), /Unstage Lines/);
  await click(page, ".stage-lines");
  await waitUntil(() => !git(lineRepo, "diff", "--cached").includes("+NEW 3"), "line unstaging");
  await waitForAction(page);
  await openSummaryFile(page, "lines.txt", "UNSTAGED");
  await page.waitForFunction(() => document.querySelector(".diff-heading-target")?.textContent === "UNSTAGED" && [...document.querySelectorAll(".diff-content .diff-line.added")].some(row => row.querySelector(".line-text")?.textContent === "NEW 3"));
  await clickChangedLine(page, "+NEW 3");
  await click(page, ".discard-selection");
  assert.ok(await page.$(".discard-selection.armed"), "First Discard Lines click must arm the button");
  await clickChangedLine(page, "+NEW 3");
  assert.equal(await page.$(".discard-selection.armed"), null, "Changing the selection must disarm Discard");
  await clickChangedLine(page, "+NEW 3");
  await click(page, ".discard-selection");
  assert.ok(fs.readFileSync(path.join(lineRepo, "lines.txt"), "utf8").includes("NEW 3"), "First Discard Lines click must only arm");
  await click(page, ".discard-selection");
  await waitUntil(() => !fs.readFileSync(path.join(lineRepo, "lines.txt"), "utf8").includes("NEW 3"), "discard selected line");
  await waitForAction(page);
  await page.evaluate(() => [...document.querySelectorAll(".diff-line")].find(row => row.dataset.copyPrefix === "-" && row.querySelector(".line-text")?.textContent === "line 15")?.querySelector(".line-text")?.click());
  assert.equal(await page.$eval(".line-selection-toolbar", element => element.dataset.mode), "hunk");
  assert.match(await page.$eval(".line-selection-toolbar", element => element.textContent), /Hunk 2 of \d+/);
  await click(page, ".discard-selection");
  await click(page, ".discard-selection");
  await waitUntil(() => !git(lineRepo, "diff", "--", "lines.txt").includes("-line 15"), "discard selected hunk");
  await waitForAction(page);
  let releaseSnapshots;
  snapshotGate = { paths: [], promise: new Promise(resolve => { releaseSnapshots = resolve; }) };
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".repo-startup");
  assert.equal(await page.$$eval(".repo-tab", items => items.length), 2, "all saved tabs must appear before snapshots finish");
  assert.equal(await page.$$eval(".welcome", items => items.length), 0, "saved repositories must bypass the first-run welcome screen");
  assert.match(await page.$eval(".repo-tab.active .tab-main", item => item.textContent), /lines/, "the last selected tab must be active immediately");
  await waitUntil(() => snapshotGate.paths.includes(large) && snapshotGate.paths.includes(lineRepo), "parallel restoration of both repositories");
  await page.screenshot({ path: path.join(screenshots, "restored-tabs-loading.png") });
  releaseSnapshots();
  snapshotGate = null;
  await page.waitForFunction(value => document.querySelector(".workspace") && document.querySelector(".statusbar")?.textContent.includes(value), {}, lineRepo);
  await page.waitForFunction(() => !document.querySelector(".repo-tab.loading"));
  assert.equal(await page.$$eval(".repo-tab", items => items.length), 2);
  assert.equal(await page.$$eval(".repo-tab.unavailable", items => items.length), 0);
  await page.screenshot({ path: path.join(screenshots, "restored-tabs-loaded.png") });
  const realPath = process.env.GITFERRY_REAL_REPO;
  let realRepo;
  if (realPath) {
    await openRepo(page, realPath);
    const realStart = Date.now();
    await click(page, ".commit-row");
    await page.waitForSelector(".detail-header .commit-message");
    await page.waitForSelector(".file-row");
    const commitMs = Date.now() - realStart;
    const diffStart = Date.now();
    await click(page, ".file-row");
    await click(page, ".file-row");
    await page.waitForSelector(".diff-line");
    const diffMs = Date.now() - diffStart;
    const stateStart = Date.now();
    await bridge("repo_state", { path: realPath });
    const stateMs = Date.now() - stateStart;
    realRepo = { commitMs, diffMs, stateMs, layout: await metrics(page) };
    await page.screenshot({ path: path.join(screenshots, "real-commit-diff.png") });
  }
  assert.deepEqual(pageErrors, [], "browser must have no uncaught errors");
  assert.deepEqual(invalidRevisionDiffs, [], "switching views must not request a commit from another repository");
  console.log(JSON.stringify({ screenshots, fileClickMs, allClickMs, before, after, bottomWidth, compactWidth, realRepo, pageErrors }, null, 2));
}

main().catch(async error => {
  console.error(error);
  if (process.env.GITHUB_ACTIONS === "true") {
    const message = String(error.stack ?? error).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
    console.log(`::error title=Browser regression::${message}`);
  }
  console.error(JSON.stringify({ sandbox, recentActions: actionRequests.slice(-10) }, null, 2));
  const pages = await browser?.pages();
  await pages?.at(-1)?.screenshot({ path: path.join(screenshots, "failure.png") }).catch(() => {});
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close();
  if (vite) vite.kill();
  if (agent) agent.kill();
  // Keep screenshots for inspection; remove only the disposable repositories.
  for (const name of ["reading-position", "test-expansion", "find-in-view", "file-links-topic", "file-links", "comparison-notes", "message-edit", "status-other", "harbor", "harbor-ui", "mcp-topic", "mcp", "small", "large", "lines", "whitespace", "conflicts", "rebase-plan", "other", "remote.git", "editor-loading", "comparison-base"]) {
    const target = path.resolve(sandbox, name);
    if (path.dirname(target) !== path.resolve(sandbox)) throw new Error("Unexpected test cleanup path");
    if (fs.existsSync(target)) {
      try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
      catch (error) { console.error(`Could not remove disposable ${name}: ${error.message}`); }
    }
  }
});
