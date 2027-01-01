// Focused browser coverage for repository/worktree presentation and session migration.
// Real Git metadata is covered by agent/tests/worktrees.rs; this bridge supplies fixed snapshots.
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const puppeteer = require("puppeteer-core");
const { repositoryKey } = require("../src/mcpNavigation.ts");

function assertUncached(metadata, path) {
  const key = repositoryKey(path);
  assert.ok(!Object.hasOwn(metadata, key), `Unexpected cached checkout ${path}`);
  assert.ok(!Object.values(metadata).some(repo => repo.worktrees.some(tree => repositoryKey(tree.path) === key)), `Unexpected cached worktree ${path}`);
}

const primary = "C:/repos/app", topic = "C:/trees/topic", unopened = "C:/trees/unopened", independent = "C:/elsewhere/app";
const worktrees = [primary, topic, unopened].map((path, index) => ({ path, branch: ["main", "topic", "unopened"][index], head: "1".repeat(40), bare: false, prunable: false, createdAt: (index + 1) * 100 }));
worktrees[2].branch = "Detached HEAD";
worktrees[1].mergedInto = "origin/main";
const independentTrees = [{ ...worktrees[0], path: independent, branch: "independent" }];
const snapshots = [];
const historyCommit = (hash, subject) => ({ hash, subject, author: "Test", parents: [], timestamp: 0, decorations: [] });
const branchHistoryReads = [];
let showBranchHistoryFixture = true;
let topicStatus = [];
let omitTopicFromSiblings = false;
let topicDiffGate = null;
const transientIndex = [];
const baselineLabels = new Map([["1", "topic"], ["2", "topic-next"], ["3", "topic-latest"], ["4", "topic-latest"], ["5", "topic-before-switch"], ["6", "topic-after-switch"]]);
const patchContext = Array.from({ length: 300 }, (_, index) => ` unchanged line ${index}\n`).join("");
const snapshot = repo => {
  const other = independentTrees.find(tree => tree.path === repo);
  const tree = other ?? worktrees.find(tree => tree.path === repo);
  const listed = other ? independentTrees
    : repo !== topic && omitTopicFromSiblings ? worktrees.filter(tree => tree.path !== topic) : worktrees;
  return { path: repo, name: repo.split("/").pop(), repositoryName: "app", branch: tree?.branch ?? "independent", commonGitDir: other ? `${independent}/.git` : `${primary}/.git`, worktrees: listed, head: tree?.head ?? "1".repeat(40), status: statusByPath.get(repo) ?? (repo === topic ? topicStatus : []), refs: [], remotes: [], commits: [], hasMore: false };
};
let vite, browser;
let releaseSnapshots = null;
const removals = [];
let partialCleanup = false;
let pendingRemoval = null;
const missingPaths = new Set(), deniedPaths = new Set();
const statusByPath = new Map();
const checkouts = [];
let showBranchRefs = false;
let showSidebarRefs = true;
let showMaster = false;
let failNextSnapshot = null;
let enclosingCheckout = null;
let staleBranchPath = null;

