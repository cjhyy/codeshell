import { createFakeEngine } from "../testing/create-fake-engine.js";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApprovalRouter, type ApprovalRequest } from "../tool-system/permission.js";
import type { ApprovalResult } from "../types.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
} from "../session/item-fold/index.js";
import type { FoldEvent } from "../session/item-fold/events.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { DecisionJournal, decisionItem } from "./decision-journal.js";
import { AgentServer } from "./server.js";
import { Methods } from "./types.js";

// Synthetic placeholder data only.
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

async function fixture(runId?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "decision-journal-"));
  const manager = new ChatSessionManager({
    runtime: {} as never,
    dataRoot: cwd,
    engineFactory: () =>
      createFakeEngine({
        getSessionManager: undefined,
        prepareSessionCloseFinalization: undefined,
        dispose() {},
        isHeadless: () => false,
      }),
  });
  const sessionId = "decision-session";
  const session = await manager.getOrCreate(sessionId, {});
  if (runId) Object.defineProperty(session, "activeRunId", { get: () => runId });
  const sent: any[] = [];
  const router = new ApprovalRouter();
  const server = new AgentServer({
    chatManager: manager,
    connectionId: "owner",
    approvalRouter: router,
    sessionDiskRoot: join(cwd, "sessions"),
    transport: { send: (frame) => sent.push(frame), onMessage() {}, close() {} },
  });
  if (!router.register(sessionId, "owner").ok) throw new Error("fixture owner conflict");
  cleanup.push(async () => {
    await server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const request: ApprovalRequest = {
    toolName: "Bash",
    sessionId,
    args: { command: "placeholder" },
    description: "run placeholder",
    riskLevel: "high",
  };
  return {
    server,
    session,
    sessionId,
    manager,
    requests: () =>
      sent.filter((frame) => frame.method === Methods.ApprovalRequest).map((f) => f.params),
    history: () =>
      sent
        .filter((frame) => frame.method === Methods.StreamEvent)
        .map((frame) => frame.params.event as FoldEvent & Record<string, unknown>)
        .filter((event) =>
          ["approval_requested", "approval_resolved", "question_closed"].includes(event.type),
        ),
    approval: (
      toolName = "Bash",
      options?: import("../tool-system/permission.js").ApprovalRequestOptions,
    ) =>
      (server as any).requestApprovalFromClient(
        { ...request, toolName },
        router.current(sessionId)!,
        undefined,
        options,
      ) as Promise<ApprovalResult>,
    decide: (params: Record<string, unknown>, decision: unknown, decidedOn?: string) =>
      (server as any).handleApprove({
        jsonrpc: "2.0",
        id: `approve-${params.requestId}`,
        params: {
          connectionId: params.connectionId,
          sessionId: params.sessionId,
          generation: params.generation,
          requestId: params.requestId,
          decision,
          ...(decidedOn ? { decidedOn } : {}),
        },
      }) as Promise<void>,
  };
}

test("only a person's original, live tool decisions count toward a team report", async () => {
  const f = await fixture("run-1");
  const counts = { approved: 0, denied: 0 };
  let current = counts;
  Object.defineProperty(f.session, "activeTeamAssignment", { get: () => current });
  const runs = [
    f.approval(),
    f.approval(),
    f.approval("Bash", { origin: { detached: true } }),
    f.approval("Bash", { origin: { runId: "older" } }),
    f.approval(),
    f.approval(),
  ];
  const [accepted, rejected, detached, older, policy, late] = f.requests();
  await f.decide(accepted, { approved: true }, "mobile");
  await f.decide(rejected, { approved: false, reason: "private" }, "desktop");
  await f.decide(rejected, { approved: true });
  await f.decide(detached, { approved: false }, "mobile");
  await f.decide(older, { approved: true });
  await f.decide(policy, { approved: true }, "host");
  current = { approved: 0, denied: 0 };
  await f.decide(late, { approved: true });
  await Promise.all(runs);
  expect(counts).toEqual({ approved: 1, denied: 1 });
  expect(current).toEqual({ approved: 0, denied: 0 });
});

test("two approvals with the same text are recorded and settled one by one", async () => {
  const f = await fixture("run-1");
  const first = f.approval("Bash", { origin: { toolCallId: "call-1" } });
  const second = f.approval("Bash", { origin: { toolCallId: "call-2" } });
  const [a, b] = f.requests();
  expect(a.requestId).not.toBe(b.requestId);
  expect(a).toMatchObject({ recorded: true, item: { turnId: "run-1", itemId: a.requestId } });
  expect(b).toMatchObject({ recorded: true, item: { turnId: "run-1", itemId: b.requestId } });
  expect(f.history()).toEqual([
    {
      type: "approval_requested",
      requestId: a.requestId,
      toolName: "Bash",
      action: "run placeholder",
      risk: "high",
      toolCallId: "call-1",
      runId: "run-1",
    },
    {
      type: "approval_requested",
      requestId: b.requestId,
      toolName: "Bash",
      action: "run placeholder",
      risk: "high",
      toolCallId: "call-2",
      runId: "run-1",
    },
  ]);

  await f.decide(b, { approved: false, reason: "no" }, "mobile");
  expect(await second).toMatchObject({ approved: false });
  expect(f.history().slice(2)).toEqual([
    {
      type: "approval_resolved",
      requestId: b.requestId,
      decision: "denied",
      decidedBy: { kind: "user", surface: "mobile" },
      runId: "run-1",
    },
  ]);
  // A repeated answer to the settled request writes nothing and leaves the other waiting.
  await f.decide(b, { approved: true });
  expect(f.history()).toHaveLength(3);
  await f.decide(a, { approved: true });
  expect(await first).toMatchObject({ approved: true });
  expect(f.history()[3]).toEqual({
    type: "approval_resolved",
    requestId: a.requestId,
    decision: "approved",
    decidedBy: { kind: "user", surface: "other" },
    runId: "run-1",
  });

  // The announced address is where the fold puts each request.
  const state = createFoldState(f.sessionId);
  const snapshot = createFoldSnapshot();
  const events: FoldEvent[] = [
    { type: "session_started", sessionId: f.sessionId, promptTokens: 0, runId: "run-1" },
    ...f.history(),
  ];
  events.forEach((event, index) =>
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: index + 1 })),
  );
  for (const request of [a, b])
    expect(snapshot.items[request.item.turnId]?.[request.item.itemId]).toMatchObject({
      type: "approval",
      requestId: request.requestId,
      status: "completed",
    });
});

