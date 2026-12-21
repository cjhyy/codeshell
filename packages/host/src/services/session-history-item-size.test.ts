import { expect, test } from "bun:test";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  sessionItem,
  sessionItemLimits as limits,
  type FoldEvent,
  type SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
import {
  deferHistoryItemOutput,
  fitHistoryItem,
  historyJsonBytes,
} from "./session-history-item-size.js";

// Synthetic placeholder data only: no real paths, prompts or usage figures.
const R = "run-1";
const MiB = 1024 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const valid = (item: SessionItem) => sessionItem.parse(item);

/** Items exactly as the real fold writes them. */
function folded(events: object[]): Record<string, any> {
  const state = createFoldState("s");
  const snapshot = createFoldSnapshot();
  const all = [{ type: "session_started", sessionId: "s", promptTokens: 0, runId: R }, ...events];
  all.forEach((event, n) =>
    applyFoldOps(snapshot, foldEvent(state, { event: event as FoldEvent, ordinal: n + 1 })),
  );
  return snapshot.items[R]!;
}
const call = (id: string, toolName: string, presentation: string, args: object) => ({
  type: "tool_use_start",
  toolCall: { id, toolName, args, presentation },
  runId: R,
});
const result = (id: string, toolName: string, extra: object) => ({
  type: "tool_result",
  result: { id, toolName, ...extra },
  runId: R,
});
const diff = (files: object[]) => ({
  type: "turn_diff",
  turnId: R,
  runId: R,
  cwd: "workspace",
  files,
  trackedPaths: [],
  toolCallIds: [],
  omissions: [],
  complete: true,
});
const fit = (item: SessionItem, max: number) => {
  const fitted = fitHistoryItem(item, max);
  if (!fitted) throw new Error("the item was not reduced");
  expect(fitted.bytes).toBe(bytes(fitted.item));
  expect(fitted.bytes).toBeLessThanOrEqual(max);
  valid(fitted.item);
  return fitted.item as Record<string, any>;
};

test("historyJsonBytes is the UTF-8 size of the serialized value, escapes included", () => {
  const value = { text: '界😀\u0000"\\\n', n: 1 };
  expect(historyJsonBytes(value)).toBe(bytes(value));
  expect(historyJsonBytes("\u0001")).toBe(8);
});

test("deferred output keeps titles, status, errors and lengths, and leaves the item intact", () => {
  const output = "行😀 output\n".repeat(3000);
  const items = folded([
    call("c1", "Bash", "commandExecution", { command: "echo 界" }),
    result("c1", "Bash", { result: output }),
    call("c2", "Bash", "commandExecution", { command: "false" }),
    result("c2", "Bash", { result: "", error: "failed: 界", isError: true }),
    call("c3", "Bash", "commandExecution", { command: "big" }),
    result("c3", "Bash", { result: "x".repeat(70_000) }),
    diff([
      { path: "workspace/a.ts", status: "modified", diff: "@@ a\n+界", added: 1, removed: 0 },
      { path: "workspace/b.ts", status: "added", diff: "@@ b", added: 2, removed: 0 },
    ]),
  ]);
  const command = items.c1 as SessionItem;
  const before = plain(command);
  const deferred = deferHistoryItemOutput(command) as Record<string, any>;
  valid(deferred as SessionItem);
  expect(deferred.result).toMatchObject({
    text: "",
    truncated: true,
    totalLength: Buffer.byteLength(output),
  });
  expect(deferred.result.utf16Length).toBe(output.length);
  expect({ ...deferred, result: null }).toEqual({ ...before, result: null });
  // Nothing of the stored item changed, and nothing is shared that a caller could change.
  expect(command).toEqual(before);

  const failed = deferHistoryItemOutput(items.c2) as Record<string, any>;
  valid(failed as SessionItem);
  expect(failed.error).toEqual(items.c2.error);
  expect(failed.status).toBe("failed");
  // An empty result has nothing to defer.
  expect(failed.result).toEqual(items.c2.result);

  // A field the index already cut keeps the full length it recorded.
  const cut = deferHistoryItemOutput(items.c3) as Record<string, any>;
  valid(cut as SessionItem);
  expect(items.c3.result.totalLength).toBe(70_000);
  expect(cut.result).toEqual({ text: "", truncated: true, totalLength: 70_000 });

  const change = items[R + ":fileChange:turn"];
  const files = (deferHistoryItemOutput(change) as Record<string, any>).files;
  valid({ ...change, files });
  expect(files).toEqual([
    { path: "workspace/a.ts", status: "modified", diffDeferred: true, added: 1, removed: 0 },
    { path: "workspace/b.ts", status: "added", diffDeferred: true, added: 2, removed: 0 },
  ]);
  expect(change.files[0].diff.text).toBe("@@ a\n+界");
});