async function main() {
  const app = path.resolve(__dirname, "..");
  vite = spawn(process.execPath, [path.join(app, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", "1424"], { cwd: app, stdio: "ignore", windowsHide: true });
  const url = "http://127.0.0.1:1424";
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if ((await fetch(url)).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1200, height: 850 });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.exposeFunction("__testInvoke", async (command, args) => {
    if (command === "take_file_links") return { links: [], dropped: 0 };
    if (command === "suggest_worktree_path") {
      assert.deepEqual(args, { path: primary, branch: "master" });
      return "C:/repos/app-master-2";
    }
    if (["repo_snapshot", "repo_state", "repo_action"].includes(command)) {
      if (missingPaths.has(args.path)) throw new Error("Cannot open repository path: The system cannot find the file specified. (os error 2)");
      if (deniedPaths.has(args.path)) throw new Error("Cannot open repository path: Permission denied (os error 13)");
    }
    if (command === "repo_action" && args.operation.kind === "checkout") {
      checkouts.push(args);
      return "";
    }
    if (command === "repo_action" && args.operation.kind === "add_worktree") {
      const { path, branch } = args.operation.value;
      assert.equal(args.path, primary);
      assert.equal(branch, "master");
      worktrees.push({ ...worktrees[0], path, branch });
      return "";
    }
    if (command === "repo_action" && ["remove_worktree", "forget_worktree"].includes(args.operation.kind)) {
      assert.equal(args.operation.value.confirmed, true);
      assert.equal(args.operation.value.expected_head, "1".repeat(40));
      assert.notEqual(args.operation.value.path, primary);
      if (pendingRemoval) await pendingRemoval;
      removals.push(args.operation.value.path);
      worktrees.splice(worktrees.findIndex(tree => tree.path === args.operation.value.path), 1);
      if (partialCleanup) throw new Error("Worktree removed from Git, but folder cleanup failed: held file");
      return "";
    }
    if (command === "repo_snapshot") {
      snapshots.push(args.path);
      if (releaseSnapshots) await releaseSnapshots.promise;
      if (failNextSnapshot === args.path) { failNextSnapshot = null; throw new Error("Cannot open repository path: The system cannot find the file specified. (os error 2)"); }
      if (args.path === enclosingCheckout) {
        const parent = path.posix.dirname(args.path);
        return { ...snapshot(independent), path: parent, commonGitDir: parent + "/.git", worktrees: [{ ...independentTrees[0], path: parent }] };
      }
      const result = snapshot(args.path);
      if (staleBranchPath === args.path) {
        staleBranchPath = null;
        result.branch = "before-switch";
      }
      if (showSidebarRefs) result.refs = [
        { name: "feature/nested/topic", kind: "branch", target: "1".repeat(40), isHead: true },
        { name: "feature/other", kind: "branch", target: "1".repeat(40), isHead: false },
        ...["remote", "tag", "stash", "submodule"].map(kind => ({ name: kind === "remote" ? "origin/main" : "entry", kind, target: "1".repeat(40), isHead: false })),
      ];
      if (showBranchRefs) result.refs = [{ name: worktrees[0].branch, kind: "branch", target: worktrees[0].head, isHead: result.branch === worktrees[0].branch }];
      if (showMaster) result.refs.push({ name: "master", kind: "branch", target: result.head, isHead: result.branch === "master" });
      if (args.path === topic && showBranchHistoryFixture) {
        result.refs = result.refs.map(ref => ref.name === "origin/main" ? { ...ref, target: "2".repeat(40) } : ref);
        result.commits = [historyCommit("a".repeat(40), "Combined history")];
      }
      return result;
    }
    if (command === "repo_branch_history") {
      branchHistoryReads.push(args);
      if (args.offset === 0) return {
        commits: Array.from({ length: 24 }, (_, index) => historyCommit(index.toString(16).padStart(40, "0"), `Branch commit ${index + 1}`)),
        hasMore: true,
      };
      return { commits: [historyCommit("b".repeat(40), "Oldest branch commit")], hasMore: false };
    }
    if (command === "repo_state") {
      if (![...independentTrees, ...worktrees].some(tree => tree.path === args.path)) throw new Error("fatal: not a git repository");
      return snapshot(args.path);
    }
    if (command === "repo_watch") return new Promise(() => {});
    if (command === "repo_notes" || command === "repo_read_notes") return { content: "" };
    if (command === "ssh_current_prompt") return null;
    if (command === "repo_read_file") return { content: "original\n" };
    if (command === "repo_diff") {
      if (args.file === "branch-baseline.txt") {
        const checkout = worktrees.find(tree => tree.path === args.path);
        if (args.path === topic && topicDiffGate) {
          topicDiffGate.started = true;
          await topicDiffGate.promise;
        }
        const indexRevision = args.path === topic && transientIndex.length ? transientIndex.shift() : statusByPath.get(args.path)?.[0]?.indexRevision;
        if (!indexRevision) return { text: "", truncated: false };
        const baseline = args.path === topic && args.target.startsWith("staged:") ? baselineLabels.get(args.target["staged:".length]) : checkout.branch;
        return { text: `diff --git a/branch-baseline.txt b/branch-baseline.txt\n--- a/branch-baseline.txt\n+++ b/branch-baseline.txt\n@@ -1,301 +1,301 @@\n-${baseline} base\n+shared staged content ${indexRevision?.[0]}\n${patchContext}`, indexRevision, truncated: false };
      }
      return { text: statusByPath.has(args.path) ? "diff --git a/draft.txt b/draft.txt\n--- a/draft.txt\n+++ b/draft.txt\n@@ -1 +1 @@\n-before\n+original\n" : "", truncated: false };
    }
    return null;
  });
  await page.evaluateOnNewDocument(({ primary, topic, unopened, independent }) => {
    window.isTauri = true;
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => { window.__copiedText = text; } } });
    window.__callbacks = new Map(); window.__events = {}; window.__nextCallback = 0;
    window.__mcpWaiters = new Map();
    window.__stateChecks = [];
    window.__restored = [];
    const deleted = JSON.parse(sessionStorage.getItem("deletedOnReload") ?? "[]");
    sessionStorage.removeItem("deletedOnReload");
    const failures = deleted.map(() => Promise.withResolvers());
    let nextFailure = 0;
    window.__hold = JSON.parse(sessionStorage.getItem("holdOnReload"));
    sessionStorage.removeItem("holdOnReload");
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: callback => { const id = ++window.__nextCallback; window.__callbacks.set(id, callback); return id; },
      unregisterCallback: () => {},
      invoke: async (command, args) => {
        if (command === "plugin:event|listen") { window.__events[args.event] = window.__callbacks.get(args.handler); return args.handler; }
        if (command === "mcp_request_active") return window.__mcpWaiters.has(args.id);
        if (command === "mcp_reply") { window.__mcpWaiters.get(args.id)?.(args); window.__mcpWaiters.delete(args.id); return; }
        if (command === "repo_state") window.__stateChecks.push(args.path);
        if (command === "repo_snapshot" && args.restoring && deleted.includes(args.path)) return failures[deleted.indexOf(args.path)].promise;
        let hold = window.__hold;
        while (hold && (hold.started || hold.command !== command || hold.path !== args.path)) hold = hold.previous;
        const failure = command === "repo_state" && args.path === deleted[0] ? failures[nextFailure++] : undefined;
        if (hold || failure) {
          if (hold) hold.started = true;
          try { return await window.__testInvoke(command, args); }
          finally {
            if (hold) await new Promise(resolve => { hold.release = resolve; });
            failure?.reject(new Error("not a git repository"));
          }
        }
        const result = await window.__testInvoke(command, args);
        if (command === "repo_snapshot" && args.restoring) window.__restored.push(args.path);
        return result;
      },
    };
    if (!localStorage.getItem("worktree-test-initialized")) {
      localStorage.setItem("gitferry.openTabs", JSON.stringify([primary, independent, topic]));
      localStorage.setItem("gitferry.activeTab", topic);
      localStorage.setItem("gitferry.worktreeOrder", JSON.stringify({ [`${primary}/.git`.toLowerCase()]: [primary, topic, unopened] }));
      localStorage.setItem("worktree-test-initialized", "true");
    }
  }, { primary, topic, unopened, independent });
  await page.goto(url);
  const holdReply = (command, path, onReload = false) => page.evaluate((command, path, onReload) => {
    if (onReload) sessionStorage.setItem("holdOnReload", JSON.stringify({ command, path, previous: JSON.parse(sessionStorage.getItem("holdOnReload")) }));
    else window.__hold = { command, path, previous: window.__hold };
  }, command, path, onReload);
  const waitHeld = () => page.waitForFunction(() => Boolean(window.__hold?.release));
  const releasePrevious = (depth = 1) => page.evaluate(depth => {
    let parent = window.__hold;
    for (let i = 1; i < depth; i++) parent = parent.previous;
    parent.previous.release();
    parent.previous = parent.previous.previous;
  }, depth);
  const releaseReply = () => page.evaluate(() => {
    window.__hold.release();
    window.__hold = window.__hold.previous;
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
  });
  const refresh = () => page.evaluate(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", ctrlKey: true })));
  const restoreDeleted = (paths, deferFailure = true) => page.evaluate((key, paths, deferFailure) => {
    const metadata = JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"));
    const open = JSON.parse(localStorage.getItem("gitferry.openTabs"));
    for (const path of paths) metadata[path.toLowerCase()] = metadata[key];
    localStorage.setItem("gitferry.worktreeMetadata", JSON.stringify(metadata));
    localStorage.setItem("gitferry.openTabs", JSON.stringify([...open, ...paths]));
    if (deferFailure) sessionStorage.setItem("deletedOnReload", JSON.stringify(paths));
  }, repositoryKey(primary), paths, deferFailure);
  await page.waitForFunction(() => document.querySelectorAll(".repo-tab").length === 2 && document.querySelectorAll(".worktree-tab").length === 3);
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), topic);
  assert.deepEqual(await page.$$eval(".repo-tab .tab-name", spans => spans.map(span => span.textContent)), ["app", "app"]);
  assert.deepEqual(await page.$$eval(".worktree-tab", buttons => buttons.map(button => button.textContent.trim())), ["main", "unopened (detached)", "topic"], "Branches use branch labels; detached checkouts use their folder name");
  const branchFilter = ".branch-history-toggle";
  await page.waitForFunction(() => document.querySelector(".commit-row")?.textContent.includes("Combined history"));
  await page.locator(branchFilter).click();
  await page.waitForFunction(() => document.querySelector(".commits-pane .heading-count")?.textContent === "24+");
  assert.equal(await page.$eval(branchFilter, button => button.getAttribute("aria-pressed")), "true");
  assert.match(await page.$eval(".commit-row", row => row.textContent), /Branch commit 1/);
  assert.deepEqual(branchHistoryReads[0], { path: topic, base: "2".repeat(40), head: "1".repeat(40), offset: 0 });
  await page.evaluate(() => {
    const pane = document.querySelector(".commit-scroll");
    pane.scrollTop = pane.scrollHeight;
  });
  await page.waitForFunction(() => document.querySelector(".commits-pane .heading-count")?.textContent === "25");
  assert.equal(branchHistoryReads.at(-1).offset, 24);
  await page.locator(branchFilter).click();
  await page.waitForFunction(() => document.querySelector(".commit-row")?.textContent.includes("Combined history"));
  await holdReply("repo_branch_history", topic);
  await page.locator(branchFilter).click();
  await waitHeld();
  await page.locator(branchFilter).click();
  await releaseReply();
  assert.match(await page.$eval(".commit-row", row => row.textContent), /Combined history/);
  showBranchHistoryFixture = false;
  await refresh();

  // Sidebar disclosure clicks must hide descendants, preserve explicit choices even for
  // HEAD folders, and share those choices across repositories and application restarts.
  const branchSection = '.ref-section[data-kind="branch"]';
  const sectionToggle = kind => `.ref-section[data-kind="${kind}"] .ref-section-toggle`;
  const featureFolder = `${branchSection} > .ref-folder`;
  const nestedFolder = `${branchSection} .ref-folder:nth-of-type(2)`;
  await page.waitForSelector(`${branchSection} .ref-item[title="feature/nested/topic"]`);
  await page.locator(`${nestedFolder} .chevron-icon`).click();
  assert.equal(await page.$(`${branchSection} .ref-item[title="feature/nested/topic"]`), null);
  await page.locator(`${featureFolder} .chevron-icon`).click();
  assert.equal(await page.$$eval(`${branchSection} .ref-folder`, nodes => nodes.length), 1);
  // Every section, including otherwise-disabled submodule leaves, can be collapsed.
  for (const kind of ["branch", "remote", "tag", "stash", "submodule"]) {
    await page.locator(`${sectionToggle(kind)} .chevron-icon`).click();
    assert.equal(await page.$eval(sectionToggle(kind), button => button.getAttribute("aria-expanded")), "false");
    assert.equal(await page.$$eval(`.ref-section[data-kind="${kind}"] .ref-item, .ref-section[data-kind="${kind}"] .ref-folder`, nodes => nodes.length), 0);
  }
  const expansion = await page.evaluate(() => localStorage.getItem("gitferry.refExpansion"));
  await page.locator(".repo-tab:nth-child(2) .tab-main").click();
  await page.waitForFunction(() => localStorage.getItem("gitferry.activeTab") === "C:/elsewhere/app" && !document.querySelector(".repo-startup"));
  assert.equal(await page.$eval(sectionToggle("branch"), button => button.getAttribute("aria-expanded")), "false", "Sections use application-wide preferences");
  await page.reload();
  await page.waitForSelector(sectionToggle("branch"));
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.refExpansion")), expansion, "Restart preserves section and folder choices");
  // Keyboard activation works, and reopening a section retains its nested folder state.
  await page.focus(sectionToggle("branch"));
  await page.keyboard.press("Enter");
  await page.waitForSelector(featureFolder);
  assert.equal(await page.$eval(featureFolder, button => button.getAttribute("aria-expanded")), "false");
  await page.locator(featureFolder).click();
  assert.equal(await page.$eval(nestedFolder, button => button.getAttribute("aria-expanded")), "false", "Closing a HEAD folder must override automatic expansion");
  await page.locator(nestedFolder).click();
  await page.waitForSelector(`${branchSection} .ref-item[title="feature/nested/topic"]`);
  await page.focus(sectionToggle("branch"));
  await page.keyboard.press("Space");
  await page.waitForFunction(() => document.querySelector('.ref-section[data-kind="branch"] .ref-section-toggle')?.getAttribute("aria-expanded") === "false");
  assert.deepEqual(checkouts, [], "Disclosure actions never check out a branch");
  await page.locator(".repo-tab:first-child .tab-main").click();
  await page.waitForFunction(() => document.querySelector(".worktree-tab.active")?.title === "C:/trees/topic");
  assert.equal(await page.$eval(sectionToggle("branch"), button => button.getAttribute("aria-expanded")), "false");

  omitTopicFromSiblings = true;
  const sameStagedFile = [{ path: "branch-baseline.txt", index: "M", worktree: " ", indexRevision: "4".repeat(40) }];
  statusByPath.set(primary, sameStagedFile);
  statusByPath.set(topic, sameStagedFile);
  await page.reload();
  const waitDiff = text => page.waitForFunction(value => document.querySelector(".details-pane .diff-content")?.textContent.includes(value), {}, text);
  await waitDiff("topic base");
  await page.waitForFunction(() => !document.querySelector(".repo-tab.loading"));
  await page.locator(".repo-tab:nth-child(2) .tab-main").click();
  await page.waitForFunction(path => localStorage.getItem("gitferry.activeTab") === path, {}, independent);
  assert.equal(await page.$eval(".repo-tab:first-child .tab-main", tab => tab.title), "app · topic");
  await page.locator(".repo-tab:first-child .tab-main").click();
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.activeTab")), topic, "A group tab opens the checkout it advertised even if the primary listing is stale");
  await waitDiff("topic base");
  await page.locator(`.worktree-tab[title='${primary}']`).click();
  await waitDiff("main base");
  omitTopicFromSiblings = false;
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForSelector(`.worktree-tab[title='${topic}']`);
  const topicTree = worktrees.find(tree => tree.path === topic);
  // A refreshed listing can reveal a branch switch before the inactive tab's snapshot catches up.
  topicTree.branch = "renamed";
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelector('.worktree-tab[title="C:/trees/topic"] .worktree-name')?.textContent === "renamed");
  await holdReply("repo_snapshot", topic);
  await page.locator(`.worktree-tab[title='${topic}']`).click();
  await waitHeld();
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), primary, "Keep the current checkout visible until the changed tab is ready");
  topicTree.branch = "renamed-again";
  await page.locator(`.worktree-tab[title='${topic}']`).click();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "renamed-again");
  await releaseReply();
  assert.equal(await page.$eval(".branch-chip", chip => chip.title), "renamed-again", "An older response cannot replace the latest branch");
  assert.equal(await page.$eval(".worktree-tab.active .worktree-name", tab => tab.textContent), "renamed-again");
  await page.locator(`.worktree-tab[title='${primary}']`).click();
  await waitDiff("main base");
  // A sibling refresh can observe another branch switch while the destination is loading.
  topicTree.branch = "pending";
  await refresh();
  await page.waitForFunction(() => document.querySelector('.worktree-tab[title="C:/trees/topic"] .worktree-name')?.textContent === "pending");
  await holdReply("repo_snapshot", topic);
  await page.locator(`.worktree-tab[title='${topic}']`).click();
  await waitHeld();
  topicTree.branch = "topic-next";
  topicTree.head = "2".repeat(40);
  await refresh();
  await page.waitForFunction(() => document.querySelector('.worktree-tab[title="C:/trees/topic"] .worktree-name')?.textContent === "topic-next");
  await holdReply("repo_snapshot", topic);
  await releasePrevious();
  await waitHeld();
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), primary, "Do not activate the stale branch even briefly");
  await releaseReply();
  await waitDiff("topic-next base");
  assert.doesNotMatch(await page.$eval(".details-pane .diff-content", code => code.textContent), /topic base|main base/);
  const openFileTab = () => page.locator('.summary-open-tab[aria-label="Open branch-baseline.txt in a tab"]').click();
  const closeFileTab = () => page.locator('.details-tab-close[aria-label="Close branch-baseline.txt"]').click();
  // Advancing a cached match must not walk every rendered node again.
  await page.keyboard.down("Control"); await page.keyboard.press("f"); await page.keyboard.up("Control");
  await page.locator(".find-bar input").fill("unchanged line");
  await page.waitForFunction(() => document.querySelector(".find-count")?.textContent === "1 of 300");
  await page.evaluate(() => {
    const walk = document.createTreeWalker;
    window.paneScans = 0;
    document.createTreeWalker = function(root, ...args) {
      if (root.matches?.(".details-pane")) window.paneScans++;
      return walk.call(this, root, ...args);
    };
  });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.equal(await page.$eval(".find-count", count => count.textContent), "3 of 300");
  assert.equal(await page.evaluate(() => window.paneScans), 0);
  await page.keyboard.press("Escape");
  await page.evaluate(() => { delete document.createTreeWalker; window.getSelection().removeAllRanges(); });
  const summaryScroll = await page.$eval(".details-scroll", pane => { pane.scrollTop = 3500; return pane.scrollTop; });
  assert.ok(summaryScroll > 1000, "The Summary fixture has enough lines to scroll");
  const assertSummaryScroll = async () => {
    await page.waitForSelector(".summary-diff-card .diff-content");
    assert.equal(await page.$eval(".details-scroll", pane => pane.scrollTop), summaryScroll);
  };
  await openFileTab();
  await waitDiff("topic-next base");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const fileScroll = await page.$eval(".details-scroll", pane => { pane.scrollTop = 1900; return pane.scrollTop; });
  assert.equal(fileScroll, 1900);
  await page.locator(".details-tabs .details-tab:first-child").click();
  await assertSummaryScroll();
  await page.locator(".file-tab .details-tab-label").click();
  await page.waitForFunction(top => document.querySelector(".file-tab.active") && document.querySelector(".details-scroll").scrollTop === top, {}, fileScroll);
  await closeFileTab();
  await assertSummaryScroll();
  await openFileTab();
  await page.waitForFunction(scrollTop => {
    const view = JSON.parse(localStorage.getItem("gitferry.detailsView") ?? "null");
    return view?.file?.open && view.summary?.scrollTop === scrollTop;
  }, {}, summaryScroll);
  await page.reload();
  await page.waitForSelector(".file-tab.active");
  await closeFileTab();
  await assertSummaryScroll();
  await openFileTab();
  await page.waitForSelector(".diff-heading");
  await waitDiff("topic-next base");
  let releaseTopicDiff;
  topicDiffGate = { started: false, promise: new Promise(resolve => { releaseTopicDiff = resolve; }) };
  topicTree.branch = "topic-latest";
  topicTree.head = "3".repeat(40);
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "topic-latest");
  assert.doesNotMatch(await page.$eval(".details-pane", pane => pane.textContent), /topic-next base/, "An open staged diff clears when HEAD changes, before the replacement loads");
  releaseTopicDiff();
  await waitDiff("topic-latest base");
  assert.equal(topicDiffGate.started, true);
  topicDiffGate = null;

  const holdTopicDiff = () => {
    let release;
    topicDiffGate = { started: false, promise: new Promise(resolve => { release = resolve; }) };
    return { gate: topicDiffGate, release };
  };
  const waitForRead = async gate => {
    for (let attempt = 0; !gate.started && attempt < 100; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(gate.started, true);
  };
  // A second git add can happen before the first patch is read, without moving HEAD.
  await closeFileTab();
  const stageRevision = async digit => {
    statusByPath.set(topic, [{ ...sameStagedFile[0], indexRevision: digit.repeat(40) }]);
    await refresh();
  };
  const firstRead = holdTopicDiff();
  await stageRevision("a");
  await waitForRead(firstRead.gate);
  await openFileTab();
  await page.waitForSelector(".file-tab.active");
  topicDiffGate = null;
  await stageRevision("b");
  await waitDiff("shared staged content b");
  firstRead.release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await stageRevision("a");
  await waitDiff("shared staged content a");
  await closeFileTab();
  await waitDiff("shared staged content a");
  await stageRevision("4");
  await waitDiff("shared staged content 4");
  await openFileTab();
  await waitDiff("shared staged content 4");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const scrollTop = await page.$eval(".details-scroll", pane => { pane.scrollTop = 4000; return pane.scrollTop; });
  assert.ok(scrollTop > 1000);
  const unrelated = holdTopicDiff();
  topicTree.head = "4".repeat(40);
  await refresh();
  await waitForRead(unrelated.gate);
  assert.equal(await page.$eval(".details-scroll", pane => pane.scrollTop), scrollTop, "Keeping an unchanged patch visible preserves the reading position during a same-branch refresh");
  topicDiffGate = null;
  unrelated.release();
  await page.waitForSelector(".hunk-action:not(:disabled)");
  assert.equal(await page.$eval(".details-scroll", pane => pane.scrollTop), scrollTop);

  const slow = holdTopicDiff();
  topicTree.branch = "topic-before-switch";
  topicTree.head = "5".repeat(40);
  await refresh();
  await waitForRead(slow.gate);
  topicDiffGate = null;
  topicTree.branch = "topic-after-switch";
  topicTree.head = "6".repeat(40);
  await refresh();
  await waitDiff("topic-after-switch base");
  slow.release();
  topicTree.branch = "topic-before-switch";
  topicTree.head = "5".repeat(40);
  await refresh();
  await waitDiff("topic-before-switch base");
  assert.doesNotMatch(await page.$eval(".details-pane .diff-content", code => code.textContent), /topic-after-switch base/);

  // Git sees a different index (or no patch) between unchanged status snapshots.
  transientIndex.push("f".repeat(40));
  await stageRevision("c");
  await waitDiff("shared staged content c");
  await closeFileTab();
  transientIndex.push("f".repeat(40), "f".repeat(40));
  await stageRevision("e");
  await page.locator(".summary-diff-card .empty-note button").click();
  await waitDiff("shared staged content e");
  transientIndex.push(null);
  await stageRevision("d");
  await waitDiff("shared staged content d");
  await openFileTab();
  await waitDiff("shared staged content d");
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.$eval(".details-scroll", pane => { pane.scrollTop = 1900; });
  await page.locator(".details-tabs .details-tab:first-child").click();
  const parkedRead = holdTopicDiff();
  await stageRevision("5");
  await waitForRead(parkedRead.gate);
  await page.locator(".file-tab .details-tab-label").click();
  await page.waitForSelector(".file-tab.active");
  topicDiffGate = null;
  await stageRevision("6");
  await waitDiff("shared staged content 6");
  parkedRead.release();
  await page.waitForFunction(() => document.querySelector(".details-scroll").scrollTop === 1900);

  // A file can disappear from Staged during a slow read and stay absent on the next refresh.
  const obsolete = holdTopicDiff();
  await stageRevision("7");
  await waitForRead(obsolete.gate);
  statusByPath.set(topic, []);
  await refresh();
  await page.waitForFunction(() => document.querySelector(".details-pane")?.textContent.includes("No staged changes"));
  await refresh();
  topicDiffGate = null;
  obsolete.release();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.$(".details-pane .diff-content, .details-pane .hunk-action"), null);
  await stageRevision("8");
  await waitDiff("shared staged content 8");
  transientIndex.push("f".repeat(40), "f".repeat(40));
  await stageRevision("9");
  await page.waitForFunction(() => document.querySelector(".details-pane")?.textContent.includes("Staged changes moved"));
  assert.equal(await page.$(".details-pane .diff-content, .details-pane .hunk-action"), null);
  await refresh();
  await waitDiff("shared staged content 9");

  topicTree.branch = "topic";
  topicTree.head = "1".repeat(40);
  statusByPath.delete(primary);
  statusByPath.delete(topic);
  await page.locator('.details-tab-close[aria-label="Close branch-baseline.txt"]').click();
  await page.reload();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "topic" && !document.querySelector(".repo-tab.loading"));
  for (const kind of ["branch", "remote", "tag", "stash", "submodule"]) await page.locator(sectionToggle(kind)).click();
  showSidebarRefs = false;
  const latest = { ...worktrees[0], path: "C:/trees/aaa-created-later", branch: "newest", createdAt: 400 };
  worktrees.splice(1, 0, latest); // Git's path order puts it in the middle.
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelectorAll(".worktree-tab").length === 4);
  assert.deepEqual(await page.$$eval(".worktree-tab", buttons => buttons.map(button => button.title)), [primary, latest.path, unopened, topic]);
  worktrees.splice(1, 3, worktrees[3], worktrees[1], worktrees[2]);
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => !document.querySelector(".statusbar")?.textContent.includes("Loading"));
  assert.deepEqual(await page.$$eval(".worktree-tab", buttons => buttons.map(button => button.title)), [primary, latest.path, unopened, topic], "Refreshed Git ordering must not move existing tabs");
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll(".worktree-tab").length === 4 && !document.querySelector(".repo-tab.loading"));
  assert.deepEqual(await page.$$eval(".worktree-tab", buttons => buttons.map(button => button.title)), [primary, latest.path, unopened, topic], "Newest-first order survives restarting GitFerry");
  worktrees.splice(worktrees.findIndex(tree => tree.path === latest.path), 1);
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelectorAll(".worktree-tab").length === 3);
  assert.equal(await page.$$eval(".worktree-merged", badges => badges.length), 1);
  assert.equal(await page.$eval(".worktree-tab.active .worktree-merged", badge => badge.getAttribute("aria-label")), "Commits included in origin/main");
  assert.match(await page.$eval(".worktree-merged", badge => badge.title), /last fetched.*Working tree is clean/);
  topicStatus = [{ path: "staged.txt", index: "A", worktree: " " }];
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelectorAll(".worktree-merged").length === 0);
  topicStatus = [];
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelectorAll(".worktree-merged").length === 1);
  topicTree.mergedInto = null;
  await holdReply("repo_snapshot", primary, true);
  await page.reload();
  await waitHeld();
  await page.waitForFunction(() => document.querySelector(".repo-tab.active:not(.loading)") && document.querySelector(".branch-chip")?.title === "topic" && !document.querySelector(".worktree-merged"));
  topicTree.mergedInto = "origin/main";
  await refresh();
  await page.waitForSelector(".worktree-merged");
  await releaseReply();
  assert.ok(await page.$(".worktree-merged"), "A late sibling restore cannot erase a refreshed badge");

  await page.locator(`.worktree-tab[title='${primary}']`).click();
  topicStatus = [{ path: "discarded.txt", index: " ", worktree: "M" }];
  topicTree.mergedInto = null;
  await holdReply("repo_snapshot", topic, true);
  await page.reload();
  await waitHeld();
  await page.waitForSelector(".repo-tab.active:not(.loading)");
  topicStatus = [];
  topicTree.mergedInto = "origin/main";
  await refresh();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"))["c:/repos/app"].worktrees.some(tree => tree.mergedInto));
  await releaseReply();
  await page.waitForSelector(".worktree-merged");
  await page.locator(`.worktree-tab[title='${topic}']`).click();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "topic");

  await holdReply("repo_snapshot", topic);
  topicTree.branch = "older";
  await refresh();
  await waitHeld();
  topicTree.branch = "newer";
  await refresh();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "newer");
  await releaseReply();
  assert.equal(await page.$eval(".branch-chip", chip => chip.title), "newer", "A late manual refresh cannot replace newer branch data");
  // Git can switch branches between reading HEAD and listing worktrees in a single response.
  staleBranchPath = topic;
  topicTree.branch = "topic";
  await refresh();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "topic");
  const beforeTabs = await page.evaluate(() => localStorage.getItem("gitferry.openTabs"));
  const destination = await page.$eval(".worktree-tab:last-child", button => { const rect = button.getBoundingClientRect(); return { x: rect.x + 5, y: rect.y + rect.height / 2 }; });
  const source = await page.$eval(".worktree-tab:nth-child(2)", button => { const rect = button.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; });
  await page.mouse.move(source.x, source.y); await page.mouse.down();
  await page.mouse.move(destination.x, destination.y, { steps: 10 }); await page.mouse.up();
  await page.waitForFunction(() => [...document.querySelectorAll(".worktree-tab")].map(button => button.textContent.trim()).join(",") === "main,topic,unopened (detached)");
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), topic, "Dragging must not activate or open the dragged checkout");
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.openTabs")), beforeTabs, "Worktree sorting does not reorder repository tabs or open new checkouts");
  worktrees.push(latest);
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelectorAll(".worktree-tab").length === 4);
  assert.deepEqual(await page.$$eval(".worktree-tab", buttons => buttons.map(button => button.title)), [primary, latest.path, topic, unopened], "New worktrees go after main even when existing tabs have a custom order");
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), topic, "Discovery must preserve the active checkout");
  worktrees.splice(worktrees.findIndex(tree => tree.path === latest.path), 1);
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelectorAll(".worktree-tab").length === 3);
  await page.locator(".repo-tab:nth-child(2) .tab-main").click();
  await page.waitForFunction(() => localStorage.getItem("gitferry.activeTab") === "C:/elsewhere/app");
  assert.equal(await page.$$eval(".worktree-tabbar", nodes => nodes.length), 0);
  await page.locator(".repo-tab:first-child .tab-main").click();
  await page.waitForFunction(() => document.querySelector(".worktree-tab.active")?.title === "C:/trees/topic");
  // Retry supersedes a first-time open, including a late error from the destination.
  for (const failOpen of [false, true]) {
    if (failOpen) failNextSnapshot = unopened;
    await holdReply("repo_snapshot", unopened);
    await page.locator(`.worktree-tab[title='${unopened}']`).click();
    await waitHeld();
    missingPaths.add(topic);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.waitForSelector(".repo-startup button");
    missingPaths.delete(topic);
    await page.locator(".repo-startup button").click();
    await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "topic");
    await releaseReply();
    assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), topic);
    assert.equal(await page.$(".error-bar"), null, "A superseded open cannot report an error on the retried checkout");
    assert.ok(!JSON.parse(await page.evaluate(() => localStorage.getItem("gitferry.openTabs"))).includes(unopened));
  }
  await page.locator(`.worktree-tab[title='${unopened}']`).click();
  await page.waitForFunction(() => document.querySelector(".worktree-tab.active")?.title === "C:/trees/unopened");
  assert.equal(await page.$$eval(".repo-tab", nodes => nodes.length), 2);
  const result = await page.evaluate(() => new Promise(resolve => {
    window.__mcpWaiters.set(1, resolve);
    window.__events["mcp-request"]({ payload: { id: 1, tool: "list_repositories", deadline: Date.now() + 10000, arguments: {} } });
  }));
  assert.equal(result.error, null);
  assert.equal(result.result.repositories.length, 4);
  assert.deepEqual(result.result.repositories.map(repo => repo.path).sort(), [primary, topic, unopened, independent].sort());
  // A missing source must not redirect a pending switch to the first available checkout.
  for (const missingFirst of [false, true]) {
    topicTree.branch = missingFirst ? "topic" : "topic-next";
    await refresh();
    await page.waitForFunction((path, branch) => document.querySelector(`.worktree-tab[title='${path}'] .worktree-name`)?.textContent === branch, {}, topic, topicTree.branch);
    await holdReply("repo_state", unopened);
    missingPaths.add(unopened);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await waitHeld();
    missingPaths.delete(unopened);
    await holdReply("repo_snapshot", topic);
    await page.locator(`.worktree-tab[title='${topic}']`).click();
    await waitHeld();
    if (missingFirst) {
      await releasePrevious();
      await page.waitForSelector(".repo-startup button");
    }
    await releaseReply();
    await page.waitForFunction(path => document.querySelector(".worktree-tab.active")?.title === path, {}, topic);
    if (!missingFirst) await releaseReply();
    assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), topic, "The selected worktree wins in either response order");
    await page.locator(`.worktree-tab[title='${unopened}']`).click();
  }
  let release;
  releaseSnapshots = { promise: new Promise(resolve => { release = resolve; }) };
  await page.reload();
  await page.waitForFunction(() => document.querySelector(".statusbar"));
  assert.equal(await page.$$eval(".repo-tab", nodes => nodes.length), 2, "Cached linked checkout metadata groups repository tabs before snapshots finish");
  assert.equal(await page.$$eval(".worktree-tab", nodes => nodes.length), 3, "Cached worktree tabs appear while repository verification is pending");
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), unopened);
  assert.deepEqual(await page.$$eval(".worktree-tab", buttons => buttons.map(button => button.textContent.trim())), ["main", "topic", "unopened (detached)"], "Dragged order is restored before snapshots complete");
  assert.equal(await page.$$eval(".repo-tab.loading", nodes => nodes.length), 2, "Cache hints do not mark snapshots ready");
  assert.equal(await page.$$eval(".worktree-merged", badges => badges.length), 0, "Do not show cached badges before verifying repository state");
  releaseSnapshots = null; release();
  await page.waitForFunction(() => document.querySelectorAll(".repo-tab").length === 2 && document.querySelector(".worktree-tab.active")?.title === "C:/trees/unopened");
  await page.waitForFunction(() => !document.querySelector(".repo-tab.loading"));
  await page.waitForFunction(() => document.querySelectorAll(".worktree-merged").length === 1);
  // Two concurrent restores should share the check for the omitted topic checkout.
  omitTopicFromSiblings = true;
  await page.evaluate(path => sessionStorage.setItem("deletedOnReload", JSON.stringify([path])), topic);
  await holdReply("repo_state", topic, true);
  await page.reload();
  await waitHeld();
  await page.waitForFunction((a, b) => window.__restored.includes(a) && window.__restored.includes(b), {}, primary, unopened);
  assert.equal(await page.evaluate(path => window.__stateChecks.filter(item => item === path).length, topic), 1);
  await releaseReply();
  omitTopicFromSiblings = false;
  // Sibling restores also share the second check after a missing tab's restore fails.
  const deletedSibling = "C:/trees/deleted";
  await restoreDeleted([deletedSibling]);
  await holdReply("repo_state", deletedSibling, true);
  await page.reload();
  await waitHeld();
  await page.waitForFunction(paths => paths.every(path => window.__restored.includes(path)), {}, [primary, topic, unopened]);
  await releaseReply();
  await page.waitForFunction(path => !JSON.parse(localStorage.getItem("gitferry.openTabs")).includes(path), {}, deletedSibling);
  assert.equal(await page.evaluate(path => window.__stateChecks.filter(item => item === path).length, deletedSibling), 2);
  await page.waitForSelector(".worktree-merged");
  await page.waitForFunction(() => !document.querySelector(".repo-tab.loading"));
  // Main waits on another deletion while the second restore checks the old topic tab.
  // Reopening topic must not reuse that in-flight "missing" reply.
  await restoreDeleted([deletedSibling], false);
  missingPaths.add(deletedSibling);
  missingPaths.add(topic);
  omitTopicFromSiblings = true;
  await holdReply("repo_state", deletedSibling, true);
  await holdReply("repo_snapshot", unopened, true);
  await holdReply("repo_state", topic, true);
  await holdReply("repo_snapshot", primary, true);
  await page.reload();
  await waitHeld();
  await releaseReply();
  await page.waitForFunction(() => window.__hold.release && window.__hold.previous.release && window.__hold.previous.previous.release);
  await releaseReply();
  await holdReply("repo_state", topic);
  await releasePrevious();
  await waitHeld();
  missingPaths.delete(topic);
  omitTopicFromSiblings = false;
  await page.evaluate(path => window.__events["tauri://drag-drop"]({ payload: { paths: [path], position: { x: 0, y: 0 } } }), topic);
  await page.waitForSelector(`.worktree-tab.active[title='${topic}']`);
  await releasePrevious();
  await page.waitForFunction(path => !JSON.parse(localStorage.getItem("gitferry.openTabs")).includes(path), {}, deletedSibling);
  await releaseReply();
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), topic);
  assert.ok(await page.evaluate(path => JSON.parse(localStorage.getItem("gitferry.openTabs")).includes(path), topic));
  missingPaths.delete(deletedSibling);
  await page.locator(`.worktree-tab[title='${unopened}']`).click();
  await page.waitForSelector(`.worktree-tab.active[title='${unopened}']`);
  // The second check can run while the first is blocked. A fresh listing cancels both.
  const openBefore = await page.evaluate(() => localStorage.getItem("gitferry.openTabs"));
  const complete = worktrees.slice();
  worktrees.splice(0, worktrees.length, complete.find(tree => tree.path === unopened));
  await page.evaluate(() => { window.__stateChecks = []; });
  await holdReply("repo_state", primary);
  await refresh();
  await waitHeld();
  await page.waitForFunction(path => window.__stateChecks.includes(path), {}, topic);
  worktrees.splice(0, worktrees.length, ...complete);
  await refresh();
  await page.waitForSelector(".worktree-merged");
  await releaseReply();
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.openTabs")), openBefore, "Canceled reconciliation must not close either checkout");
  // A canceled navigation must not cache its partial listing for another in-flight refresh.
  topicTree.branch = "pending";
  await refresh();
  await page.waitForFunction(() => document.querySelector('.worktree-tab[title="C:/trees/topic"] .worktree-name')?.textContent === "pending");
  await holdReply("repo_snapshot", unopened);
  await refresh();
  await waitHeld();
  await holdReply("repo_state", primary);
  worktrees.splice(0, 1);
  await page.locator(`.worktree-tab[title='${topic}']`).click();
  await waitHeld();
  await page.locator(".worktree-tab.active").click();
  worktrees.unshift(complete[0]);
  await releaseReply();
  await releaseReply();
  assert.ok(await page.$(`.worktree-tab[title='${primary}']`), "An older response cannot inherit the canceled listing");
  topicTree.branch = "topic";
  await refresh();
  await page.waitForSelector(".worktree-merged");
  const screenshot = path.join(os.tmpdir(), "gitferry-worktree-tabs.png");
  await page.screenshot({ path: screenshot });
  await page.click(`.worktree-tab[title='${primary}']`, { button: "right" });
  assert.equal(await page.$eval(".worktree-action-popover button", button => button.disabled), true, "Primary checkout cannot be removed");
  await page.keyboard.press("Escape");
  assert.equal(await page.$(".worktree-action-popover"), null);
  await page.click(`.worktree-tab[title='${topic}']`, { button: "right" });
  await page.locator(".worktree-action-popover button:last-child").click();
  await page.waitForFunction(() => window.__copiedText === "topic");
  assert.equal(await page.$(".worktree-action-popover"), null, "Copy dismisses the menu");
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), unopened, "Copy does not switch checkouts");
  assert.deepEqual(removals, [], "Copy does not remove a worktree");
  await page.click(`.worktree-tab[title='${topic}']`, { button: "right" });
  await page.locator(".worktree-action-popover button").click();
  await page.waitForSelector(".action-dialog");
  assert.match(await page.$eval(".action-dialog-body", body => body.textContent), /C:\/trees\/topic.*branch is kept/s);
  await page.screenshot({ path: path.join(os.tmpdir(), "gitferry-remove-worktree-confirmation.png") });
  await page.keyboard.press("Escape");
  assert.deepEqual(removals, [], "Cancelling must not send a removal request");
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), unopened, "Right-click does not switch checkouts");
  let finishRemoval;
  pendingRemoval = new Promise((resolve, reject) => { finishRemoval = { resolve, reject }; });
  await page.click(`.worktree-tab[title='${unopened}']`, { button: "right" });
  await page.locator(".worktree-action-popover button").click();
  await page.waitForSelector(".action-dialog");
  const submit = await page.$$(".action-dialog-footer button");
  await submit[submit.length - 1].click();
  await page.waitForSelector(".worktree-tab.removing[aria-busy='true'] .worktree-removing");
  assert.equal(await page.$eval(".worktree-tab.removing", tab => tab.title), unopened);
  assert.equal(await page.$eval(".worktree-tab.removing", tab => tab.disabled), true);
  await page.screenshot({ path: path.join(os.tmpdir(), "gitferry-worktree-removing.png") });
  finishRemoval.reject(new Error("Worktree has uncommitted changes"));
  await page.waitForFunction(() => !document.querySelector(".worktree-tab.removing"));
  assert.ok(await page.$(`.worktree-tab[title='${unopened}']`), "A failed removal restores the tab's normal appearance");
  assert.deepEqual(removals, []);
  pendingRemoval = null;
  await page.click(`.worktree-tab[title='${unopened}']`, { button: "right" });
  await page.locator(".worktree-action-popover button").click();
  await page.locator(".action-dialog-submit").click();
  await page.waitForFunction(() => ![...document.querySelectorAll(".worktree-tab")].some(button => button.title === "C:/trees/unopened"));
  assert.deepEqual(removals, [unopened]);
  assert.equal(await page.$eval(".worktree-tab.active", button => button.title), primary, "Removing the active checkout selects the primary checkout");
  assert.equal(await page.$$eval(".repo-tab", tabs => tabs.length), 2);
  assert.ok(!JSON.parse(await page.evaluate(() => localStorage.getItem("gitferry.openTabs"))).includes(unopened));
  assertUncached(await page.evaluate(() => JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"))), unopened);
  partialCleanup = true;
  await page.click(`.worktree-tab[title='${topic}']`, { button: "right" });
  await page.locator(".worktree-action-popover button").click();
  await page.locator(".action-dialog-submit").click();
  await page.waitForFunction(() => document.body.textContent.includes("folder cleanup failed"));
  await page.waitForFunction(() => !document.querySelector(".worktree-tabbar"));
  assert.ok(!JSON.parse(await page.evaluate(() => localStorage.getItem("gitferry.openTabs"))).includes(topic), "A partial Git cleanup cannot leave an unregistered checkout as an open tab");
  await page.reload();
  await page.waitForFunction(() => !document.querySelector(".repo-tab.loading"));
  assert.equal(await page.$$eval(".worktree-tab", tabs => tabs.length), 0, "The deleted checkout cannot return from the session cache");
  partialCleanup = false;
  const broken = "C:/trees/broken";
  worktrees.push({ ...worktrees[0], path: broken, branch: "stale-topic", prunable: true });
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForSelector(".worktree-unavailable");
  await page.locator(`.worktree-tab[title='${broken}']`).click();
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), primary, "An unavailable checkout must not activate");
  await page.click(`.worktree-tab[title='${broken}']`, { button: "right" });
  assert.match(await page.$eval(".worktree-action-popover", menu => menu.textContent), /Forget stale worktree/);
  await page.locator(".worktree-action-popover button").click();
  await page.waitForSelector(".action-dialog");
  assert.match(await page.$eval(".action-dialog-body", body => body.textContent), /remaining folder and files will be kept.*metadata is saved/s);
  await page.screenshot({ path: path.join(os.tmpdir(), "gitferry-forget-stale-worktree.png") });
  await page.keyboard.press("Escape");
  assert.ok(await page.$(`.worktree-tab[title='${broken}']`), "Cancellation keeps the stale registration visible");
  await page.click(`.worktree-tab[title='${broken}']`, { button: "right" });
  await page.locator(".worktree-action-popover button").click();
  await page.locator(".action-dialog-submit").click();
  await page.waitForFunction(() => !document.querySelector(".worktree-unavailable"));
  assert.equal(removals.at(-1), broken);
  const external = "C:/trees/externally-removed";
  worktrees.push({ ...worktrees[0], path: external, branch: "external-topic" });
  showBranchRefs = true;
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForSelector(`.worktree-tab[title='${external}']`);
  await holdReply("repo_snapshot", primary);
  await refresh();
  await waitHeld();
  await page.locator(`.worktree-tab[title='${external}']`).click();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "external-topic");
  statusByPath.set(primary, [{ path: "draft.txt", index: " ", worktree: "M" }]);
  await holdReply("repo_snapshot", primary);
  await page.locator(".branch-chip").click();
  await page.locator(".branch-menu-row > button:first-child::-p-text(main)").click();
  await waitHeld();
  worktrees.push(latest);
  await refresh();
  await page.waitForSelector(`.worktree-tab[title='${latest.path}']`);
  await releaseReply();
  await page.waitForFunction(() => document.querySelector(".worktree-tab.active")?.title === "C:/repos/app");
  assert.ok(await page.$(`.worktree-tab[title='${latest.path}']`), "Occupied branch navigation retains a newer discovery");
  await page.waitForSelector(".summary-diff-card");
  await releaseReply();
  assert.ok(await page.$(".summary-diff-card"), "An older refresh cannot erase changes from a newly activated checkout at the same HEAD");
  statusByPath.delete(primary);
  worktrees.pop();
  assert.deepEqual(checkouts, [], "Selecting an occupied branch opens its checkout without running git switch");
  assert.equal(worktrees.find(tree => tree.path === external).branch, "external-topic", "Opening main must not change another worktree's branch");
  // A delayed missing-folder error must not displace a newly verified main checkout.
  failNextSnapshot = primary;
  await holdReply("repo_snapshot", primary);
  await refresh();
  await waitHeld();
  await page.locator(`.worktree-tab[title='${external}']`).click();
  await page.locator(".branch-chip").click();
  await page.locator(".branch-menu-row > button:first-child::-p-text(main)").click();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main");
  await releaseReply();
  assert.equal(await page.$eval(".branch-chip", button => button.title), "main");
  await page.locator(`.worktree-tab[title='${external}']`).click();
  await page.waitForFunction(() => document.querySelector(".worktree-tab.active")?.title === "C:/trees/externally-removed");
  failNextSnapshot = primary;
  await page.locator(".branch-chip").click();
  await page.locator(".branch-menu-row > button:first-child::-p-text(main)").click();
  await page.waitForFunction(() => document.body.textContent.includes("Could not open the worktree"));
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), external);
  assert.equal(await page.$(".repo-startup"), null, "A missing destination must not invalidate the healthy source checkout");
  await page.locator("button[title='Dismiss error']").click();
  await holdReply("repo_snapshot", primary);
  await page.locator(".branch-chip").click();
  await page.locator(".branch-menu-row > button:first-child::-p-text(main)").click();
  await waitHeld();
  await page.locator(".repo-tab:nth-child(2) .tab-main").click();
  await page.waitForFunction(() => localStorage.getItem("gitferry.activeTab") === "C:/elsewhere/app");
  await releaseReply();
  await page.waitForFunction(() => !document.querySelector(".statusbar")?.textContent.includes("Switching branch"));
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.activeTab")), independent, "Delayed branch navigation cannot override the user's new repository selection");
  await page.locator(".repo-tab:first-child .tab-main").click();
  await page.waitForFunction(() => document.querySelector(".worktree-tab.active")?.title === "C:/trees/externally-removed");
  deniedPaths.add(external);
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.body.textContent.includes("Permission denied"));
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), external, "A permission error must not close or replace a live worktree");
  deniedPaths.delete(external);
  await page.locator("button[title='Dismiss error']").click();
  // The watcher delivers a change once. Reselecting the active tab must keep that read.
  await holdReply("repo_state", external);
  statusByPath.set(external, [{ path: "draft.txt", index: " ", worktree: "M" }]);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await waitHeld();
  await page.locator(".worktree-tab.active").click();
  await releaseReply();
  await page.waitForSelector(".summary-diff-card");
  statusByPath.delete(external);
  await refresh();
  await page.waitForSelector(".summary-diff-card", { hidden: true });
  // Keep an older missing-checkout status response in flight across both retries.
  await holdReply("repo_state", external);
  missingPaths.add(external);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await waitHeld();
  missingPaths.delete(external);
  // Retry supersedes the previous recovery even when Retry itself fails.
  failNextSnapshot = external;
  await holdReply("repo_snapshot", primary);
  await refresh();
  await waitHeld();
  deniedPaths.add(external);
  await page.locator(".repo-startup button").click();
  await page.waitForFunction(() => document.querySelector(".repo-startup")?.textContent.includes("Permission denied"));
  await releaseReply();
  assert.equal(await page.evaluate(() => localStorage.getItem("gitferry.activeTab")), external);
  deniedPaths.delete(external);
  await page.locator(".repo-startup button").click();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "external-topic");
  await page.evaluate(() => { window.__stateChecks = []; });
  await releaseReply();
  await page.waitForFunction(() => window.__stateChecks.length > 0);
  assert.equal(await page.$eval(".branch-chip", button => button.title), "external-topic", "A pre-Retry status failure must not start another recovery");
  // A newer restore wins the destination read, then a sibling observes another change.
  for (const branch of ["moved", "cleaned", "refreshed"]) {
    worktrees[0].branch = branch;
    staleBranchPath = primary;
    await holdReply("repo_snapshot", primary, true);
    await page.reload();
    await waitHeld();
    await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "external-topic");
    await holdReply("repo_snapshot", primary);
    await page.locator(".branch-chip").click();
    await page.locator(`.branch-menu-row > button:first-child::-p-text(${branch})`).click();
    await waitHeld();
    statusByPath.set(primary, [{ path: "discarded.txt", index: " ", worktree: "M" }]);
    await releasePrevious();
    await page.waitForFunction(name => JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"))["c:/repos/app"].branch === name, {}, branch);
    statusByPath.delete(primary);
    if (branch === "moved") worktrees[0].branch = "replacement";
    else worktrees[0].mergedInto = "origin/main";
    await refresh();
    await page.waitForFunction(path => {
      const tree = JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"))[path].worktrees[0];
      return tree.branch === "replacement" || tree.mergedInto;
    }, {}, external.toLowerCase());
    if (branch === "moved") {
      await releaseReply();
      await page.waitForFunction(() => document.body.textContent.includes("Refresh and select it again"));
      assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), external);
    } else {
      await holdReply("repo_snapshot", primary);
      await releasePrevious();
      await waitHeld();
      assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), external, "Do not open a stale dirty checkout while verifying it");
      if (branch === "refreshed") {
        // Start a newer refresh on the destination and let it finish in the background.
        const dropFolder = async path => {
          await page.evaluate(path => window.__events["tauri://drag-drop"]({ payload: { paths: [path], position: { x: 0, y: 0 } } }), path);
          await page.waitForFunction(path => document.querySelector(".worktree-tab.active")?.title === path, {}, path);
        };
        await dropFolder(primary);
        worktrees[0].mergedInto = "main";
        await holdReply("repo_snapshot", primary);
        await refresh();
        await waitHeld();
        await dropFolder(external);
        await releaseReply();
        await page.waitForFunction(() => JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"))["c:/repos/app"].worktrees[0].mergedInto === "main");
      }
      await releaseReply();
      await page.waitForFunction(name => document.querySelector(".branch-chip")?.title === name, {}, branch);
      assert.equal(await page.$(".summary-diff-card"), null);
      delete worktrees[0].mergedInto;
      await page.locator(`.worktree-tab[title='${external}']`).click();
    }
  }
  worktrees[0].branch = "main";
  // Let a startup retry verify main before the older recovery read comes back.
  staleBranchPath = primary;
  await holdReply("repo_snapshot", primary, true);
  await page.reload();
  await waitHeld();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "external-topic");
  failNextSnapshot = external;
  await holdReply("repo_snapshot", primary);
  await refresh();
  await waitHeld();
  worktrees[0].branch = "verified-main";
  await releasePrevious();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"))["c:/repos/app"].branch === "verified-main");
  await releaseReply();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "verified-main");
  worktrees[0].branch = "main";
  await page.reload();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main");
  await page.locator(`.worktree-tab[title='${external}']`).click();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "external-topic");
  missingPaths.add(external);
  worktrees.splice(worktrees.findIndex(tree => tree.path === external), 1);
  await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main" && !document.querySelector(".worktree-tabbar"));
  assert.ok(!JSON.parse(await page.evaluate(() => localStorage.getItem("gitferry.openTabs"))).includes(external), "An externally removed checkout cannot remain active or return after restart");
  const extra = { ...topicTree, path: "C:/trees/extra", branch: "extra" };
  // Two deleted siblings finish restoring during successive checks of the first missing path.
  await restoreDeleted([topic, extra.path]);
  snapshots.length = 0;
  await page.reload();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main" && !document.querySelector(".repo-startup"));
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("gitferry.openTabs"))), [primary, independent]);
  assert.equal(snapshots.filter(path => path === primary).length, 1);
  const other = { ...topicTree, path: "C:/trees/other", branch: "other" };
  const replacement = { ...topicTree, branch: "replacement", head: "9".repeat(40), createdAt: 600, mergedInto: null };
  const undated = { ...topicTree, createdAt: null, mergedInto: null };
  const confirmations = {
    "confirmed-sibling": replacement,
    "older-sibling": { ...replacement, createdAt: 500, mergedInto: "origin/main" },
    "newer-sibling": { ...replacement, createdAt: 700, mergedInto: "origin/main" },
  };
  const releaseSibling = async (depth, sibling = other) => {
    await releasePrevious(depth);
    await page.waitForFunction(key => JSON.parse(localStorage.getItem("gitferry.worktreeMetadata"))[key]?.branch === "refreshed", {}, repositoryKey(sibling.path));
  };
  // A refresh from main discovers that the source vanished during a worktree switch.
  const orders = ["refresh-first", "destination-first", "recreated", "rediscovered", "deletion-first", "deletion-last", "late-recreation", "stale-sibling", ...Object.keys(confirmations)];
  const scenarios = orders.map(order => ({ order }));
  for (const order of ["stale-sibling", ...Object.keys(confirmations)]) {
    scenarios.push({ order, siblingFirst: true }, { order, siblingFirst: true, duringVerification: true });
  }
  scenarios.push(
    { order: "confirmed-sibling", sourceRead: "missing" },
    { order: "confirmed-sibling", sourceRead: "old-branch" },
    { order: "stale-sibling", sourceRead: "missing" },
    { order: "stale-sibling", sourceRead: "missing", failRetry: true },
    { order: "stale-sibling", sourceRead: "missing", retry: "deleted-again", failRetry: true },
    { order: "confirmed-sibling", sourceRead: "missing", failRetry: true },
    { order: "confirmed-sibling", sourceRead: "old-branch", failRetry: true },
    { order: "confirmed-sibling", sourceRead: "missing", retry: "undated", siblingFirst: true },
    { order: "stale-sibling", sourceRead: "missing", retry: "undated", siblingFirst: true },
    { order: "confirmed-sibling", sourceRead: "missing", retry: "undated" },
    { order: "stale-sibling", sourceRead: "missing", retry: "undated" },
    { order: "confirmed-sibling", sourceRead: "missing", retry: "undated", failRetry: true },
    { order: "stale-sibling", sourceRead: "missing", retry: "undated", failRetry: true },
    { order: "stale-sibling", sourceRead: "replacement", retry: "duplicate" },
    { order: "stale-sibling", sourceRead: "missing", retry: "changed" },
  );
  for (const companion of ["foreign-first", "foreign-last", "prunable", "missing-directory", "enclosing", "omitted-recreated", "omitted-deleted", "omitted-denied"]) {
    scenarios.push({ order: "confirmed-sibling", sourceRead: "missing", failRetry: true, companion });
  }
  for (const alreadyOpen of [false, true]) for (const { order, siblingFirst, duringVerification, sourceRead, retry, failRetry, companion } of scenarios) {
    const confirmed = Boolean(confirmations[order]);
    if ((confirmed || sourceRead) && alreadyOpen) continue; // An open destination supersedes the older sibling read.
    const delayedSibling = confirmed || order === "stale-sibling";
    const secondSibling = retry === "duplicate" || retry === "changed" || retry === "undated";
    const siblings = secondSibling ? [other, extra] : delayedSibling ? [other] : [];
    const refreshFirst = order !== "destination-first";
    const lateRecreation = confirmed || order === "late-recreation";
    const deletionLast = order === "deletion-last" || lateRecreation || siblingFirst;
    const deleting = !sourceRead && (order === "deletion-first" || deletionLast || delayedSibling);
    const recreated = sourceRead ? confirmed || sourceRead === "replacement" || retry === "changed"
      : order !== "stale-sibling" && (deleting || order === "recreated" || order === "rediscovered");
    worktrees.push(...siblings);
    if (deleting || companion) worktrees.push(extra);
    worktrees.push(topicTree, { ...latest });
    await refresh();
    await page.waitForSelector(`.worktree-tab[title='${topic}']`);
    for (const path of [...siblings.map(tree => tree.path), (deleting || companion) && extra.path, alreadyOpen && latest.path]) {
      if (!path) continue;
      await page.locator(`.worktree-tab[title='${path}']`).click();
      await page.waitForSelector(`.worktree-tab.active[title='${path}']`);
      await page.locator(`.worktree-tab[title='${primary}']`).click();
      await page.waitForSelector(`.worktree-tab.active[title='${primary}']`);
    }
    if (alreadyOpen) worktrees.at(-1).branch = "changed-while-inactive";
    omitTopicFromSiblings = true;
    if (companion) worktrees.splice(worktrees.indexOf(extra), 1);
    await holdReply("repo_snapshot", primary);
    await refresh();
    await waitHeld();
    omitTopicFromSiblings = false;
    // Main loses both checkouts. The delayed sibling can omit the second path entirely.
    const omitted = companion?.startsWith("omitted-");
    const denied = companion === "omitted-denied";
    const stale = { ...extra, prunable: ["prunable", "missing-directory", "enclosing"].includes(companion) };
    if (companion === "foreign-last") worktrees.push(stale);
    else if (companion && !omitted) worktrees.splice(worktrees.indexOf(topicTree), 0, companion === "missing-directory" ? extra : stale);
    for (const sibling of siblings) {
      await page.locator(`.worktree-tab[title='${sibling.path}']`).click();
      await page.waitForSelector(`.worktree-tab.active[title='${sibling.path}']`);
      await holdReply("repo_snapshot", sibling.path);
      // The independent read can report the old checkout or confirm the recreated one.
      const branch = sibling.branch;
      sibling.branch = "refreshed";
      const index = worktrees.indexOf(topicTree);
      if (confirmed) worktrees[index] = confirmations[order];
      if (retry === "undated") worktrees[index] = undated;
      if (retry === "deleted-again" || (sibling === extra && retry === "changed")) worktrees[index] = replacement;
      await refresh();
      await waitHeld();
      worktrees[index] = topicTree;
      sibling.branch = branch;
    }
    await page.locator(`.worktree-tab[title='${topic}']`).click();
    await page.waitForFunction(path => document.querySelector(".worktree-tab.active")?.title === path, {}, topic);
    const repeatListing = alreadyOpen && order === "rediscovered";
    const readsBefore = snapshots.filter(path => path === latest.path).length;
    if (repeatListing) staleBranchPath = latest.path;
    await holdReply("repo_snapshot", latest.path);
    await page.locator(`.worktree-tab[title='${latest.path}']`).click();
    await waitHeld();
    worktrees.splice(worktrees.indexOf(topicTree), 1);
    if (companion && !omitted) worktrees.splice(worktrees.findIndex(tree => tree.path === extra.path), 1);
    missingPaths.add(topic);
    if (refreshFirst) await releasePrevious(siblings.length + 1);
    else {
      await releaseReply();
      await page.waitForFunction(path => document.querySelector(".worktree-tab.active")?.title === path, {}, latest.path);
      await releaseReply();
    }
    await page.waitForFunction(path => !JSON.parse(localStorage.getItem("gitferry.openTabs")).includes(path), {}, topic);
    const recreate = () => {
      missingPaths.delete(topic);
      worktrees.push(retry === "undated" ? undated : replacement);
    };
    if (sourceRead ? sourceRead === "replacement" : recreated && !lateRecreation) recreate();
    if (order === "rediscovered") {
      await refresh();
      await page.waitForFunction(path => document.querySelector(`.worktree-tab[title='${path}'] .worktree-name`)?.textContent === "replacement", {}, topic);
      if (repeatListing) {
        // The first destination read mismatched. An identical refresh during verification must not cost a third read.
        await holdReply("repo_snapshot", primary);
        await releasePrevious();
        await waitHeld();
        await holdReply("repo_snapshot", primary);
        await refresh();
        await waitHeld();
        await releaseReply();
      }
    }
    if (sourceRead) {
      // The sibling reports a checkout during verification. It may itself be stale.
      // With no creation time, identical registrations can straddle a real deletion.
      if (siblingFirst) await releaseSibling(2);
      if (sourceRead === "old-branch") worktrees.push(topicTree);
      if (companion === "omitted-deleted" || denied) worktrees.push(extra);
      if (stale.prunable) worktrees.push(stale);
      if (companion === "missing-directory") missingPaths.add(extra.path);
      if (companion === "enclosing") enclosingCheckout = extra.path;
      await holdReply("repo_snapshot", primary);
      await releasePrevious();
      await waitHeld();
      if (sourceRead === "old-branch") worktrees.pop();
      const recreateDuringRetry = retry === "changed" || retry === "undated" && confirmed && !siblingFirst;
      if (confirmed && !recreateDuringRetry) recreate();
      if (companion === "omitted-recreated") worktrees.push(extra);
      else if (companion === "omitted-deleted" || denied) {
        worktrees.splice(worktrees.indexOf(extra), 1);
        (denied ? deniedPaths : missingPaths).add(extra.path);
      } else if (companion && !stale.prunable) {
        worktrees.push(stale);
        independentTrees.push(extra); // A direct read finds a different repository at this path.
      }
      if (siblingFirst) await releaseSibling(1, extra);
      else await releaseSibling(siblings.length);
      if (secondSibling && !siblingFirst) {
        // A repeat of the same stale checkout must not invalidate the retry. A new one must.
        await holdReply("repo_snapshot", primary);
        await releasePrevious();
        await waitHeld();
        if (recreateDuringRetry) recreate();
        await releaseSibling(1, extra);
      }
      if (failRetry) failNextSnapshot = primary;
      await releaseReply();
    } else if (deleting) {
      // Hold the second deletion check across publication of the replacement.
      worktrees.splice(worktrees.indexOf(extra), 1);
      if (deletionLast && alreadyOpen) staleBranchPath = primary;
      await holdReply("repo_state", extra.path);
      await refresh();
      await waitHeld();
      if (lateRecreation) recreate();
      if (siblingFirst) await releaseSibling(2);
      if (duringVerification) {
        // Complete the deletion check after the source read starts but before it returns.
        await holdReply("repo_snapshot", primary);
        await releasePrevious(2);
        await waitHeld();
        await releasePrevious();
        await page.waitForFunction(path => !JSON.parse(localStorage.getItem("gitferry.openTabs")).includes(path), {}, extra.path);
      } else if (deletionLast) {
        await releasePrevious();
        await page.waitForSelector(`.worktree-tab.active[title='${latest.path}']`);
      }
      if (delayedSibling && !siblingFirst) await releaseSibling(confirmed ? 1 : 2);
      await releaseReply();
      await page.waitForFunction(path => !JSON.parse(localStorage.getItem("gitferry.openTabs")).includes(path), {}, extra.path);
    }
    if (refreshFirst && !deletionLast && !sourceRead) await releaseReply();
    await page.waitForSelector(`.worktree-tab.active[title='${latest.path}']`);
    if (failRetry) assert.equal(failNextSnapshot, null);
    if (repeatListing) assert.equal(snapshots.filter(path => path === latest.path).length - readsBefore, 2);
    const expectedTree = retry === "undated" ? undated : order === "newer-sibling" ? confirmations[order] : replacement;
    const expected = recreated ? [expectedTree.branch] : [];
    assert.deepEqual(await page.$$eval(`.worktree-tab[title='${topic}'] .worktree-name`, names => names.map(name => name.textContent)), expected);
    const metadata = await page.evaluate(() => JSON.parse(localStorage.getItem("gitferry.worktreeMetadata")));
    if (companion) (denied ? deniedPaths : missingPaths).delete(extra.path);
    enclosingCheckout = null;
    if (stale.prunable || companion === "omitted-recreated" || denied) {
      assert.equal(await page.$eval(`.worktree-tab[title='${extra.path}'] .worktree-name`, name => name.textContent), extra.branch);
      assert.equal(Boolean(await page.$(`.worktree-tab[title='${extra.path}'] .worktree-unavailable`)), stale.prunable);
      for (const path of [primary, latest.path]) {
        assert.deepEqual(metadata[repositoryKey(path)].worktrees.filter(tree => tree.path === extra.path), [stale]);
      }
    } else if (deleting || companion) {
      assert.equal(await page.$(`.worktree-tab[title='${extra.path}']`), null);
      assertUncached(metadata, extra.path);
      if (companion && !omitted) independentTrees.pop();
    }
    if (recreated) {
      assert.equal(Boolean(await page.$(`.worktree-tab[title='${topic}'] .worktree-merged`)), Boolean(expectedTree.mergedInto));
      for (const path of [primary, latest.path]) {
        const cached = metadata[repositoryKey(path)].worktrees.filter(tree => repositoryKey(tree.path) === repositoryKey(topic));
        assert.deepEqual(cached, [expectedTree]);
      }
      await page.locator(`.worktree-tab[title='${primary}']`).click();
      await page.waitForSelector(`.worktree-tab.active[title='${primary}']`);
      assert.equal(await page.$eval(`.worktree-tab[title='${topic}'] .worktree-name`, name => name.textContent), expectedTree.branch);
      await page.locator(`.worktree-tab[title='${latest.path}']`).click();
      await page.waitForSelector(`.worktree-tab.active[title='${latest.path}']`);
    } else assertUncached(metadata, topic);
    missingPaths.delete(topic);
    worktrees.splice(1);
    missingPaths.add(latest.path);
    await refresh();
    await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main" && !document.querySelector(".worktree-tabbar"));
    missingPaths.delete(latest.path);
  }
  // Deleting a checkout in the background must not trigger verification in another repository.
  const sibling = "C:/elsewhere/sibling";
  independentTrees.push({ ...independentTrees[0], path: sibling, branch: "sibling" });
  await page.locator(".repo-tab:nth-child(2) .tab-main").click();
  await refresh();
  await page.locator(`.worktree-tab[title='${sibling}']`).click();
  await page.waitForSelector(`.worktree-tab.active[title='${sibling}']`);
  await page.locator(`.worktree-tab[title='${independent}']`).click();
  independentTrees.pop();
  await holdReply("repo_snapshot", independent);
  await refresh();
  await waitHeld();
  await page.locator(".repo-tab:first-child .tab-main").click();
  worktrees.push(latest);
  await refresh();
  await holdReply("repo_snapshot", latest.path);
  await page.locator(`.worktree-tab[title='${latest.path}']`).click();
  await waitHeld();
  snapshots.length = 0;
  await releasePrevious();
  await page.waitForFunction(path => !JSON.parse(localStorage.getItem("gitferry.openTabs")).includes(path), {}, sibling);
  await releaseReply();
  await page.waitForSelector(`.worktree-tab.active[title='${latest.path}']`);
  assert.deepEqual(snapshots, [], "An unrelated removal must not delay the switch with another snapshot");
  worktrees.pop();
  missingPaths.add(latest.path);
  await refresh();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main" && !document.querySelector(".worktree-tabbar"));
  missingPaths.delete(latest.path);
  assert.deepEqual(checkouts, [], "Recovery must not check out a branch or retry an action in another checkout");
  for (const mode of ["inline", "side"]) {
    const draftPath = `C:/trees/draft-${mode}`, tree = { ...worktrees[0], path: draftPath, branch: `draft-${mode}` };
    worktrees.push(tree);
    statusByPath.set(draftPath, [{ path: "draft.txt", index: " ", worktree: "M", indexRevision: "", worktreeRevision: "1:9" }]);
    await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
    await page.waitForSelector(`.worktree-tab[title='${draftPath}']`);
    await page.locator(`.worktree-tab[title='${draftPath}']`).click();
    await page.waitForSelector(".summary-diff-card");
    if (mode === "inline") {
      await page.locator(".summary-open-tab").click();
      await page.locator(".file-view-switch button::-p-text(Edit)").click();
    } else {
      await page.waitForSelector(".summary-diff-card .diff-line.added .line-text");
      await page.locator(".summary-diff-card .diff-line.added .line-text").click({ button: "right" });
      await page.locator(".file-action-popover button::-p-text(Open in side editor)").click();
    }
    const input = mode === "inline" ? ".file-edit-textarea" : ".editor-input";
    await page.locator(input).fill(`unsaved ${mode} text`);
    missingPaths.add(draftPath);
    worktrees.splice(worktrees.findIndex(entry => entry.path === draftPath), 1);
    await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
    await page.waitForFunction(() => document.body.textContent.includes("Your unsaved edits remain open"));
    assert.equal(await page.$eval(input, element => element.value), `unsaved ${mode} text`);
    assert.equal(await page.$eval(input, element => element.getBoundingClientRect().height > 0), true, "Unsaved text must remain visible and copyable after its checkout disappears");
    assert.equal(await page.$(".repo-startup"), null);
    missingPaths.delete(draftPath); worktrees.push(tree);
    await page.locator(mode === "inline" ? ".file-edit-toolbar button::-p-text(Cancel)" : ".editor-tab-close").click();
    await page.locator(".action-dialog-submit").click();
    await page.waitForFunction(selector => !document.querySelector(selector), {}, input);
    missingPaths.add(draftPath); worktrees.splice(worktrees.findIndex(entry => entry.path === draftPath), 1);
    await page.keyboard.down("Control"); await page.keyboard.press("r"); await page.keyboard.up("Control");
    await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main" && !document.querySelector(".worktree-tabbar"));
  }
  console.log("Worktree recovery: occupied main branch navigation, external deletion, permission errors, navigation races and unsaved editors passed");
  const masterPath = "C:/trees/master with spaces";
  worktrees[0].branch = "feature";
  showBranchRefs = false;
  showMaster = true;
  await refresh();
  await page.waitForSelector(".worktree-tabbar > .worktree-shortcut:first-child");
  assert.equal(await page.$eval(".worktree-shortcut", tab => tab.textContent.trim()), "master");
  await holdReply("suggest_worktree_path", primary);
  await page.locator(".worktree-shortcut").click();
  await waitHeld();
  await page.keyboard.press("Escape");
  await releaseReply();
  assert.equal(await page.$(".action-dialog"), null, "Escape cancels a pending folder suggestion");
  await page.locator(".worktree-shortcut").click();
  await page.waitForSelector(".action-dialog");
  assert.match(await page.$eval(".action-dialog", dialog => dialog.textContent), /Open master in a new worktree/);
  assert.equal(await page.$eval(".action-dialog input", input => input.value), "C:/repos/app-master-2");
  await page.keyboard.press("Escape");
  assert.equal(worktrees.length, 1, "Cancelling the shortcut leaves all checkouts alone");
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.textContent.trim()), "feature");
  worktrees[0].branch = "main";
  showBranchRefs = true;
  await refresh();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "main" && !document.querySelector(".worktree-shortcut"));
  await page.keyboard.press("Escape");
  await page.locator(".branch-chip").click();
  await page.locator('button[aria-label="More actions for master"]').click();
  await page.locator('.ref-action-popover button::-p-text(Open in new worktree)').click();
  await page.locator('.action-dialog input').fill(masterPath);
  await page.locator(".action-dialog-submit").click();
  await page.waitForFunction(() => document.querySelector(".branch-chip")?.title === "master");
  assert.equal(await page.$eval(".worktree-tab.active", tab => tab.title), masterPath);
  assert.equal(await page.$eval(".worktree-tab[title='C:/repos/app']", tab => tab.textContent.trim()), "main");
  assert.deepEqual(checkouts, [], "Opening master in a new worktree keeps the existing checkout on its branch");
  await page.locator(".repo-tab:first-child .tab-close").click();
  await page.waitForFunction(() => document.querySelectorAll(".repo-tab").length === 1);
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("gitferry.openTabs"))), [independent]);
  assert.deepEqual(errors, []);
  console.log(`Worktree UI smoke passed: migration, switching, remembering, unopened worktree, MCP checkout paths, reload and repository close. Screenshot: ${screenshot}`);
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  if (browser) await browser.close();
  if (vite) vite.kill();
});
