import { describe, expect, test } from "bun:test";
import { CodexEventTranslator } from "./event-translator.js";
import { countUnifiedDiff, parseCodexFileChanges } from "./file-changes.js";

const thread = "thread-file-changes";

/** The translator is the only producer of a fileChange tool result: drive it with an item/completed frame. */
function completedFileChange(changes: unknown) {
  const translator = new CodexEventTranslator({ threadId: thread, sessionId: "room" });
  translator.translate({
    method: "turn/started",
    params: { threadId: thread, turn: { id: "t1" } },
  });
  const events = translator.translate({
    method: "item/completed",
    params: {
      threadId: thread,
      turnId: "t1",
      item: { id: "fc-1", type: "fileChange", status: "completed", changes },
    },
  });
  const result = events.find((event) => event.type === "tool_result");
  if (result?.type !== "tool_result") throw Error("no tool_result");
  return result.result;
}

describe("parseCodexFileChanges", () => {
  test("recovers add/delete/update with real diffs from a translated item/completed", () => {
    const update = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n";
    const result = completedFileChange([
      { path: "src/new.ts", kind: { type: "add" }, diff: "line 1\nline 2\n" },
      { path: "src/gone.ts", kind: { type: "delete" }, diff: "bye\n" },
      { path: "src/a.ts", kind: { type: "update", move_path: "src/b.ts" }, diff: update },
    ]);
    expect(result.toolName).toBe("fileChange");
    expect(parseCodexFileChanges(result.result)).toEqual([
      {
        path: "src/new.ts",
        kind: "add",
        diff: "line 1\nline 2\n",
        diffFormat: "content",
        added: 2,
        removed: 0,
      },
      {
        path: "src/gone.ts",
        kind: "delete",
        diff: "bye\n",
        diffFormat: "content",
        added: 0,
        removed: 1,
      },
      {
        path: "src/a.ts",
        kind: "update",
        movePath: "src/b.ts",
        diff: update,
        diffFormat: "unified",
        added: 1,
        removed: 1,
      },
    ]);
  });

  test("a change without a diff keeps only path and kind; nothing is invented", () => {
    expect(parseCodexFileChanges([{ path: "x.md", kind: "update" }])).toEqual([
      { path: "x.md", kind: "update", added: 0, removed: 0 },
    ]);
  });

  test("malformed lists are not treated as file changes", () => {
    expect(parseCodexFileChanges("not json")).toBeUndefined();
    expect(parseCodexFileChanges(JSON.stringify({ path: "a" }))).toBeUndefined();
    expect(parseCodexFileChanges([{ path: "a", kind: { type: "rename" } }])).toBeUndefined();
    expect(parseCodexFileChanges([{ kind: { type: "add" } }])).toBeUndefined();
  });

  test("unified diff counting ignores file headers but keeps content lines that look like them", () => {
    expect(
      countUnifiedDiff("--- a/x\n+++ b/x\n@@ -1 +1 @@\n---removed dashes\n+++added pluses\n"),
    ).toEqual({
      added: 1,
      removed: 1,
    });
  });
});