test("deferred output never hides a question, an approval, an error or a reply", () => {
  const items = folded([
    { type: "session_user_message", text: "request 界", runId: R },
    { type: "approval_requested", runId: R, requestId: "p", toolName: "tool", action: "check" },
    { type: "error", error: "broke: 界", runId: R },
    { type: "agent_start", agentId: "a", description: "task", runId: R },
    { type: "agent_end", agentId: "a", description: "task", text: "agent answer", runId: R },
    { type: "task_update", tasks: [{ id: "1", subject: "a", status: "pending" }], runId: R },
    { type: "text_delta", text: "the reply", runId: R },
    { type: "turn_complete", reason: "completed", text: "the reply", runId: R },
  ]);
  const types = Object.values(items).map((item) => item.type);
  for (const type of ["userMessage", "approval", "notice", "subAgent", "todoList", "agentMessage"])
    expect(types).toContain(type);
  for (const item of Object.values(items)) {
    const before = plain(item);
    expect(deferHistoryItemOutput(item)).toEqual(before);
    expect(item).toEqual(before);
  }
});

test("an item inside the limit is returned as it is", () => {
  const items = folded([{ type: "session_user_message", text: "small", runId: R }]);
  const [item] = Object.values(items) as SessionItem[];
  const fitted = fitHistoryItem(item!, MiB)!;
  expect(fitted.item).toBe(item!);
  expect(fitted.bytes).toBe(bytes(item));
});

test("512 long paths: whole files that fit are kept and the cut is marked", () => {
  const path = (n: number) => `workspace/${"深".repeat(730)}/${String(n).padStart(4, "0")}.ts`;
  expect(path(0).length).toBeGreaterThan(730);
  expect(Buffer.byteLength(path(0))).toBeGreaterThan(2200);
  const items = folded([
    diff(
      Array.from({ length: 512 }, (_, n) => ({
        path: path(n),
        status: "modified",
        diff: "@@ " + n,
        added: n,
        removed: 1,
      })),
    ),
  ]);
  const change = items[R + ":fileChange:turn"] as SessionItem;
  valid(change);
  expect(bytes(change)).toBeGreaterThan(MiB);
  const before = plain(change) as Record<string, any>;
  const fitted = fit(change, MiB - 4096);
  expect(change).toEqual(before as SessionItem);
  expect(fitted.filesTruncated).toBe(true);
  expect(fitted.files.length).toBeGreaterThan(400);
  expect(fitted.files.length).toBeLessThan(512);
  // A prefix of whole entries: no path, count or status was shortened or dropped.
  fitted.files.forEach((file: any, n: number) => {
    const { diff: _, ...kept } = before.files[n];
    expect(file).toEqual({ ...kept, diffDeferred: true });
  });
  const { files: _files, filesTruncated: _cut, ...rest } = fitted;
  const { files: _all, ...original } = before;
  expect(rest).toEqual(original);
  // One more file would not have fitted.
  const next = { ...before.files[fitted.files.length], diffDeferred: true };
  delete next.diff;
  expect(bytes(fitted) + bytes(next) + 1).toBeGreaterThan(MiB - 4096);
});

test("four 64 KiB diffs that escape past the limit become per-file reads", () => {
  const control = '\u0001\u0002"\\'.repeat(limits.largeField / 4);
  const items = folded([
    diff(
      Array.from({ length: 5 }, (_, n) => ({
        path: `workspace/f${n}.bin`,
        status: "modified",
        diff: control,
        added: 9,
        removed: 9,
      })),
    ),
  ]);
  const change = items[R + ":fileChange:turn"];
  valid(change);
  expect(change.files.filter((file: any) => file.diff).length).toBe(4);
  expect(
    change.files.reduce((n: number, file: any) => n + Buffer.byteLength(file.diff?.text ?? ""), 0),
  ).toBe(limits.itemDiffBudget);
  // 256 KiB of diff text, more than 1 MiB once JSON has escaped it.
  expect(bytes(change)).toBeGreaterThan(MiB);
  const fitted = fit(change, MiB - 4096);
  expect(fitted.filesTruncated).toBeUndefined();
  expect(fitted.files).toEqual(
    change.files.map(({ diff: _, ...file }: any) => ({ ...file, diffDeferred: true })),
  );
  expect(bytes(fitted)).toBeLessThan(4096);
});

