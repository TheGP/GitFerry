import test from "node:test";
import assert from "node:assert/strict";
import Prism from "prismjs";
import { LINE_ALIGNMENT_BUDGET } from "../src/diffHighlight.ts";
import { draftLineMapper, parseDiffLines, workingLineMapper } from "../src/diffRows.ts";

test("untracked patches retain literal text and physical line numbers", () => {
  const text = "diff --git a/a b/a\n@@ -4 +20 @@\n-old\n+new\n\n@@ example\n";
  const rows = parseDiffLines({ text }, "untracked");
  assert.deepEqual(rows.map(row => row.line), text.split("\n"));
  assert.deepEqual(rows.map(row => row.newNumber), [1, 2, 3, 4, 5, 6, null]);
  assert.ok(rows.every(row => row.kind === "" && row.oldNumber === null && row.hunkIndex === -1));
});

test("each deletion block maps to its own replacement or next surviving line", () => {
  const text = "@@ -9,7 +9,6 @@\n-before\n+after\n+extra\n gap\n-old a\n-old b\n+replacement\n middle\n-drop\n end\n@@ -41,2 +39,0 @@\n-end a\n-end b\n";
  const rows = parseDiffLines({ text });
  const deleted = rows.filter(row => row.kind === "deleted");
  assert.deepEqual(deleted.map(row => row.deletionLine), [9, 12, 12, 14, 40, 40]);
  assert.ok(deleted.every(row => row.newNumber === null), "Deletions still belong to the old side of the diff");
});

test("staged navigation follows unstaged insertions, replacements and deletions across hunks", () => {
  const text = "@@ -0,0 +1,2 @@\n+first\n+second\n@@ -5,4 +7,3 @@\n before\n-old a\n-old b\n+new\n after\n@@ -20,2 +20,0 @@\n-gone\n-also gone\n";
  const mapLines = workingLineMapper({ text, truncated: false });
  assert.deepEqual(mapLines([1, 4, 5, 6, 7, 8, 19, 20, 21, 22, 40]), [3, 6, 7, 8, 8, 9, 20, 21, 21, 21, 39]);
  assert.deepEqual(mapLines([6, 6, 8]), [8, 8, 9]);
  assert.deepEqual(mapLines([]), []);
  assert.throws(() => workingLineMapper({ text, truncated: true }), /unstaged diff is too large/);
});

test("reindentation keeps distinct positions and a shorter replacement clamps to its last line", () => {
  const text = "@@ -7,5 +7,5 @@\n start\n-  load()\n-  run()\n-  write()\n+    load()\n+    run()\n+    write()\n end\n@@ -21,3 +21,2 @@\n-a\n-b\n-c\n+x\n+y\n";
  const map = workingLineMapper({ text, truncated: false });
  assert.deepEqual(map([10, 8, 9, 21, 22, 23, 24]), [10, 8, 9, 21, 22, 22, 23]);
  assert.deepEqual(draftLineMapper("load(1);\nwrite();", { text: "load(2);" })([1, 2]), [1, 1]);
});

test("draft mapping uses the clicked source and invalidates on either text change", () => {
  const draft = { text: "draft header\n  left\n  right\nend\n" };
  const source = "left\r\nright\r\nend\r\n";
  const map = draftLineMapper("left\nright\nend\n", { text: "  left\n  right\nend\n" });
  assert.deepEqual(map([1, 2, 3]), [1, 2, 3]);
  const external = "disk only\nsecond\n" + draft.text;
  assert.deepEqual(draftLineMapper(external, draft)([3, 4, 5, 6]), [1, 2, 3, 4]);
  const staged = draftLineMapper(source, draft);
  assert.equal(draftLineMapper(source, draft), staged);
  assert.deepEqual(staged([3]), [4]);
  assert.deepEqual(draftLineMapper(source, { text: "new\n" + draft.text })([3]), [5]);
});

test("repeated navigation reuses a large patch mapping and a new patch gets its own", () => {
  const patch = { text: "@@ -0,0 +1,60000 @@\n" + "+foo();\n".repeat(60000), truncated: false };
  const map = workingLineMapper(patch);
  assert.deepEqual(map([1, 50]), [60001, 60050]);
  assert.equal(workingLineMapper(patch), map);
  assert.deepEqual(workingLineMapper({ text: "", truncated: false })([1, 50]), [1, 50]);
});

test("comments inserted into reindented blocks preserve matching code in patches and drafts", () => {
  const before = ["  open()", "  scan()", "  close()"];
  const after = ["  // setup", "\topen()", "\tscan()", "  // cleanup", "\tclose()"];
  const patch = { text: ["@@ -1,5 +1,8 @@", "+header", " start", ...before.map(s => "-" + s), ...after.map(s => "+" + s), " end", ""].join("\n"), truncated: false };
  const source = ["start", ...before, "end"].join("\n");
  const draft = { text: ["header", "start", ...after, "end"].join("\n") };
  for (const map of [workingLineMapper(patch), draftLineMapper(source, draft)]) {
    assert.deepEqual(map([1, 2, 3, 4, 5]), [2, 4, 5, 7, 8]);
  }
  assert.deepEqual(draftLineMapper(draft.text, { text: source })([2, 4, 5, 7, 8]), [1, 2, 3, 4, 5]);
});

test("an inserted indented duplicate cannot steal the original line in a draft", () => {
  const source = "if enabled:\n    work()\nreport()\n";
  const draft = { text: "if enabled:\n    work()\n    report()\nreport()\n" };
  assert.deepEqual(draftLineMapper(source, draft)([2, 3]), [2, 4]);
  assert.deepEqual(draftLineMapper(draft.text, { text: source })([4]), [3]);
  const patch = { text: "@@ -3 +3,2 @@\n-report()\n+    report()\n+report()\n", truncated: false };
  assert.deepEqual(workingLineMapper(patch)([3]), [4]);
});

test("wrapping nested code keeps statements aligned across matching braces", () => {
  const before = ["if (ready) {", "  if (valid) {", "    work();", "  }", "  finish();", "}"];
  const after = ["if (enabled) {", ...before.map(line => "  " + line), "}"];
  const source = before.join("\n"), text = after.join("\n");
  // Git can use the old inner brace as context for the new outer brace.
  const patch = ["@@ -1,6 +1,8 @@", ...before.slice(0, 3).map(line => "-" + line),
    ...after.slice(0, 6).map(line => "+" + line), "   }", "-  finish();", " }"].join("\n");
  for (const map of [draftLineMapper(source, { text }), workingLineMapper({ text: patch, truncated: false })]) {
    assert.deepEqual(map([1, 2, 3, 5]), [2, 3, 4, 6]);
  }
  assert.deepEqual(draftLineMapper(text, { text: source })([2, 3, 4, 6]), [1, 2, 3, 5]);
});

test("nested wrapping follows a statement across an intervening changed call", () => {
  const before = ["if (ready) {", "  if (active) {", "    if (valid) {", "      run();", "    }", "    old();", "  }", "  finish();", "}"];
  const after = ["if (outer) {", "  if (inner) {", ...before.map(line => "    " + line.replace("old();", "next();")), "  }", "}"];
  const patch = ["@@ -1,9 +1,13 @@", ...before.slice(0, 4).map(line => "-" + line),
    ...after.slice(0, 10).map(line => "+" + line), "     }", "-    old();", "   }", "-  finish();", " }"].join("\n");
  const source = before.join("\n"), text = after.join("\n");
  for (const map of [draftLineMapper(source, { text }), workingLineMapper({ text: patch, truncated: false })]) {
    assert.deepEqual(map([4, 6, 8]), [6, 8, 10]);
  }
  assert.deepEqual(draftLineMapper(text, { text: source })([6, 8, 10]), [4, 6, 8]);
  // With only one wrapper, the final call competes with a single closing brace.
  const single = ["if (outer) {", ...before.map(line => "  " + line.replace("old();", "next();")), "}"];
  assert.deepEqual(draftLineMapper(single.join("\n"), { text: source })([5, 9]), [4, 8]);
});

