import test from "node:test";
import assert from "node:assert/strict";
import { parseDiffLines } from "../src/diffRows.ts";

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
