import { describe, expect, test } from "bun:test";
import { aggregateFileChanges, aggregateFileChangeSummary } from "./fileChangeAggregator";
import { parseUnifiedDiff } from "../diff/parseUnifiedDiff";
import type { AgentMessage, Message, ToolMessage } from "../types";

let _idCounter = 0;
function freshId(): string {
  _idCounter += 1;
  return `t-${_idCounter}`;
}

function tool(
  toolName: string,
  args: Record<string, unknown>,
  status: ToolMessage["status"] = "succeeded",
): ToolMessage {
  return {
    kind: "tool",
    id: freshId(),
    toolName,
    args: JSON.stringify(args),
    status,
    startedAt: 0,
  };
}

function user(text = "hi"): Message {
  return { kind: "user", id: freshId(), text };
}

/** An engine-injected user turn (step-gap steer / goal wakeup). */
function injectedUser(text = "continue"): Message {
  return { kind: "user", id: freshId(), text, injected: true };
}

describe("aggregateFileChanges", () => {
  test("returns null when no qualifying tools after last user", () => {
    expect(aggregateFileChanges([user(), tool("Read", { file_path: "a.ts" })])).toBeNull();
  });

  test("returns null when message list is empty", () => {
    expect(aggregateFileChanges([])).toBeNull();
  });

  test("returns null when no user message present (defensive)", () => {
    expect(aggregateFileChanges([tool("Read", { file_path: "a.ts" })])).toBeNull();
  });

  test("counts only changed lines rather than unchanged replacement context", () => {
    const msgs: Message[] = [
      user(),
      tool("Edit", { file_path: "a.ts", old_string: "one\ntwo", new_string: "one\ntwo\nthree" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([{ path: "a.ts", added: 1, removed: 0, count: 1 }]);
  });

  test("injected user turns (steer/wakeup) do NOT reset the aggregation boundary (#9)", () => {
    // A goal-driven task: real user send → edit a.ts → engine wakes itself
    // (injected user) → edit b.ts → wakes again → edit c.ts. All three edits
    // belong to the same user task and must all appear, not just c.ts.
    const msgs: Message[] = [
      user("do the big task"),
      tool("Write", { file_path: "a.ts", content: "x" }),
      injectedUser(),
      tool("Write", { file_path: "b.ts", content: "y" }),
      injectedUser(),
      tool("Write", { file_path: "c.ts", content: "z" }),
    ];
    const paths = (aggregateFileChanges(msgs) ?? []).map((f) => f.path).sort();
    expect(paths).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  test("a REAL user send still resets the boundary (only that turn's edits)", () => {
    const msgs: Message[] = [
      user("first task"),
      tool("Write", { file_path: "old.ts", content: "x" }),
      user("second task"), // real send → new boundary
      tool("Write", { file_path: "new.ts", content: "y" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([
      { path: "new.ts", added: 1, removed: 0, count: 1 },
    ]);
  });

  test("counts Write with no removed lines", () => {
    const msgs: Message[] = [
      user(),
      tool("Write", { file_path: "new.ts", content: "line1\nline2\nline3" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([
      { path: "new.ts", added: 3, removed: 0, count: 1 },
    ]);
  });

  test("NotebookEdit read does not create a file-change preview", () => {
    expect(
      aggregateFileChangeSummary([
        user(),
        tool("NotebookEdit", { file_path: "analysis.ipynb", action: "read" }),
      ]),
    ).toBeNull();
  });

  test("counts NotebookEdit like Edit (new_source / old_source)", () => {
    const msgs: Message[] = [
      user(),
      tool("NotebookEdit", { file_path: "nb.ipynb", old_source: "x", new_source: "x\ny" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([
      { path: "nb.ipynb", added: 1, removed: 0, count: 1 },
    ]);
  });

  test("merges multiple edits to the same path", () => {
    const msgs: Message[] = [
      user(),
      tool("Edit", { file_path: "a.ts", old_string: "a", new_string: "a\nb" }),
      tool("Edit", { file_path: "a.ts", old_string: "c", new_string: "c\nd\ne" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([{ path: "a.ts", added: 3, removed: 0, count: 2 }]);
  });

  test("includes subagent toolCalls", () => {
    const agentMsg: AgentMessage = {
      kind: "agent",
      id: "A",
      description: "do stuff",
      done: true,
      startedAt: 0,
      toolCalls: [tool("Write", { file_path: "from-agent.ts", content: "hello" })],
      textBuffer: "",
      toolCount: 1,
    };
    const msgs: Message[] = [user(), agentMsg];
    expect(aggregateFileChanges(msgs)).toEqual([
      { path: "from-agent.ts", added: 1, removed: 0, count: 1 },
    ]);
  });

  test("excludes failed and cancelled tool calls", () => {
    const msgs: Message[] = [
      user(),
      tool("Edit", { file_path: "a.ts", old_string: "x", new_string: "y" }, "failed"),
      tool("Write", { file_path: "b.ts", content: "z" }, "cancelled"),
    ];
    expect(aggregateFileChanges(msgs)).toBeNull();
  });

  test("excludes Read and Bash tools", () => {
    const msgs: Message[] = [
      user(),
      tool("Read", { file_path: "a.ts" }),
      tool("Bash", { command: "ls" }),
    ];
    expect(aggregateFileChanges(msgs)).toBeNull();
  });

  test("scans only after the last user message", () => {
    const msgs: Message[] = [
      user("first"),
      tool("Edit", { file_path: "old.ts", old_string: "a", new_string: "b" }),
      user("second"),
      tool("Edit", { file_path: "new.ts", old_string: "x", new_string: "y\nz" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([
      { path: "new.ts", added: 2, removed: 1, count: 1 },
    ]);
  });

  test("handles malformed args JSON without crashing", () => {
    const malformed: ToolMessage = { ...tool("Edit", {}), args: "not-json" };
    const msgs: Message[] = [
      user(),
      malformed,
      tool("Write", { file_path: "ok.ts", content: "x" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([{ path: "ok.ts", added: 1, removed: 0, count: 1 }]);
  });

  test("ignores tools missing file_path", () => {
    const msgs: Message[] = [
      user(),
      tool("Edit", { old_string: "a", new_string: "b" }),
      tool("Write", { file_path: "ok.ts", content: "x" }),
    ];
    expect(aggregateFileChanges(msgs)).toEqual([{ path: "ok.ts", added: 1, removed: 0, count: 1 }]);
  });

  test("supports `path` as alias for file_path", () => {
    const msgs: Message[] = [user(), tool("Write", { path: "alias.ts", content: "x\ny" })];
    expect(aggregateFileChanges(msgs)).toEqual([
      { path: "alias.ts", added: 2, removed: 0, count: 1 },
    ]);
  });

  test("returns session-scoped synthetic diffs from tool payloads", () => {
    const msgs: Message[] = [
      user(),
      tool("Write", { file_path: "new.ts", content: "line1\nline2" }),
      tool("Edit", { file_path: "old.ts", old_string: "before", new_string: "after" }),
    ];

    const summary = aggregateFileChangeSummary(msgs);

    expect(summary?.files).toEqual([
      { path: "new.ts", added: 2, removed: 0, count: 1 },
      { path: "old.ts", added: 1, removed: 1, count: 1 },
    ]);
    expect(summary?.sessionDiffs.map((d) => d.path)).toEqual(["new.ts", "old.ts"]);
    expect(summary?.sessionDiffs[0]?.diff).toContain("--- /dev/null");
    expect(summary?.sessionDiffs[0]?.diff).toContain("+++ b/new.ts");
    expect(summary?.sessionDiffs[0]?.diff).toContain("+line2");
    expect(summary?.sessionDiffs[1]?.diff).toContain("--- a/old.ts");
    expect(summary?.sessionDiffs[1]?.diff).toContain("-before");
    expect(summary?.sessionDiffs[1]?.diff).toContain("+after");
  });

  // #5 ①: an Edit that removes a line must surface a `del` line in the parsed
  // diff (not just additions). The interleaving trim keeps the deletion visible.
  test("an Edit that removes a line shows a deletion in the parsed diff", () => {
    const msgs: Message[] = [
      user(),
      tool("Edit", {
        file_path: "x.ts",
        old_string: "keep1\ndrop-me\nkeep2",
        new_string: "keep1\nkeep2",
      }),
    ];
    const summary = aggregateFileChangeSummary(msgs);
    const files = parseUnifiedDiff(summary!.sessionDiffs[0]!.diff);
    const kinds = files.flatMap((f) => f.hunks.flatMap((h) => h.lines.map((l) => l.kind)));
    expect(kinds).toContain("del");
    const delText = files
      .flatMap((f) => f.hunks.flatMap((h) => h.lines))
      .find((l) => l.kind === "del");
    expect(delText?.text).toBe("drop-me");
  });

  test("returns session-scoped synthetic diffs for MultiEdit edits array", () => {
    const msgs: Message[] = [
      user(),
      tool("MultiEdit", {
        file_path: "multi.ts",
        edits: [
          { old_string: "one", new_string: "one\ntwo" },
          { old_string: "three", new_string: "four" },
        ],
      }),
    ];

    const summary = aggregateFileChangeSummary(msgs);

    expect(summary?.files).toEqual([{ path: "multi.ts", added: 2, removed: 1, count: 1 }]);
    // edit 1: "one" → "one\ntwo" — the common "one" line is trimmed to context,
    // so only "+two" is added (interleaved diff, not all-remove-then-all-add).
    expect(summary?.sessionDiffs[0]?.diff).toContain(" one");
    expect(summary?.sessionDiffs[0]?.diff).toContain("+two");
    expect(summary?.sessionDiffs[0]?.diff).not.toContain("-one");
    // edit 2: "three" → "four" — a genuine replacement (no common line).
    expect(summary?.sessionDiffs[0]?.diff).toContain("@@ -1 +1 @@ edit 2");
    expect(summary?.sessionDiffs[0]?.diff).toContain("-three");
    expect(summary?.sessionDiffs[0]?.diff).toContain("+four");
  });

  test("counts ApplyPatch and carries patch content as session diff", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: docs/plan.md",
      "@@",
      "-old line",
      "+new line",
      "+extra line",
      "*** Add File: docs/new.md",
      "+hello",
      "*** End Patch",
    ].join("\n");
    const msgs: Message[] = [user(), tool("ApplyPatch", { patch })];

    const summary = aggregateFileChangeSummary(msgs);

    expect(summary?.files).toEqual([
      { path: "docs/plan.md", added: 2, removed: 1, count: 1 },
      { path: "docs/new.md", added: 1, removed: 0, count: 1 },
    ]);
    expect(summary?.sessionDiffs.map((d) => d.path)).toEqual(["docs/plan.md", "docs/new.md"]);
    expect(summary?.sessionDiffs[0]?.diff).toContain("diff --git a/docs/plan.md b/docs/plan.md");
    expect(summary?.sessionDiffs[0]?.diff).toContain("+extra line");
    expect(summary?.sessionDiffs[1]?.diff).toContain("--- /dev/null");
    expect(summary?.sessionDiffs[1]?.diff).toContain("+++ b/docs/new.md");
    const parsed = parseUnifiedDiff(summary?.sessionDiffs.map((d) => d.diff).join("\n") ?? "");
    expect(parsed.map((f) => f.newPath ?? f.oldPath)).toEqual(["docs/plan.md", "docs/new.md"]);
    expect(parsed[1]?.status).toBe("added");
  });

  test("two edits to the same text produce one net diff without the intermediate value", () => {
    const summary = aggregateFileChangeSummary([
      user(),
      tool("Edit", { file_path: "a.ts", old_string: "original", new_string: "intermediate" }),
      tool("Edit", { file_path: "./a.ts", old_string: "intermediate", new_string: "final" }),
    ]);
    expect(summary?.files).toEqual([{ path: "a.ts", added: 1, removed: 1, count: 2 }]);
    expect(summary?.sessionDiffs).toHaveLength(1);
    const diff = summary!.sessionDiffs[0]!.diff;
    expect(parseUnifiedDiff(diff)).toHaveLength(1);
    expect(diff).toContain("-original");
    expect(diff).toContain("+final");
    expect(diff).not.toContain("intermediate");
  });

  test("an exact reversal has no net files-changed card", () => {
    expect(
      aggregateFileChangeSummary([
        user(),
        tool("Edit", { file_path: "a.ts", old_string: "a", new_string: "b" }),
        tool("Edit", { file_path: "a.ts", old_string: "b", new_string: "a" }),
      ]),
    ).toBeNull();
  });

  test("external attribution preserves its file without attributing reversed relative edits", () => {
    const summary = aggregateFileChangeSummary([
      user(),
      tool("Edit", { file_path: "a.ts", old_string: "a", new_string: "b" }),
      tool("Edit", { file_path: "a.ts", old_string: "b", new_string: "a" }),
      {
        kind: "system",
        id: "external-a",
        text: "done",
        externalFileChanges: {
          sourceId: "external-source",
          cwd: "/repo",
          files: ["a.ts"],
        },
      },
    ]);
    expect(summary?.files).toEqual([
      {
        path: "/repo/a.ts",
        added: 0,
        removed: 0,
        count: 1,
        origin: { kind: "external-agent", sourceId: "external-source", taskCwd: "/repo" },
      },
    ]);
    expect(summary?.sessionDiffs).toEqual([]);
  });

  test("different edit locations remain visible in one file's diff", () => {
    const summary = aggregateFileChangeSummary([
      user(),
      tool("Edit", { file_path: "a.ts", old_string: "first-old", new_string: "first-new" }),
      tool("Edit", { file_path: "a.ts", old_string: "second-old", new_string: "second-new" }),
    ]);
    const diff = summary!.sessionDiffs[0]!.diff;
    const files = parseUnifiedDiff(diff);
    expect(summary?.sessionDiffs).toHaveLength(1);
    expect(files).toHaveLength(1);
    expect(files[0]?.hunks).toHaveLength(2);
    for (const line of ["-first-old", "+first-new", "-second-old", "+second-new"])
      expect(diff).toContain(line);
  });

  test("a newly written file followed by an edit only shows its final added content", () => {
    const summary = aggregateFileChangeSummary([
      user(),
      tool("Write", { file_path: "a.ts", content: "start\nintermediate\nend\n" }),
      injectedUser(),
      tool("Edit", { file_path: "a.ts", old_string: "intermediate", new_string: "final" }),
    ]);
    expect(summary?.files).toEqual([{ path: "a.ts", added: 3, removed: 0, count: 2 }]);
    expect(summary?.sessionDiffs).toHaveLength(1);
    expect(summary?.sessionDiffs[0]?.diff).toContain("--- /dev/null");
    expect(summary?.sessionDiffs[0]?.diff).toContain("+final");
    expect(summary?.sessionDiffs[0]?.diff).not.toContain("intermediate");
  });

  test("MultiEdit composes sequential replacements in a single call", () => {
    const summary = aggregateFileChangeSummary([
      user(),
      tool("MultiEdit", {
        file_path: "a.ts",
        edits: [
          { old_string: "a", new_string: "b" },
          { old_string: "b", new_string: "c" },
        ],
      }),
    ]);
    expect(summary?.files).toEqual([{ path: "a.ts", added: 1, removed: 1, count: 1 }]);
    expect(summary?.sessionDiffs[0]?.diff).toContain("-a");
    expect(summary?.sessionDiffs[0]?.diff).toContain("+c");
    expect(summary?.sessionDiffs[0]?.diff).not.toContain("+b");
    expect(parseUnifiedDiff(summary!.sessionDiffs[0]!.diff)).toHaveLength(1);
  });
});