test("an unchanged call follows a blank line moved across it", () => {
  const source = "setup();\nrun();\n\nfinish();", text = "setup();\n\nrun();\nfinish();";
  const patch = "@@ -1,4 +1,4 @@\n setup();\n-run();\n \n+run();\n finish();";
  for (const map of [draftLineMapper(source, { text }), workingLineMapper({ text: patch, truncated: false })]) {
    assert.deepEqual(map([1, 2, 4]), [1, 3, 4]);
  }
  assert.deepEqual(draftLineMapper(text, { text: source })([3]), [2]);
});

function checkNavigation(before: string[], after: string[], from: number[], to: number[]) {
  function check(left: string[], right: string[], lines: number[], expected: number[]) {
    const text = [`@@ -1,${left.length} +1,${right.length} @@`, ...left.map(line => "-" + line), ...right.map(line => "+" + line)].join("\n");
    assert.deepEqual(workingLineMapper({ text, truncated: false })(lines), expected);
    assert.deepEqual(draftLineMapper(left.join("\n"), { text: right.join("\n") })(lines), expected);
  }
  check(before, after, from, to);
  check(after, before, to, from);
}

test("a call moved across a blank line preserves neighboring edited calls", () => {
  const before = ["start();", "configureA(1);", "reset();", "", "prepareB(1);", "runB(1);", "saveB(1);", "end();"];
  const after = ["start();", "configureA(2);", "runA(2);", "", "reset();", "runB(2);", "saveB(2);", "end();"];
  checkNavigation(before, after, [2, 3, 6, 7], [2, 5, 6, 7]);
});

test("insertions inside a nested condition preserve the edited call outside it", () => {
  const before = ["if (ready) {", "  if (valid) {", "    work();", "  }", "  send(1);", "  save(1);", "  finish();", "}"];
  const after = ["if (enabled) {", "  if (ready) {", "    if (valid) {", "      work();", "      audit();",
    "      trace();", "      report();", "    }", "    send(2);", "    finish();", "  }", "}"];
  checkNavigation(before, after, [3, 4, 5, 7], [4, 8, 9, 10]);
});

test("a repeated call after an insertion stays in its own group", () => {
  const before: string[] = [], after: string[] = [], from: number[] = [], to: number[] = [];
  for (let i = 0; i < 60; i++) {
    from.push(before.length + 1);
    to.push(after.length + 1);
    if (i !== 30) {
      from.push(before.length + 2);
      to.push(after.length + 3);
    }
    before.push(`prepare(${i}, false);`, "commit();", "");
    after.push(`  prepare(${i}, true);`, `  verify(${i});`, i === 30 ? "  rollback();" : "  commit();", "");
  }
  checkNavigation(before, after, from, to);
});

test("an extra call to the same logger cannot steal an edited or unchanged message", () => {
  const source = ["const size = 10;", 'logger.info("size", size);'];
  const edited = 'logger.info("size", size, unit);';
  checkNavigation(source, ["const size = 20;", edited, 'logger.info("finished");'], [1, 2], [1, 2]);
  checkNavigation(source, ["const size = 20;", 'logger.info("started");', edited], [1, 2], [1, 3]);

  const before: string[] = [], after: string[] = [], from: number[] = [], to: number[] = [];
  for (let i = 0; i < 60; i++) {
    if (i !== 30) {
      from.push(before.length + 2);
      to.push(after.length + (i % 2 ? 3 : 2));
    }
    before.push(`load(${i});`, 'log("loaded");', "");
    const message = i === 30 ? '  log("skipped");' : '  log("loaded");', extra = '  log("elapsed", timer);';
    after.push(`  read(${i});`, ...(i % 2 ? [extra, message] : [message, extra]), "");
  }
  checkNavigation(before, after, from, to);
});

test("an isolated matching method name cannot shift unrelated replacements", () => {
  const lines = Array.from({ length: 500 }, (_, i) => i + 3);
  const before = ['logger.info("start");', 'logger.warn("finish");',
    ...lines.map((_, i) => `output[${i}] = oldValues[${i}];`)];
  const after = ['logger.debug("start");', 'logger.info("finish");',
    ...lines.map((_, i) => `output[${i}] = newValues[${i}];`), "output[500] = newValues[500];"];
  checkNavigation(before, after, lines, lines);
});

test("ambiguous calls use the whole statement including quoted commas and later arguments", () => {
  checkNavigation(['router.register(scope, "/upload", uploadHandler);'],
    ['router.register(scope, "/health", healthHandler);', 'router.register(uploadScope, "/upload", uploadHandler);'], [1], [2]);
  checkNavigation(['router.register(PUBLIC, "/upload", uploadHandler);'],
    ['router.register(PUBLIC, "/health", healthHandler);', 'router.register(PRIVATE, "/upload", uploadHandler);'], [1], [2]);
  checkNavigation(['log(context, "upload completed", itemId);'],
    ['log(context, "startup");', 'log(requestContext, "upload completed", itemId);'], [1], [2]);
  checkNavigation(["const size = 10;", 'logger.info("batch, size", size);'],
    ["const size = 20;", 'logger.info("batch, started");', 'logger.info("batch, size", size, unit);'], [1, 2], [1, 3]);
  checkNavigation(["const id = 1;", 'log(id, "started");', 'log(id, "finished");'],
    ["const id = 2;", 'log(id, "queued");', 'log(id, "started", time);', 'log(id, "finished", elapsed);'], [1, 2, 3], [1, 3, 4]);
});

test("route navigation follows renamed paths and distinguishes methods on the same path", () => {
  for (const [before, edited, extra] of [
    ['GET, "/orders", listOrders', 'GET, "/v2/orders", listOrders', 'POST, "/orders", createOrder'],
    ['GET, "/items", unavailable', 'GET, "/items", listItems', 'POST, "/items", unavailable'],
  ]) {
    const call = (args: string) => `router.register(${args});`;
    checkNavigation([call(before)], [call(extra), call(edited)], [1], [2]);
    checkNavigation([call(before)], [call(edited), call(extra)], [1], [1]);
  }
});

const budgetLog = (value: number) => `log(id, ${value}); //`.padEnd(1000, "x");

