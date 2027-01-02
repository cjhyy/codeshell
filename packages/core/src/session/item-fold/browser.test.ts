import { test, expect } from "bun:test";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  parseFoldState,
  serializeFoldState,
  foldEvent,
  redactEventForJournal,
  type FoldEvent,
} from "./index.js";
import { sessionItem } from "../../protocol/session-v3-items.js";
import { browserHandoff, browserOperation, browserOperations } from "./browser.js";

const toolName = "browser_act",
  id = "call";
const takeover = { id: "hand", reason: "verification", state: "waiting" };
const browser = {
  operation: "click",
  milestone: true,
  takeover,
  downloads: [{ id: "transfer", state: "running" }],
};
const start = {
  type: "tool_use_start",
  toolCall: { id, toolName, args: { text: "private" }, uiVisibility: "milestones", browser },
};
const done = { type: "tool_result", result: { id, toolName, uiVisibility: "full", browser } };
const completion = (kind: string, id: string, status = "completed") => ({
  type: "background_agent_completed",
  agentId: "browser-" + kind + "-" + id,
  browserWork: { kind, id },
  description: "private",
  finalText: "private",
  status,
  enqueuedAt: 10,
});
function project(...events: object[]) {
  let state = createFoldState("activity");
  const snapshot = createFoldSnapshot();
  for (const [i, frame] of events.entries()) {
    const event = redactEventForJournal({ runId: "run", ...frame } as FoldEvent);
    const ops = foldEvent(state, { ordinal: i + 1, event });
    applyFoldOps(snapshot, ops);
    state = parseFoldState(serializeFoldState(state));
    for (const rows of Object.values(snapshot.items))
      for (const row of Object.values(rows)) sessionItem.parse(row);
  }
  return snapshot.items.run as Record<string, any> | undefined;
}
test("start policy wins, one result and late matching receipts across a checkpoint and turn boundary", () => {
  const frames = [
    start,
    done,
    { ...done, result: { ...done.result, isError: true } },
    { type: "turn_complete", reason: "completed", text: "" },
    { type: "session_started", runId: "new" },
  ];
  const before = project(...frames, completion("handoff", "other"))!.call;
  expect(before).toMatchObject({ uiVisibility: "milestones", status: "completed", browser });
  const rows = project(
    ...frames,
    completion("handoff", "hand"),
    completion("download", "transfer"),
    completion("handoff", "hand", "cancelled"),
  );
  expect(Object.keys(rows!)).toEqual([id]);
  expect(rows!.call).toMatchObject({
    updatedOrdinal: 7,
    browser: { takeover: { state: "returned" }, downloads: [{ state: "completed" }] },
  });
  expect(JSON.stringify(rows)).not.toContain("private");
  expect(project(done)!.call).toMatchObject({ uiVisibility: "full", browser });
});
test("withdrawal, hidden, restricted, replacement, forged receipt and external identity", () => {
  expect(project(start, { type: "tombstone", messageId: id }, done)?.call).toBeUndefined();
  expect(
    project(
      { ...start, toolCall: { ...start.toolCall, uiVisibility: "hidden" } },
      done,
      completion("handoff", "hand"),
    )?.call,
  ).toBeUndefined();
  for (const flag of [{ sensitive: true }, { withheld: true }]) {
    const result = {
      ...done,
      result: { ...done.result, ...flag, displayResult: "private", result: "private-2" },
    };
    const row = project(start, result)!.call;
    expect(row.withheld).toBe(true);
    expect(JSON.stringify(row)).not.toContain("private");
    expect(row.browser).toBeUndefined();
    expect(row.args).toBeUndefined();
  }
  const replaced = project(
    start,
    done,
    {
      type: "background_work_started",
      workId: "work",
      toolCallId: id,
      workKind: "shell",
      background: true,
    },
    completion("handoff", "hand"),
  )!.call;
  expect(replaced.browser).toBeUndefined();
  expect(
    project({ ...done, itemSource: { channel: "externalRuntime" } })!.call.browser,
  ).toBeUndefined();
  expect(
    project({
      ...done,
      result: {
        ...done.result,
        browser: { ...browser, takeover: { ...takeover, id: "invalid/id" } },
      },
    })!.call.browser.takeover,
  ).toBeUndefined();
  expect(
    project({ ...start, toolCall: { id, toolName, args: { browser } } }, done)!.call.browser,
  ).toBeUndefined();
});
test("child and parent ids, approval denial, and late foreign results are independent", () => {
  const rows = project(
    start,
    { ...start, agentId: "child" },
    { ...done, agentId: "child" },
    { ...done, runId: "unknown" },
    { type: "approval_requested", requestId: "ask", toolCallId: id, toolName, action: "approve" },
    {
      type: "approval_resolved",
      requestId: "ask",
      decision: "denied",
      decidedBy: { kind: "user", surface: "desktop" },
    },
    { type: "tool_result", result: { id, toolName, isError: true } },
  )!;
  expect(rows.call.status).toBe("declined");
  expect(rows.call.browser.takeover).toBeUndefined();
  expect(rows["child:call"]).toMatchObject({ parentItemId: "child", browser, status: "completed" });
  expect(rows.ask.decision).toBe("denied");
});
test("an operation approval is reported under a name every phone already knows", () => {
  // Phones refuse a whole page over an operation outside this published list.
  expect(browserOperations).not.toContain("request_approval" as never);
  expect(browserOperation("browser_act", { action: "request_approval" })).toBe("act");
  expect(browserOperation("browser_act", { action: "request_takeover" })).toBe("request_takeover");
});

test("a lost handoff differs from one that was given up, in words every client knows", () => {
  const ended = (status: string) =>
    project(start, done, completion("handoff", "hand", status))!.call;
  expect(browserHandoff(ended("cancelled"))).toEqual({
    reason: "verification",
    state: "cancelled",
  });
  const lost = ended("failed");
  expect(lost.browser).toMatchObject({ failed: true, takeover: { state: "cancelled" } });
  expect(browserHandoff(lost)).toEqual({ reason: "verification", state: "lost" });
  expect(browserHandoff(project(start, done)!.call)?.state).toBe("waiting");
});