test("a long task list keeps whole tasks and marks the cut", () => {
  const tasks = Array.from({ length: limits.todoItems }, (_, n) => ({
    id: String(n),
    subject: "务😀".repeat(2700) + n,
    activeForm: "进行".repeat(4000),
    status: "pending",
  }));
  const items = folded([{ type: "task_update", tasks, runId: R }]);
  const [list] = Object.values(items) as SessionItem[];
  valid(list!);
  expect(bytes(list)).toBeGreaterThan(4 * MiB);
  const fitted = fit(list!, MiB);
  expect(fitted.tasksTruncated).toBe(true);
  expect(fitted.tasks.length).toBeGreaterThan(10);
  expect(fitted.tasks).toEqual((list as any).tasks.slice(0, fitted.tasks.length));
  expect(bytes(fitted) + bytes((list as any).tasks[fitted.tasks.length])).toBeGreaterThan(MiB);
});

test("large fields become readable previews that state the full original length", () => {
  const output = ("\u0000\u001f" + "界😀").repeat(4000);
  const error = "错误\u0007".repeat(9000);
  const command = "echo " + "😀\u0001".repeat(10_000);
  const items = folded([
    call("c1", "Bash", "commandExecution", { command }),
    result("c1", "Bash", { result: output, error, isError: true }),
    call("c2", "Bash", "commandExecution", { command: "long" }),
    result("c2", "Bash", { result: "😀".repeat(40_000) }),
  ]);
  const item = items.c1 as Record<string, any>;
  valid(item as SessionItem);
  const before = plain(item);
  const size = bytes(item);
  expect(size).toBeGreaterThan(200 * 1024);
  const fitted = fit(item as SessionItem, 100 * 1024);
  expect(item).toEqual(before);
  for (const [field, full] of [
    ["result", output],
    ["error", error],
  ] as const) {
    const preview = fitted[field];
    expect(preview.truncated).toBe(true);
    expect(preview.totalLength).toBe(Buffer.byteLength(full));
    expect(preview.utf16Length).toBe(full.length);
    expect(preview.text.length).toBeGreaterThan(0);
    // Whole characters only: the preview is a prefix and re-encodes to itself.
    expect(full.startsWith(preview.text)).toBe(true);
    expect(Buffer.from(preview.text).toString()).toBe(preview.text);
  }
  // Identity, status and everything that is not a large field stay as they were.
  for (const field of ["itemId", "turnId", "toolCallId", "toolName", "status", "isError"])
    expect(fitted[field]).toEqual(before[field]);
  // Arguments past the index limit were a serialized preview already; it only gets shorter.
  expect(before.args.totalLength).toBeGreaterThan(limits.largeField);
  expect(fitted.args).toMatchObject({ truncated: true, totalLength: before.args.totalLength });
  expect(before.args.preview.startsWith(fitted.args.preview)).toBe(true);

  // A field the index had already cut keeps its recorded lengths.
  const cut = items.c2.result;
  expect(cut).toMatchObject({ truncated: true, totalLength: 160_000, utf16Length: 80_000 });
  const again = fit(items.c2 as SessionItem, 16 * 1024);
  expect(again.result).toMatchObject({
    truncated: true,
    totalLength: 160_000,
    utf16Length: 80_000,
  });
  expect(cut.text.startsWith(again.result.text)).toBe(true);
  expect(Buffer.from(again.result.text).toString()).toBe(again.result.text);
});

test("an item with nothing left to reduce is refused, never cut silently", () => {
  const option = { label: "选".repeat(2048), description: "述".repeat(8192) };
  const question = {
    id: "q",
    question: "问".repeat(8192),
    options: Array.from({ length: 16 }, () => option),
  };
  const goal = {
    itemId: "goal-1",
    turnId: R,
    ordinal: 1,
    ordinalInFrame: 0,
    updatedOrdinal: 1,
    status: "completed",
    source: { channel: "native" },
    type: "goal",
    event: "progress",
    waitingForUserDetail: {
      level: "consent",
      questions: Array.from({ length: 8 }, () => question),
    },
  } as SessionItem;
  valid(goal);
  expect(bytes(goal)).toBeGreaterThan(MiB);
  expect(fitHistoryItem(goal, MiB)).toBeUndefined();
  // The same item under a limit it fits is untouched.
  expect(fitHistoryItem(goal, 8 * MiB)!.item).toBe(goal);
});