test("registration identity survives neighboring insertions in either order with or without word comparisons", () => {
  for (const [original, edited, extra, receiver = "registry"] of [
    ["events.open, open", "events.open, openWithTracing", "events.close, open"],
    ["events.open, open", "events.open, open, options", "events.close, open"],
    ["openEvent, onOpen", "openEvent, onOpen, eventOptions", "closeEvent, onOpen"],
    ['"ready", onReady, captureOptions', '"ready", onReadyV2, passiveOptions', '"closed", onReady, captureOptions'],
    ['"ready", handlers.log, options', '"ready", handlers.start, options', '"closed", handlers.log, options'],
    ['"ready", handlers.log, options', '"ready", handlers.start, debugOptions', '"closed", handlers.log, options'],
    ['"ready", log, options', '"ready", audit, options', '"closed", log, options'],
    ['"ready", logEvent, options', '"ready", auditEvent, options', '"closed", logEvent, options'],
    ['"ready", log, logOptions', '"ready", audit, auditOptions', '"closed", log, logOptions'],
    ['"ready", log, logOpts', '"ready", audit, auditOpts', '"closed", log, logOpts'],
    ['"ready", log, logLevel', '"ready", audit, auditLevel', '"closed", log, logLevel'],
    ['"team", load, loadHandler', '"project", load, loadHandler', '"team", health, healthHandler'],
    ['"ready", handlers.log, logOptionsV2', '"ready", handlers.audit, auditOptionsV2', '"closed", handlers.log, logOptionsV2'],
    ['"ready", writeLog, writeLogOptions', '"ready", writeAudit, writeAuditOptions', '"closed", writeLog, writeLogOptions'],
    ['"ready", logHandler, logHandlerOptions', '"ready", auditHandler, auditHandlerOptions', '"closed", logHandler, logHandlerOptions'],
    ['"ready", handlers.log, logOptions', '"ready", handlers.audit, auditOptions', '"closed", handlers.log, logOptions'],
    ["Events.Open, log, options", "Events.Open, audit, auditOptions", "Events.Close, log, options"],
    ["Events.Open, log, logOptions", "Events.Open, audit, auditOptions", "Events.Close, log, logOptions"],
    ["Events.Open, log, logConfig", "Events.Open, audit, auditConfig", "Events.Close, log, logConfig"],
    ["Events.Open, log, logOptionsV2", "Events.Open, audit, auditOptionsV2", "Events.Close, log, logOptionsV2"],
    ["Events.Open, log, options", "Events.Open, metrics.recordMetrics, debugOptions", "Events.Close, log, options"],
    ["Events.Open, log, options", "Events.Open, metrics.recordCount, debugOptions", "Events.Close, log, options"],
    ["topics.open, log, options", "topics.open, metrics.recordMetrics, debugOptions", "topics.close, log, options"],
    ["Events.Open, logHandler, options", "Events.Open, auditHandler, debugOptions", "Events.Close, logHandler, options"],
    ["Events.Open, handlers.log, options", "Events.Open, handlers.audit, debugOptions", "Events.Close, handlers.log, options"],
    ["Events.Open, fallback, options", "Events.Open, onOpen, options", "Events.Close, fallback, options"],
    ["Events.Open, fallback, config", "Events.Open, onOpen, config", "Events.Close, fallback, config"],
    ['Events.Open, fallback, { label: "handler" }', 'Events.Open, onOpen, { label: "handler" }', 'Events.Close, fallback, { label: "handler" }'],
    ["Events.Open, handlers.log, opts", "Events.Open, handlers.open, opts", "Events.Close, handlers.log, opts"],
    ["openEvent, log, { once: true }", "openEvent, open, { once: false }", "closeEvent, log, { once: true }"],
    ["openEvent, handlers.log, options", "openEvent, handlers.open, options", "closeEvent, handlers.log, options"],
    ["Events.Open, handlers.log, options", "Events.Open, handlers.open, debugOptions", "Events.Close, handlers.log, options"],
    ["events.open, logHandler, options", "events.open, auditHandler, options", "events.close, logHandler, options"],
    ["Events.Open, logHandler, options", "Events.Open, auditHandler, options", "Events.Close, logHandler, options"],
    ["events.open, logHandler, options", "events.open, openHandler, options", "events.close, logHandler, options"],
    ["Events.Open, logHandler, options", "Events.Open, openHandler, debugOptions", "Events.Close, logHandler, options"],
    ["Events.Open, logHandler, { trace: false }", "Events.Open, openHandler, { trace: true }", "Events.Close, logHandler, { trace: false }"],
    ["Topics.Open, log, options", "Topics.Open, audit, debugOptions", "Topics.Close, log, options"],
    ["Topics.Open, logEvent, options", "Topics.Open, auditEvent, options", "Topics.Close, logEvent, options"],
    ["topics.open, logEvent, options", "topics.open, auditEvent, options", "topics.close, logEvent, options"],
    ["topics.open, Handlers.log, options", "topics.open, Handlers.audit, options", "topics.close, Handlers.log, options"],
    ["topics.open, handlers.log, options", "topics.open, handlers.audit, options", "topics.close, handlers.log, options"],
    ["scope, Signals.Ready, notify", "newScope, Signals.Ready, notify", "scope, Signals.Closed, notify"],
    ["EventScope.Admin, Events.Upload, handleUpload", "EventScope.Member, Events.Upload, handleUpload", "EventScope.Admin, Events.Health, handleHealth"],
    ["EventScope.Admin, Events.Upload, save", "EventScope.Member, Events.Upload, save", "EventScope.Admin, Events.Health, save"],
    ["Events.Open, handlers.logEvent, logOptions", "Events.Open, handlers.auditEvent, auditOptions", "Events.Close, handlers.logEvent, logOptions"],
    ["Events.Upload, handlers.writeLog, writeLogOptions", "Events.Upload, handlers.audit, auditOptions", "Events.Health, handlers.writeLog, writeLogOptions"],
    ["group, signals.ready, notify", "newGroup, signals.ready, notify", "group, signals.closed, notify"],
    ["scopes.user, Events.UserCreated, create", "scopes.system, Events.UserCreated, create", "scopes.user, Events.UserDeleted, cleanup"],
    ["Events.Public, fallback, options", "Events.Public, publish, options", "Events.Private, fallback, options"],
    ["openEvent, log, config", "openEvent, open, config", "closeEvent, log, config"],
    ["openEvent, log, logLevel", "openEvent, audit, auditLevel", "closeEvent, log, logLevel"],
    ["AppEvents.Open, log, logContext", "AppEvents.Open, audit, auditContext", "AppEvents.Close, log, logContext"],
    ["openEvent, log, { once: true }", "openEvent, open, { once: true }", "closeEvent, log, { once: true }"],
    ['"ready", onReady', "'ready', onReadyV2", 'ready, onReady'],
    ['"locale", "en", isLocale', '"locale", "fr", isLocale', '"language", "en", isLocale', "preferences"],
    ['"locale", "en", isLocale', '"locale", "fr", isLocale', '"language", "en", isLocale', "prefs"],
    ['"mode", "dark", validate', '"mode", "light", check', '"theme", "dark", validate', "prefs"],
    ['"mode", "dark", validate', '"mode", "light", check', '"theme", "dark", validate', "settings"],
    ['"mode", "dark", validate', '"mode", "light", validate', '"theme", "dark", validate', "settings"],
    ['"mode", "dark", validateString', '"mode", "light", checkString', '"theme", "dark", validateString', "settings"],
    ['"mode", "dark", validators.validate', '"mode", "light", validators.check', '"theme", "dark", validators.validate', "settings"],
    ['"theme", "dark", validateTheme', '"theme", "light", checkTheme', '"defaultTheme", "dark", validateTheme', "settings"],
    ['"public", "404", showNotFound', '"private", "404", showNotFound', '"public", "500", showError', "errors"],
    ['"public", "404", parseNotFound', '"private", "404", parseNotFound', '"public", "500", parseServerError', "errors"],
    ['"public", "404", parseError', '"private", "404", parseError', '"public", "500", parseError', "errors"],
    ['"public", "404", report', '"private", "404", report', '"public", "500", report', "errors"],
    ['"team-admin", "404", report', '"team-member", "404", report', '"team-admin", "500", report', "errors"],
    ['"teamAdmin", "404", report', '"teamMember", "404", report', '"teamAdmin", "500", report', "errors"],
    ['"teamAdmin", "404", reportNumber', '"teamMember", "404", reportNumber', '"teamAdmin", "500", reportNumber', "errors"],
    ['"locale", "en", isLocale', '"locale", "fr", isLocale', '"language", "en", isLanguage', "settings"],
    ['"locale", "en", isLocale', '"locale", "fr", isLocale', '"language", "en", isLanguage', "prefs"],
    ['"locale", "en", v => locales.has(v)', '"locale", "fr", v => locales.has(v)', '"language", "en", v => languages.has(v)', "settings"],
    ['"public", "upload", checkAccess', '"private", "upload", checkAccess', '"public", "health", checkStatus'],
    ...["checkAccess", "canAccess", "validateAccess"].map(callback => [
      `"team", "upload", ${callback}`, `"project", "upload", ${callback}`, `"team", "health", ${callback}`,
    ]),
    ['"public", "upload", canAccess', '"private", "upload", canAccess', '"public", "health", canReport'],
    ['"pageSize", "10", validateNumber', '"pageSize", "20", validateNumber', '"retryLimit", "10", validateNumber'],
    ['"minSize", "10", validateNumber', '"minSize", "20", validateNumber', '"maxSize", "10", validateNumber'],
    ['"min-size", "10", validateNumber', '"min-size", "20", validateNumber', '"max-size", "10", validateNumber'],
    ['"min-size", "10", parseInt', '"min-size", "20", parseInt', '"max-size", "10", parseInt', "settings"],
    ['"minSize", "10", parseBytes', '"minSize", "auto", parseBytes', '"maxSize", "10", parseBytes', "settings"],
    ['"minSize", "10", parseBytes', '"minSize", "20", parseBytes', '"maxSize", "10", parseBytes', "settings"],
    ['"cacheSize", "10", validateNumber', '"cacheSize", "20", validateNumber', '"cacheLimit", "10", validateNumber'],
    ...["parseInt", "Number", "BigInt", "parseNumber", "validateInteger"].map(parser => [
      `"minSize", "10", ${parser}`, `"minSize", "20", ${parser}`, `"maxSize", "10", ${parser}`, "settings",
    ]),
    ['"minScale", "1.5", parseFloat', '"minScale", "2.5", parseFloat', '"maxScale", "1.5", parseFloat'],
    ['"locale", "en", validateLocale', '"locale", "fr", validateLocale', '"fallbackLocale", "en", validateLocale', "preferences"],
    ['"locale", "en", isLocale', '"locale", "fr", isLocale', '"fallbackLocale", "en", isLocale', "preferences"],
    ["scope, Events.Open, onOpen", "newScope, Events.Open, onOpen", "scope, Events.Close, onClose"],
    ["scopes.public, uploadEvent, save", "scopes.private, uploadEvent, save", "scopes.public, healthEvent, ping"],
    ["scopes.public, uploadEvent, save", "scopes.private, uploadEvent, save", "scopes.public, healthEvent, save"],
    ["groups.public, uploadEvent, save", "groups.private, uploadEvent, save", "groups.public, healthEvent, save"],
    ['"team-admin", "upload", audit', '"team-member", "upload", audit', '"team-admin", "health", audit'],
    ["scope, events.upload, { handler: save }", "newScope, events.upload, { handler: save }", "scope, events.health, { handler: ping }"],
    ["scope, events.upload, { handler }", "newScope, events.upload, { handler }", "scope, events.health, { handler }"],
    ['scope, "upload", { handler: save }', 'newScope, "upload", { handler: save }', 'scope, "health", { handler: ping }'],
    ['scope, "upload", { callback: save }', 'newScope, "upload", { callback: save }', 'scope, "health", { callback: ping }'],
    ['"retryLimit", 3, validateNumber', '"retryLimit", 5, validateLimit', '"pageSize", 3, validateNumber', "preferences"],
    ['"retryLimit", 3, limit', '"retryLimit", 5, checkLimit', '"pageSize", 3, limit', "config"],
    ['scope, "upload", send', 'newScope, "upload", sendV2', 'scope, "health", health'],
    ['"public", false, validate', '"public", true, validate', '"private", false, validate', "settings"],
    ['"team", "upload", save', '"project", "upload", save', '"team", "health", ping', "bus"],
    ['"team", "upload", handlers.upload', '"project", "upload", handlers.upload', '"team", "health", handlers.health'],
    ['"team", "upload", teamHandlers.upload', '"project", "upload", teamHandlers.upload', '"team", "health", teamHandlers.health'],
    ["groups.team, uploadEvent, save", "groups.project, uploadEvent, save", "groups.team, healthEvent, ping"],
    ["scope, upload, save", "newScope, upload, save", "scope, health, ping"],
    ["groups.team, Events.Upload, save", "groups.project, Events.Upload, save", "groups.team, Events.Health, ping"],
    ['"locale", "en", isLocale', '"locale", "fr", isLocale', '"fallbackLocale", "en", isLocale'],
    ["scope, uploadEvent, save", "newScope, uploadEvent, save", "scope, healthEvent, save"],
    ['"public", "upload", save', '"private", "upload", save', '"public", "health", health'],
    ['"public", "upload", checkUpload', '"private", "upload", checkUpload', '"public", "health", checkHealth'],
    ['"public", "upload", handleUpload', '"private", "upload", handleUpload', '"public", "health", handleHealth'],
    ['"public", "upload", persist', '"private", "upload", persist', '"public", "health", ping'],
    ['scope, "upload", save', 'newScope, "upload", save', 'scope, getHealthEvent(), ping'],
    ['scope, "upload", save', 'newScope, "upload", saveV2', 'scope, health'],
    ['"team", Events.Upload, save', '"project", Events.Upload, save', '"team", Events.Health, ping'],
    ['"team", events.upload, handleUpload', '"project", events.upload, handleUpload', '"team", events.health, handleHealth'],
    ['"team", stream.upload, handleUpload', '"project", stream.upload, handleUpload', '"team", stream.health, handleHealth'],
    ['"team", stream.upload, uploadFile', '"project", stream.upload, uploadFile', '"team", stream.health, checkHealth'],
    ['"org.events.admin", stream.upload, handleUpload', '"org.events.member", stream.upload, handleUpload', '"org.events.admin", stream.health, handleHealth'],
    ["org.events.open, log, logLevel", "org.events.open, audit, auditLevel", "org.events.close, log, logLevel"],
    ...["loadConfigHandler", "loadSettingsListener", "loadOptionsCallback"].map(callback => [
      `"team", stream.load, ${callback}`, `"project", stream.load, ${callback}`, '"team", stream.health, handleHealth',
    ]),
    ['"ready", handlers.load, loadConfig', '"ready", handlers.save, saveConfig', '"closed", handlers.load, loadConfig'],
    ['"team", stream.upload, handleUploadWithOptions', '"project", stream.upload, handleUploadWithOptions', '"team", stream.health, handleHealth'],
    ['"team", stream.write, writeLog', '"project", stream.write, writeLog', '"team", stream.audit, auditLog'],
    ['"team", stream.options, handleOptions', '"project", stream.options, handleOptions', '"team", stream.health, handleHealth'],
    ...[["team", "project"], ["event-admin", "event-member"], ["topic-admin", "topic-member"]].flatMap(([scope, moved]) =>
      [["handleUpload", "handleHealth"], ["uploadHandler", "healthHandler"], ["uploadListener", "healthListener"], ["handleUploadV2", "handleHealthV2"]]
        .map(([upload, health]) => [
          `"${scope}", stream.upload, ${upload}`, `"${moved}", stream.upload, ${upload}`, `"${scope}", stream.health, ${health}`,
        ])),
    ['"team", uploadEvent, save', '"project", uploadEvent, save', '"team", healthEvent, ping'],
    ['"team", upload, handleUpload', '"project", upload, handleUpload', '"team", health, handleHealth'],
    ['"team", events.upload, save', '"project", events.upload, save', '"team", events.health, ping'],
    ['"team", Events.Upload, save', '"project", Events.Upload, save', '"team", Events.Health, save'],
    ['scope, "open", onOpen', 'scope, "open", onOpenV2', 'scope, open, onOpen'],
    ['primary, "upload", save', 'primary, "upload", saveNew', 'secondary, "upload", backup'],
    ['"GET", "/customers", listCustomers', '"GET", "/accounts", listCustomers', '"HEAD", "/customers", listCustomers'],
    ['GET, "/users", match(/^api\\//), listUsers', 'GET, "/members", match(/^api\\//), listUsers',
      'GET, "/stats", match(/^api\\//), getStats'],
    ['GET, "/users", listUsers', 'GET, "/members", listUsers', 'GET, "/v2/users", listV2'],
    ['GET, "/users", listUsers', 'GET, "/v2/users", auth, listUsers', 'GET, "/stats", listUsers'],
    ['GET, "/users", wrap(listUsers, opts)', 'GET, "/members", wrap(listUsers, opts)', 'GET, "/v2/users", wrap(listV2, opts)'],
  ]) {
    const call = (args: string) => `${receiver}.register(${args});`;
    for (const exhausted of [false, true]) {
      const before = exhausted ? [budgetLog(1), "// registrations"] : [];
      const after = exhausted ? [budgetLog(2), budgetLog(3), "// registrations"] : [];
      const source = [...before, call(original)];
      checkNavigation(source, [...after, call(extra), call(edited)], [source.length], [after.length + 2]);
      checkNavigation(source, [...after, call(edited), call(extra)], [source.length], [after.length + 1]);
    }
  }
});

