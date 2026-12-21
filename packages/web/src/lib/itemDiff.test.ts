import {describe, test, expect} from "bun:test";
import {roomDiffLines} from "./itemDiff.js";
describe("roomDiffLines", () => {
  test("unified diffs classify headers, hunks, additions, deletions and context; CRLF is trimmed", () => {
    expect(
      roomDiffLines("--- a/x\r\n+++ b/x\r\n@@ -1,2 +1,2 @@\r\n-old\r\n+new\r\n same\r\n", {
        kind: "update",
        diffFormat: "unified",
      }),
    ).toEqual([
      { kind: "meta", text: "--- a/x" },
      { kind: "meta", text: "+++ b/x" },
      { kind: "hunk", text: "@@ -1,2 +1,2 @@" },
      { kind: "del", text: "-old" },
      { kind: "add", text: "+new" },
      { kind: "ctx", text: " same" },
    ]);
  });

  test("whole-file bodies are additions for a new file and deletions for a removed one", () => {
    expect(roomDiffLines("a\nb", { kind: "add", diffFormat: "content" })).toEqual([
      { kind: "add", text: "a" },
      { kind: "add", text: "b" },
    ]);
    expect(roomDiffLines("gone\n", { kind: "delete", diffFormat: "content" })).toEqual([
      { kind: "del", text: "gone" },
    ]);
  });
});