test("an ending that cannot be written leaves with the notice that ends the request", async () => {
  const f = await fixture("run-1");
  const result = f.approval();
  const [prompt] = f.requests();
  const notify = (f.server as any).notify;
  const ended: any[] = [];
  (f.server as any).notify = (method: string, params: any) => {
    if (params?.event?.type === "approval_resolved") throw new Error("disk");
    if (method === Methods.ApprovalResolved) ended.push(params);
    return notify.call(f.server, method, params);
  };
  await f.decide(prompt, { approved: true }, "mobile");
  expect(await result).toMatchObject({ approved: true });
  expect(ended).toHaveLength(1);
  expect(ended[0].unwritten).toEqual({
    type: "approval_resolved",
    requestId: prompt.requestId,
    decision: "approved",
    decidedBy: { kind: "user", surface: "mobile" },
    runId: "run-1",
  });
});

test("a host loopback and a question raise no approval record", async () => {
  const f = await fixture("run-1");
  const internal = f.approval("__browser_action__");
  const question = (f.server as any).requestAskUserForSession(f.session, f.sessionId, "which?", {
    toolCallId: "call-q",
  }) as Promise<string>;
  const [loopback, asked] = f.requests();
  expect(loopback.recorded).toBeUndefined();
  expect(loopback.item).toBeUndefined();
  // The question is the item of the tool call that asked it.
  expect(asked.item).toEqual({ turnId: "run-1", itemId: "call-q" });
  await f.decide(loopback, { approved: true });
  await f.decide(asked, { approved: true, answer: "this" });
  await internal;
  expect(await question).toBe("this");
  expect(f.history()).toEqual([]);
});

test("stopping the Session ends a recorded approval once, as cancelled by the host", async () => {
  const f = await fixture();
  const approval = f.approval();
  const [request] = f.requests();
  // No run was observed, so no address is claimed.
  expect(request.recorded).toBe(true);
  expect(request.item).toBeUndefined();
  (f.server as any).cancelSessionApprovals(f.session);
  expect(await approval).toMatchObject({ approved: false, failure: "cancelled" });
  (f.server as any).cancelSessionApprovals(f.session);
  expect(f.history().map((event) => [event.type, event.decision, event.decidedBy])).toEqual([
    ["approval_requested", undefined, undefined],
    ["approval_resolved", "cancelled", { kind: "host" }],
  ]);
});

test("a background worker's prompt keeps its launching run and survives stopping another turn", async () => {
  const f = await fixture("run-2");
  const worker = new AbortController();
  const background = f.approval("Claude Code Bash", {
    signal: worker.signal,
    origin: { runId: "run-1", detached: true },
  });
  const own = f.approval();
  const [late, current] = f.requests();
  expect(late).toMatchObject({ runId: "run-1", item: { turnId: "run-1" } });
  expect(current).toMatchObject({ runId: "run-2" });
  // The recorded text says what the command is, not only which tool asked.
  expect(f.history()[0]!.action).toContain("placeholder");

  (f.server as any).cancelSessionApprovals(f.session, { keepDetached: true });
  expect(await own).toMatchObject({ approved: false, failure: "cancelled" });
  expect([...f.session.pendingApprovals.keys()]).toEqual([late.requestId]);
  await f.decide(late, { approved: true }, "desktop");
  expect(await background).toMatchObject({ approved: true });

  // Its worker ending withdraws it, and so does closing the Session.
  const gone = f.approval("Claude Code Bash", {
    signal: worker.signal,
    origin: { detached: true },
  });
  worker.abort();
  expect(await gone).toMatchObject({ approved: false, failure: "cancelled" });
  const closing = f.approval("Claude Code Bash", {
    signal: new AbortController().signal,
    origin: { detached: true },
  });
  (f.server as any).cancelSessionApprovals(f.session, { failure: "session_closed" });
  expect(await closing).toMatchObject({ approved: false, failure: "session_closed" });
});