test("registration navigation follows the edited argument with or without an unchanged neighbor", () => {
  for (const [receiver, neighbor, original, edited, extra] of [
    ...["settings", "flags", "env", "cli.options", "registry"].map(receiver =>
      [receiver, '"chunkSize", "25", parseBytes', '"cacheSize", "10", parseBytes', '"cacheSize", "20", parseBytes', '"cacheLimit", "10", parseBytes']),
    ["flags", '"maxSize", "30", parseBytes', '"minSize", "10", parseBytes', '"minSize", "auto", parseBytes', '"maxSize", "10", parseBytes'],
    ["settings", '"interval", "30", parseDuration', '"delay", "10", parseDuration', '"delay", "20", parseDuration', '"timeout", "10", parseDuration'],
    ["settings", '"interval", "30", parseDuration', '"delay", "250", parseDuration', '"delay", "500", parseDuration', '"timeout", "250", parseDuration'],
    ["settings", '"chunkSize", "25", parseBytes', '"cacheSize", "10", parseBytes', '"cacheSize", "20", parseMegabytes', '"cacheLimit", "10", parseBytes'],
    ["errors", '"api-guest", "404", parseResponse', '"api-admin", "404", parseResponse', '"api-member", "404", parseResponse', '"api-admin", "500", parseResponse'],
    ["errors", '"guest", "404", parseNotFound', '"public", "404", parseNotFound', '"private", "404", parseNotFound', '"public", "500", parseServerError'],
    ["flags", '"chunkSize", "128", parseBytes', '"cacheSize", "256", parseBytes', '"cacheSize", "512", parseBytes', '"cacheLimit", "256", parseBytes'],
    ["config.errors", '"guest", "403", parseError', '"public", "404", parseError', '"private", "404", parseError', '"public", "500", parseError'],
    ["errors", '"guest", "403", parseError', '"public", "404", parseError', '"private", "404", parseError', '"public", "500", parseError'],
    ["errors", '"api-guest", "404", parseError', '"api-admin", "404", parseError', '"api-member", "404", parseError', '"api-admin", "500", parseError'],
    ["errors", '"guest", "404", parseNotFound', '"public", "404", parseNotFound', '"private", "404", parseNotFound', '"public", "default", parseFallback'],
    ["settings", '"cache-limit", "10", parseBytes', '"cache-size", "10", parseBytes', '"cache-size", "auto", parseBytes', '"cache-max", "10", parseBytes'],
    ["bus", "EventScope.Guest, uploadEvent, handleUpload", "EventScope.Admin, uploadEvent, handleUpload", "EventScope.Member, uploadEvent, handleUpload", "EventScope.Admin, healthEvent, handleHealth"],
    ["bus", "EVENT_SCOPE_GUEST, EVENT_UPLOAD, handleUpload", "EVENT_SCOPE_ADMIN, EVENT_UPLOAD, handleUpload", "EVENT_SCOPE_MEMBER, EVENT_UPLOAD, handleUpload", "EVENT_SCOPE_ADMIN, EVENT_HEALTH, handleHealth"],
    ["bus", "scopeRenamedEvent, log, options", "scopeAddedEvent, log, options", "scopeAddedEvent, audit, debugOptions", "scopeRemovedEvent, log, options"],
    ["bus", "guestEventScope, upload, uploadHandler", "teamEventScope, upload, uploadHandler", "projectEventScope, upload, uploadHandler", "teamEventScope, download, downloadHandler"],
    ["bus", "EVENT_SCOPE_RENAMED, log, options", "EVENT_SCOPE_ADDED, log, options", "EVENT_SCOPE_ADDED, audit, debugOptions", "EVENT_SCOPE_REMOVED, log, options"],
    ["bus", "EventChannel.Guest, stream.upload, handleUpload", "EventChannel.Admin, stream.upload, handleUpload", "EventChannel.Member, stream.upload, handleUpload", "EventChannel.Admin, stream.health, handleHealth"],
    ["bus", "Events.Log, handlers.log, options", "Events.Open, handlers.log, options", "Events.Open, handlers.audit, debugOptions", "Events.Close, handlers.log, options"],
    ["bus", "EVENT_LOGIN, trace, debugOptions", "EVENT_OPEN, log, options", "EVENT_OPEN, audit, debugOptions", "EVENT_CLOSE, log, options"],
    ["bus", "guest, EVENT_LOGIN, trace", "team, EVENT_OPEN, log", "project, EVENT_OPEN, log", "team, EVENT_CLOSE, audit"],
    ["bus", '"idle", handlers.trace, traceConfiguration', '"ready", handlers.log, logConfiguration', '"ready", handlers.audit, auditConfiguration', '"closed", handlers.log, logConfiguration'],
    ["bus", '"idle", handlers.log, logOptions', '"ready", handlers.log, logOptions', '"ready", handlers.audit, debugOptions', '"closed", handlers.log, logOptions'],
    ["bus", '"idle", handlers.log, logOptions', '"ready", handlers.log, logOptions', '"ready", handlers.audit, { once: true }', '"closed", handlers.log, logOptions'],
    ["bus", '"guest", stream.save, saveSettings', '"team", stream.save, saveSettings', '"project", stream.save, saveSettings', '"team", stream.health, { handler: ping }'],
    ["bus", "idleEvent, logEvent, options", "openEvent, logEvent, options", "openEvent, auditEvent, debugOptions", "closeEvent, logEvent, options"],
    ["bus", "idleEvent, logEvent, options", "openEvent, logEvent, { once: true }", "openEvent, auditEvent, options", "closeEvent, logEvent, { once: true }"],
    ["bus", "guestEvent, uploadEvent, handleUpload", "teamEvent, uploadEvent, handleUpload", "projectEvent, uploadEvent, handleUpload", "teamEvent, healthEvent, handleHealth"],
    ["bus", '"idle", listeners.log, listenerOptions', '"ready", listeners.log, listenerOptions', '"ready", listeners.audit, captureOptions', '"closed", listeners.log, listenerOptions'],
    ["bus", '"idle", log, options', '"ready", log, options', '"ready", audit, debugOptions', '"closed", log, options'],
    ["bus", '"idle", log, logFormat', '"ready", log, logFormat', '"ready", audit, auditFormat', '"closed", log, logFormat'],
    ["bus", '"idle", trace, traceOptionsDefault', '"ready", log, logOptionsDefault', '"ready", audit, auditOptionsDefault', '"closed", log, logOptionsDefault'],
    ["bus", '"guest", upload, uploadHandlerV2', '"team", upload, uploadHandlerV2', '"project", upload, uploadHandlerV2', '"team", download, downloadHandlerV2'],
    ["bus", '"guest", upload, uploadFile', '"team", upload, uploadFile', '"project", upload, uploadFile', '"team", download, downloadFile'],
    ["bus", '"guest", stream.load, loadConfigHandler', '"team", stream.load, loadConfigHandler', '"project", stream.load, loadConfigHandler', '"team", stream.health, healthHandler'],
    ["bus", '"guest", stream.save, saveSettings', '"team", stream.save, saveSettings', '"project", stream.save, saveSettings', '"team", stream.health, handleHealth'],
  ]) {
    const call = (args: string) => `${receiver}.register(${args});`;
    for (const prefix of [[], [call(neighbor)]]) {
      const before = [...prefix, call(original)], line = before.length;
      checkNavigation(before, [...prefix, call(extra), call(edited)], [line], [line + 1]);
      checkNavigation(before, [...prefix, call(edited), call(extra)], [line], [line]);
    }
  }
});

test("adjacent scopes disambiguate callbacks in drafts and Git context lines", () => {
  const upload = (scope: string, callback: string) => `bus.register("${scope}", upload, ${callback});`;
  const extra = 'bus.register("team", download, receive);';
  const unrelated = 'other.register("guest", log, trace);';
  checkNavigation([unrelated, 'bus.register("ready", log, trace);'],
    [unrelated, 'bus.register("closed", log, trace);', 'bus.register("ready", audit, record);'], [2], [3]);
  for (const callback of ["send", "configHandler", "handleSettingsChange", "applySettings"]) for (const above of [true, false]) {
    const old = upload("team", callback), edited = upload("project", callback), neighbor = upload("guest", callback);
    const left = above ? [neighbor] : [], right = above ? [] : [neighbor];
    const line = left.length + 1;
    for (const added of [[extra, edited], [edited, extra]]) {
      const expected = line + added.indexOf(edited);
      checkNavigation([...left, old, ...right], [...left, ...added, ...right], [line], [expected]);
      const text = ["@@ -1,2 +1,3 @@", ...left.map(s => " " + s), "-" + old,
        ...added.map(s => "+" + s), ...right.map(s => " " + s)].join("\n");
      assert.deepEqual(workingLineMapper({ text, truncated: false })([line]), [expected]);
    }
  }
});