test("a deadline is recorded as expired by timeout, and each end only once", () => {
  const written: Record<string, unknown>[] = [];
  const journal = new DecisionJournal((_sessionId, event) => written.push(event));
  const request = {
    toolName: "Bash",
    args: {},
    description: "run placeholder",
    riskLevel: "low" as const,
  };
  expect(journal.requested("s", "r-1", request, {})).toBe(true);
  expect(journal.requested("s", "r-1", request, {})).toBe(false);
  journal.resolved("r-1", { approved: false, failure: "timed_out" });
  journal.resolved("r-1", { approved: true });
  journal.resolved("never-asked", { approved: true });
  // A host policy answering for nobody is not recorded as a person.
  journal.requested("s", "r-host", request, {});
  journal.decidedOn("r-host", "host");
  journal.resolved("r-host", { approved: true });
  expect(written.splice(2)).toEqual([
    {
      type: "approval_requested",
      requestId: "r-host",
      toolName: "Bash",
      action: "run placeholder",
      risk: "low",
    },
    {
      type: "approval_resolved",
      requestId: "r-host",
      decision: "approved",
      decidedBy: { kind: "host" },
    },
  ]);
  expect(written).toEqual([
    {
      type: "approval_requested",
      requestId: "r-1",
      toolName: "Bash",
      action: "run placeholder",
      risk: "low",
    },
    {
      type: "approval_resolved",
      requestId: "r-1",
      decision: "expired",
      decidedBy: { kind: "timeout" },
    },
  ]);
  journal.questionClosed("s", "q-1", { approved: false, failure: "session_closed" }, "run-9");
  journal.questionClosed("s", "q-2", { approved: false, failure: "cancelled" });
  journal.questionClosed("s", "q-3", { approved: false });
  expect(written.slice(2)).toEqual([
    { type: "question_closed", requestId: "q-1", outcome: "session_closed", runId: "run-9" },
    { type: "question_closed", requestId: "q-2", outcome: "cancelled" },
    { type: "question_closed", requestId: "q-3", outcome: "withdrawn" },
  ]);
  // A failing journal never reaches the caller.
  const failing = new DecisionJournal(() => {
    throw new Error("disk");
  });
  expect(failing.requested("s", "r-2", request, {})).toBe(false);
  expect(decisionItem({ kind: "question", requestId: "q", runId: "run-1" })).toBeUndefined();
});

test("a question that waits across turns is closed in history only when nobody answered", async () => {
  const f = await fixture("run-1");
  const outcomes: unknown[] = [];
  await (f.server as any).requestAskUserAsyncForSession(f.session, f.sessionId, "which?", {
    toolCallId: "call-a",
    onOutcome: (outcome: unknown) => outcomes.push(outcome),
  });
  const [asked] = f.requests();
  expect(outcomes).toEqual([{ status: "asked", requestId: asked.requestId }]);
  expect(asked.item).toEqual({ turnId: "run-1", itemId: "call-a" });
  expect(f.history()).toEqual([]);
  (f.server as any).cancelSessionApprovals(f.session);
  (f.server as any).cancelSessionApprovals(f.session);
  expect(f.history()).toEqual([
    { type: "question_closed", requestId: asked.requestId, outcome: "cancelled", runId: "run-1" },
  ]);

  // The address and the closure are those of the fold's own question item.
  const state = createFoldState(f.sessionId);
  const snapshot = createFoldSnapshot();
  const events = [
    { type: "session_started", sessionId: f.sessionId, promptTokens: 0, runId: "run-1" },
    {
      type: "tool_use_start",
      runId: "run-1",
      toolCall: {
        id: "call-a",
        toolName: "AskUserQuestionAsync",
        args: {},
        presentation: "question",
      },
    },
    {
      type: "tool_result",
      runId: "run-1",
      result: {
        id: "call-a",
        toolName: "AskUserQuestionAsync",
        result: "displayed",
        question: outcomes[0],
      },
    },
    ...f.history(),
  ] as FoldEvent[];
  events.forEach((event, index) =>
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: index + 1 })),
  );
  expect(snapshot.items[asked.item.turnId]?.[asked.item.itemId]).toMatchObject({
    type: "question",
    requestId: asked.requestId,
    status: "completed",
    outcome: "cancelled",
  });
});