test("editing a neighboring registration does not change the selected scope or listener", () => {
  for (const [neighbor, changed, original, edited, extra] of [
    ['"team", "sync", start', '"team", "sync", restart', '"team", "upload", save', '"project", "upload", save', '"team", "health", save'],
    ['"ready", audit, options', '"ready", audit, newOptions', '"ready", fallback, options', '"ready", onReady, options', '"closed", fallback, options'],
  ]) {
    const call = (args: string) => `bus.register(${args});`;
    const before = [call(neighbor), call(original)];
    for (const first of [before[0], call(changed)]) {
      checkNavigation(before, [first, call(extra), call(edited)], [1, 2], [1, 3]);
      checkNavigation(before, [first, call(edited), call(extra)], [1, 2], [1, 2]);
    }
    const text = ["@@ -1,2 +1,3 @@", " " + before[0], "-" + before[1], "+" + call(extra), "+" + call(edited)].join("\n");
    assert.deepEqual(workingLineMapper({ text, truncated: false })([2]), [3]);
  }
});

test("route navigation ignores shared callback parameters and trailing comments with or without a word budget", () => {
  for (const exhausted of [false, true]) {
    const before = exhausted ? [budgetLog(1), "// routes"] : [];
    const after = exhausted ? [budgetLog(2), budgetLog(3), "// routes"] : [];
    checkNavigation([...before, 'router.register(PUBLIC, "/reports/monthly", serveReport);'],
      [...after, 'router.register(PUBLIC, "/summary", serveReport);', 'router.register(PRIVATE, "/reports/monthly", serveReport); // staff only'],
      [before.length + 1], [after.length + 2]);
    checkNavigation([...before, 'router.register(PUBLIC, "/upload", upload);'],
      [...after, 'router.register(PUBLIC, "/upload/status", status);', 'router.register(AUTHENTICATED, "/upload", upload);'],
      [before.length + 1], [after.length + 2]);
    checkNavigation([...before, 'router.register(GET, "/users", auth, listUsers);'],
      [...after, 'router.register(GET, "/stats", auth, getStats);', 'router.register(GET, "/v2/users", auth, listUsers);'],
      [before.length + 1], [after.length + 2]);
    for (const ending of [" );", "); /* new API */", "); /* handles /users/* paths */"]) {
      checkNavigation([...before, 'router.register(GET, "/users", listUsers);'],
        [...after, 'router.register(GET, "/stats", getStats);', `router.register(GET, "/v2/users", listUsers${ending}`],
        [before.length + 1], [after.length + 2]);
    }
    checkNavigation([...before, 'router.register("PUT", "/users", updateUser);'],
      [...after, 'router.register("PUT", "/stats", updateStats);', 'router.register("PATCH", "/users", updateUser);'],
      [before.length + 1], [after.length + 2]);
    checkNavigation([...before, 'router.register("GET", "/users", listUsers);'],
      [...after, 'router.register("HEAD", "/users", listUsers);', 'router.register("GET", "/v2/users", listUsers);'],
      [before.length + 1], [after.length + 2]);
    checkNavigation([...before, 'handlers.register(scope, "upload", uploadHandler);'],
      [...after, 'handlers.register(scope, "health", healthHandler);', 'handlers.register(uploadScope, "upload", uploadHandler);'],
      [before.length + 1], [after.length + 2]);

    const orderBody = ["  ship(order);", "});"];
    checkNavigation([...before, "bus.register(orderCreated, (order) => {", ...orderBody],
      [...after, "bus.register(paymentCreated, (payment) => {", "  capture(payment);", "});",
        "bus.register(orderSubmitted, (order) => {", ...orderBody], [before.length + 1], [after.length + 4]);
    checkNavigation([...before, "bus.register(Events.Open, (ctx) => {", "  open(ctx);", "});"],
      [...after, "bus.register(Events.Close, (ctx) => {", "  close(ctx);", "});",
        "bus.register(Events.Open, ctx => {", "  open(ctx);", "});"], [before.length + 1], [after.length + 4]);
    checkNavigation([...before, "bus.register(Events.Open, ctx => {", "  open(ctx);", "});"],
      [...after, "bus.register(Events.Close, ctx => {", "  close(ctx);", "});",
        "bus.register(Events.Open, function (ctx) {", "  open(ctx);", "});"], [before.length + 1], [after.length + 4]);

    const body = ["  return listUsers();", "});"];
    checkNavigation([...before, 'router.register("GET", "/users", async (req, res) => {', ...body],
      [...after, 'router.register("GET", "/stats", async (req, res) => {', "  return listStats();", "});",
        'router.register("get", "/users", async (req, res) => {', ...body], [before.length + 1], [after.length + 4]);
    checkNavigation([...before, 'router.register("GET", "/users", async (req, res) => {', ...body],
      [...after, 'router.register("POST", "/users", async (req, res) => {', "  return createUser();", "});",
        'router.register("GET", "/members", async (req, res) => {', ...body], [before.length + 1], [after.length + 4]);
    for (const quote of ['"', "'"]) {
      checkNavigation([...before, 'router.register("GET", "/users", async (req, res) => {', ...body],
        [...after, 'router.register("GET", "/stats", async (req, res) => {', "  return listStats();", "});",
          `router.register(${quote}GET${quote}, ${quote}/v2/users${quote}, async (request, response) => {`, ...body],
        [before.length + 1], [after.length + 4]);
    }
    checkNavigation([...before, 'router.register(GET, "/v1/users", async (req, res) => {', ...body],
      [...after, 'router.register(GET, "/admin/users", async (req, res) => {', "  return listAdmins();", "});",
        'router.register(GET, "/users", async (request, response) => {', ...body], [before.length + 1], [after.length + 4]);
    for (const [path, params] of [["/users", "req, res, next"], ["/users", "request, response"], ["/v1/users", "request, response"]]) {
      checkNavigation([...before, `router.register(GET, "${path}", async (req, res) => {`, ...body],
        [...after, 'router.register(GET, "/stats", async (req, res) => {', "  return listStats();", "});",
          `router.register(GET, "/v2/users", async (${params}) => {`, ...body], [before.length + 1], [after.length + 4]);
    }
  }
});

test("long whitespace and quoted comment markers keep route matching fast and preserve later arguments", () => {
  for (const args of [`wrap(handler)${" ".repeat(16_000)}, `, `wrap("${")/*".repeat(4_000)}"), `]) {
    const start = performance.now();
    checkNavigation([`router.register(GET, "/users", ${args}users);`],
      [`router.register(GET, "/stats", ${args}stats);`, `router.register(GET, "/v2/users", ${args}users); /* /users/* */`], [1], [2]);
    // Allow ample CI headroom while catching multi-second regex backtracking.
    assert.ok(performance.now() - start < 1_000, "route matching took over a second");
  }
});

test("matching setting keys take priority over matching values", () => {
  checkNavigation(['settings.register("mode", "dark", validate);'],
    ['settings.register("theme", "dark", validate);', 'settings.register("mode", "light", check);'], [1], [2]);
  const source = ['settings.set("width", defaultValue);'];
  const edited = 'settings.set("width", measuredWidth);', extra = 'settings.set("height", defaultValue);';
  checkNavigation(source, [extra, edited], [1], [2]);
  checkNavigation(source, [edited, extra], [1], [1]);
});

test("numeric, enum and constant keys stay with their edited handlers", () => {
  for (const [key, other] of [["404", "500"], ["Status.NotFound", "Status.ServerError"],
    ["api.Status.NotFound", "api.Status.ServerError"], ["api.Status.NotFound", "other.Status.NotFound"],
    ["NOT_FOUND", "SERVER_ERROR"]]) {
    const source = [`handlers.set(${key}, fallbackHandler);`];
    const edited = `handlers.set(${key}, missingHandler);`, extra = `handlers.set(${other}, fallbackHandler);`;
    checkNavigation(source, [extra, edited], [1], [2]);
    checkNavigation(source, [edited, extra], [1], [1]);
  }
});

test("registration keys stay aligned beyond the word comparison budget", () => {
  // The two tied comparisons consume the budget before the first registration.
  const before = [budgetLog(1)], after = [budgetLog(2), budgetLog(3)], from: number[] = [], to: number[] = [];
  assert.equal(before[0].length * (after[0].length + after[1].length), LINE_ALIGNMENT_BUDGET);
  for (let i = 0; i < 1000; i++) {
    from.push(before.length + 2);
    to.push(after.length + 3);
    before.push(`// group ${i}`, `settings.register("source.${i}", options);`);
    after.push(`// group ${i}`, `settings.register("extra.${i}", flags);`, `settings.register("source.${i}", options, meta);`);
  }
  before.push("// catalog", 'router.register(PUBLIC, "/catalog", listEntries);');
  after.push("// catalog", 'router.register(PUBLIC, "/details", showDetails);', 'router.register(PRIVATE, "/catalog", listEntries);');
  from.push(before.length);
  to.push(after.length);
  checkNavigation(before, after, from, to);
});

test("a changed return follows an edited call after an insertion", () => {
  checkNavigation(["send(1);", "return 1;"], ["audit();", "send(2);", "return 2;"], [1, 2], [2, 3]);
});

test("an edited return stays in its switch case when a similar case is added", () => {
  const start = ["switch (type) {", '  case "user":'];
  const end = ["  default:", "    return unknown;", "}"];
  const before = [...start, "    return formatUser(user);", ...end];
  const after = [...start, "    return formatUserV2(user, options);", '  case "guest":', "    return formatUser(guest);", ...end];
  checkNavigation(before, after, [3, 4, 5], [3, 6, 7]);
});

test("an inline default statement starts its own branch", () => {
  const before = ["switch (kind) {", '  case "user":', "    return formatUser(user);", "}"];
  for (const label of ["default: logUnexpected(kind);", "default: /* unknown type */"]) {
    checkNavigation(before, [...before.slice(0, 2), "    return formatUserV2(user, options);", label,
      "    return formatUser(guest);", "}"], [3, 4], [3, 6]);
  }
});

test("commented braces do not hide the next case", () => {
  const before = ["switch (kind) {", '  case "user":', "    return formatUser(user);", "}"];
  for (const comments of [["// if (debug) {", "// }"], ["/*", "if (debug) {", "*/"]]) {
    checkNavigation(before, [...before.slice(0, 2), ...comments, "    return formatUserV2(user, options);",
      '  case "guest":', "    return formatUser(guest);", "}"], [3], [3 + comments.length]);
  }
});

test("inline default properties skip switch tokenization", t => {
  const tokenize = t.mock.method(Prism, "tokenize");
  checkNavigation(["limit: { default: 10 },"], ["limit: { default: 20 },", "offset: { default: 0 },"], [1], [1]);
  assert.equal(tokenize.mock.callCount(), 0);
});

test("a default property does not separate a call from its replacement", () => {
  checkNavigation(["save(record);"], ["configure({", "  default: true,", "});", "save(record, options);"], [1], [4]);
  checkNavigation(["configure({", "  enabled: true", "}, oldOptions);", "save(record);"],
    ["configure({", "  enabled: false,", "  default: getDefault()", "}, newOptions);", "save(record, options);"], [4], [5]);
  checkNavigation(["configure({", "  enabled: true", "}, oldOptions);", "save(record);"],
    ["configure({", "  // fallback", "  default: true,", "  enabled: false", "}, newOptions);", "save(record, options);"], [4], [6]);
});

test("an edited return follows an inserted switch", () => {
  for (const header of ["switch (mode) {", 'switch (path.replace(/^\\//, "")) {']) {
    checkNavigation(["return render(data);"],
      [header, '  case "debug":', "    trace(data);", "    break;", "}", "return render(data, options);"], [1], [6]);
  }
});

test("edited assignments follow their targets across a relocated brace", () => {
  const before = ["if (ready) {", "  if (valid) {", "    work();", "  }", "  state.value = 1;", "  state.saved = false;", "  finish();", "}"];
  const after = ["if (enabled) {", "  if (ready) {", "    if (valid) {", "      work();", "      audit();",
    "      state.value = 2;", "      state.saved = true;", "    }", "    finish();", "  }", "}"];
  checkNavigation(before, after, [3, 5, 6, 7], [4, 6, 7, 9]);
});

test("matching returns in separate blank-delimited branches stay independent", () => {
  const source = "if trial:\n    return True\n\nif suspended:\n    return False\n\nif paid:\n    return allowed()";
  const text = "if trial:\n    return can_preview()\n\nif restricted:\n    return deny()\n\nif subscribed:\n    return True";
  const lines = [2, 4, 5, 7, 8];
  assert.deepEqual(draftLineMapper(source, { text })(lines), lines);
  assert.deepEqual(draftLineMapper(text, { text: source })(lines), lines);
});

test("a relocated brace cannot separate two calls from their replacements", () => {
  const before = ["if (ready) {", "  if (valid) {", "    work();", "  }", "  send(1);", "  save(1);", "  finish();", "}"];
  const after = ["if (enabled) {", "  if (ready) {", "    if (valid) {", "      work();", "      audit();",
    "      send(2);", "      save(2);", "    }", "    finish();", "  }", "}"];
  const patch = ["@@ -1,8 +1,11 @@", ...before.slice(0, 3).map(line => "-" + line),
    ...after.slice(0, 9).map(line => "+" + line), "   }", "-  send(1);", "-  save(1);", "-  finish();", " }"].join("\n");
  const source = before.join("\n"), text = after.join("\n");
  for (const map of [draftLineMapper(source, { text }), workingLineMapper({ text: patch, truncated: false })]) {
    assert.deepEqual(map([3, 5, 6, 7]), [4, 6, 7, 9]);
  }
  assert.deepEqual(draftLineMapper(text, { text: source })([4, 6, 7, 9]), [3, 5, 6, 7]);
});

test("a return value reused in another condition does not merge independent replacements", () => {
  const before = ["if (trial) {", "  return true;", "}", "if (suspended) {", "  return false;", "}", "if (paid) {", "  return isEligible();", "}"];
  const after = ["if (trial) {", "  return canPreview();", "}", "if (restricted) {", "  return deny();", "}", "if (subscribed) {", "  return true;", "}"];
  const rows = ["@@ -1,9 +1,9 @@", " " + before[0]];
  for (const i of [1, 3, 6]) {
    const end = i === 1 ? 2 : i + 2;
    rows.push(...before.slice(i, end).map(line => "-" + line), ...after.slice(i, end).map(line => "+" + line), " }");
  }
  const lines = [2, 4, 5, 7, 8];
  for (const map of [draftLineMapper(before.join("\n"), { text: after.join("\n") }), workingLineMapper({ text: rows.join("\n"), truncated: false })]) {
    assert.deepEqual(map(lines), lines);
  }
});

test("an insertion inside a wrapped condition does not displace a replacement after its brace", () => {
  const before = ["if (ready) {", "  if (valid) {", "    work();", "  }", "  old();", "  finish();", "}"];
  const after = ["if (enabled) {", "  if (ready) {", "    if (valid) {", "      work();", "      audit();", "    }", "    next();", "    finish();", "  }", "}"];
  const patch = ["@@ -1,7 +1,10 @@", ...before.slice(0, 3).map(line => "-" + line),
    ...after.slice(0, 8).map(line => "+" + line), "   }", "-  old();", "-  finish();", " }"].join("\n");
  const source = before.join("\n"), text = after.join("\n");
  for (const map of [draftLineMapper(source, { text }), workingLineMapper({ text: patch, truncated: false })]) {
    assert.deepEqual(map([3, 4, 5, 6]), [4, 6, 7, 8]);
  }
  assert.deepEqual(draftLineMapper(text, { text: source })([4, 6, 7, 8]), [3, 4, 5, 6]);
});

test("replacement blocks consume the same comparison budget", () => {
  const block = ["-old", "+new", " context"];
  const cost = (count: number) => {
    const budget = { remaining: 100 };
    const text = [`@@ -1,${2 * count} +1,${2 * count} @@`, ...Array(count).fill(block).flat()].join("\n");
    workingLineMapper({ text, truncated: false }, budget);
    return 100 - budget.remaining;
  };
  const single = cost(1);
  assert.ok(single > 0);
  assert.equal(cost(3), 3 * single);
});

test("an inserted inner brace does not displace a replacement after the outer brace", () => {
  const before = ["if (ready) {", "  prepare();", "}", "old();", "end();"];
  const after = [...before.slice(0, 2), "  if (live) {", "    run();", "  }", "}", "next();", "end();"];
  const text = "@@ -1,5 +1,8 @@\n if (ready) {\n   prepare();\n+  if (live) {\n+    run();\n+  }\n }\n-old();\n+next();\n end();";
  const draft = draftLineMapper(before.join("\n"), { text: after.join("\n") });
  for (const map of [draft, workingLineMapper({ text, truncated: false })]) {
    assert.deepEqual(map([3, 4, 5]), [6, 7, 8]);
  }
});

test("blank-separated replacements retain their boundaries with limited comparisons", () => {
  const before: string[] = [], after: string[] = [], rows = ["@@ -1,120 +1,180 @@"];
  for (let i = 1; i <= 60; i++) {
    const old = `load(${i});`, next = `read(${i});`, extra = `verify(${i});`;
    before.push(old, "");
    after.push(next, extra, "");
    rows.push("-" + old, "+" + next, "+" + extra, " ");
  }
  const patch = { text: rows.join("\n"), truncated: false };
  const draft = draftLineMapper(before.join("\n"), { text: after.join("\n") });
  for (const map of [draft, workingLineMapper(patch), workingLineMapper(patch, { remaining: 0 })]) {
    assert.deepEqual(map([1, 3, 5, 119]), [1, 4, 7, 178]);
  }
});

test("moved blank lines cannot displace repeated calls after the comparison budget runs out", () => {
  const prefix = (name: string) => Array.from({ length: 120 }, (_, i) => `${name}(${i});`);
  const calls = ["open();", "save();"];
  const before = ["beginOld();", "// a", ...calls, "", ...calls, "", ...calls, "// b", "endOld();"];
  const source = [...prefix("old"), "start();", ...before].join("\n");
  const lines = [124, 125, 127, 128, 130, 131];
  for (const extra of [[], ["cleanup();"]]) for (const middle of [calls, ["open();", "rollback();"]]) {
    const after = ["beginNew();", "", ...calls, "// c", ...middle, "// d", ...calls, "", ...extra, "endNew();"].map(line => "  " + line);
    const text = [...prefix("next"), "start();", ...after].join("\n");
    const patch = [`@@ -1,133 +1,${133 + extra.length} @@`, ...prefix("-old"), ...prefix("+next"), " start();",
      ...before.map(line => "-" + line), ...after.map(line => "+" + line)].join("\n");
    for (const map of [draftLineMapper(source, { text }), workingLineMapper({ text: patch, truncated: false })]) {
      assert.deepEqual(map(lines), lines);
    }
    assert.deepEqual(draftLineMapper(text, { text: source })(lines), lines);
  }
});

test("matching separators survive one missing repeated call in a large refactor", () => {
  const before: string[] = [], after: string[] = [], rows = ["@@ -1,180 +1,240 @@"];
  for (let i = 0; i < 60; i++) {
    const old = [`prepare(${i});`, "commit();"];
    const next = [`  process(${i});`, i === 30 ? "  rollback();" : "  commit();", `  verify(${i});`];
    before.push(...old, "");
    after.push(...next, "");
    rows.push(...old.map(line => "-" + line), ...next.map(line => "+" + line), " ");
  }
  const patch = { text: rows.join("\n"), truncated: false };
  const draft = draftLineMapper(before.join("\n"), { text: after.join("\n") });
  for (const map of [draft, workingLineMapper(patch), workingLineMapper(patch, { remaining: 0 })]) {
    assert.deepEqual(map([5, 92, 176, 179]), [6, 122, 234, 238]);
  }
});

test("custom comparison budgets neither populate nor reuse the default patch cache", () => {
  const patch = { text: "@@ -1 +1 @@\n-old\n+new", truncated: false };
  const limited = workingLineMapper(patch, { remaining: 0 });
  const normal = workingLineMapper(patch);
  assert.notEqual(limited, normal);
  const budget = { remaining: 100 };
  workingLineMapper(patch, budget);
  assert.ok(budget.remaining < 100);
  assert.equal(workingLineMapper(patch), normal);
});

test("an inserted brace cannot absorb the unchanged brace after a hunk", () => {
  const text = "@@ -2,2 +2,3 @@\n+}\n }\n next();\n";
  assert.deepEqual(workingLineMapper({ text, truncated: false })([1, 2, 3]), [1, 3, 4]);
});

test("many replacement blocks retain late reindented anchors", () => {
  const width = 120, groups = 75, end = groups * (width + 1);
  const rows = [`@@ -1,${end + 2} +1,${end + 3} @@`];
  for (let i = 0; i < groups; i++) {
    for (let j = 0; j < width; j++) rows.push(`-  oldKey${j}: ${i},`);
    for (let j = 0; j < width; j++) rows.push(`+  newKey${j}: ${i},`);
    rows.push(`   // section ${i}`);
  }
  rows.push("-  commit()", "-  finish()", "+    // note", "+    commit()", "+    finish()");
  const map = workingLineMapper({ text: rows.join("\n"), truncated: false });
  assert.deepEqual(map([89, end, end + 1, end + 2]), [89, end, end + 2, end + 3]);
});
