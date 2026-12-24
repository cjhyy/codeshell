import { withExternalPrompt } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { expect, test } from "bun:test";
import { SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";
import type { ExternalApprovalEvent } from "../external-runtime-approvals.js";
import { externalDecisionMirror } from "../../shared/pending-approvals.js";
import { parseWorkerLine } from "../worker-line.js";
import { HostApprovalState } from "./approval-state.js";

// Synthetic placeholder data only.
const frame = (method: string, params: Record<string, unknown>) =>
  parseWorkerLine(JSON.stringify({ jsonrpc: "2.0", method, params }));
const bash = { toolName: "Bash", args: { command: "placeholder" }, description: "run placeholder" };
const grant = { assertCurrent() {} } as never;

function fixture() {
  const written: Array<[string, Record<string, unknown>]> = [];
  let failing = false;
  const publish = (sessionId: string, event: Record<string, unknown>) => {
    if (failing) throw new Error("disk");
    written.push([sessionId, event]);
    return true;
  };
  let now = 1_000;
  const decisions = new SessionLiveDecisions({ publish, now: () => now });
  const state = new HostApprovalState(
    () => true,
    () => now,
    { decisions, publish },
  );
  return {
    state,
    decisions,
    written,
    fail: (value: boolean) => (failing = value),
    advance: (ms: number) => (now += ms),
    request: (requestId: string, extra: Record<string, unknown> = {}, request: object = bash) =>
      state.observe(
        frame("agent/approvalRequest", { sessionId: "s-1", requestId, request, ...extra }),
      ),
    resolve: (requestId: string) =>
      state.observe(frame("agent/approvalResolved", { sessionId: "s-1", requestId })),
    external: (event: Record<string, unknown>) =>
      state.native["approvals/external"](event as never, grant),
  };
}
const recorded = (requestId: string) => ({
  recorded: true,
  item: { turnId: "run-1", itemId: requestId },
});

test("two native approvals with the same text keep their own address and settle apart", () => {
  const f = fixture();
  f.request("a", recorded("a"));
  f.request("b", recorded("b"));
  // A replay of the same announcement to a reconnecting window adds nothing.
  f.request("a", recorded("a"));
  expect(f.decisions.pending("s-1").pending.approvals).toEqual([
    { requestId: "a", turnId: "run-1", itemId: "a" },
    { requestId: "b", turnId: "run-1", itemId: "b" },
  ]);
  f.resolve("b");
  f.resolve("b");
  expect(f.decisions.pending("s-1").pending.approvals).toEqual([
    { requestId: "a", turnId: "run-1", itemId: "a" },
  ]);
  // Core recorded b's ending; the Host wrote nothing.
  expect(f.written).toEqual([]);
});

test("questions are tracked by the tool call that asked, host loopbacks not at all", () => {
  const f = fixture();
  f.request(
    "q",
    { item: { turnId: "run-1", itemId: "call-q" } },
    { toolName: "__ask_user__", args: { question: "which?", toolCallId: "call-q" } },
  );
  f.request("loop", {}, { toolName: "__browser_action__", args: {} });
  f.request("unaddressed", { recorded: true });
  expect(f.decisions.counts("s-1")).toEqual({ pendingQuestions: 1, pendingApprovals: 1 });
  expect(f.decisions.pending("s-1")).toMatchObject({
    pending: { questions: [{ requestId: "q", turnId: "run-1", itemId: "call-q" }], approvals: [] },
    unlocated: ["unaddressed"],
  });
  expect(f.decisions.find("s-1", "q")).toMatchObject({ toolCallId: "call-q" });
});

test("an exited worker's recorded requests are ended once; later ones are untouched", () => {
  const f = fixture();
  f.request("old", recorded("old"));
  f.request("auto");
  f.request("timed", { ...recorded("timed"), expiresAt: 1_500 });
  f.advance(1_000);
  f.state.reset(7);
  f.request("new", recorded("new"));
  f.state.reset(8);
  f.state.reset(9);
  expect(f.written).toEqual([
    [
      "s-1",
      {
        type: "approval_resolved",
        requestId: "old",
        decision: "expired",
        decidedBy: { kind: "host" },
        runId: "run-1",
      },
    ],
    [
      "s-1",
      {
        type: "approval_resolved",
        requestId: "new",
        decision: "expired",
        decidedBy: { kind: "host" },
        runId: "run-1",
      },
    ],
  ]);
  // The exited worker cannot have this late answer recorded twice.
  f.resolve("old");
  expect(f.written).toHaveLength(2);
});

test("a removed Session stops being tracked without anything written to it", () => {
  const f = fixture();
  f.request("a", recorded("a"));
  f.state.native["approvals/forget"]({ sessionId: "s-1" }, grant);
  f.state.reset(1);
  expect(f.written).toEqual([]);
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(0);
});

test("external prompts are recorded by the Host and survive a native worker exit", async () => {
  const f = fixture();
  const sent: Record<string, unknown>[] = [];
  const mirror = externalDecisionMirror(async (_method, input) => {
    sent.push(input as Record<string, unknown>);
    f.external(input as Record<string, unknown>);
    return undefined as never;
  });
  const prompt = (requestId: string, request: Record<string, unknown>): ExternalApprovalEvent => ({
    type: "requested",
    sessionId: "ext-1",
    requestId,
    ownerWebContentsId: 1,
    request: { toolName: "Bash", description: "run placeholder", riskLevel: "high", ...request },
  });
  mirror(prompt("x-1", {}));
  mirror(prompt("x-2", {}));
  mirror(prompt("x-q", { toolName: "__ask_user__", args: { question: "?", toolCallId: "c-1" } }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.written.map(([sessionId, event]) => [sessionId, event.type, event.requestId])).toEqual([
    ["ext-1", "approval_requested", "x-1"],
    ["ext-1", "approval_requested", "x-2"],
  ]);
  expect(f.written[0]![1]).toEqual({
    type: "approval_requested",
    requestId: "x-1",
    toolName: "Bash",
    action: "run placeholder",
    risk: "high",
  });
  expect(f.decisions.counts("ext-1")).toEqual({ pendingQuestions: 1, pendingApprovals: 2 });
  // No run is known for an external prompt, so no address is claimed.
  expect(f.decisions.pending("ext-1").unlocated).toEqual(["x-1", "x-2", "x-q"]);

  f.state.reset(1);
  expect(f.decisions.counts("ext-1").pendingApprovals).toBe(2);

  const end = (requestId: string, extra: Record<string, unknown>) =>
    mirror({
      type: "resolved",
      sessionId: "ext-1",
      requestId,
      ownerWebContentsId: 1,
      ...extra,
    } as ExternalApprovalEvent);
  end("x-2", { cause: "answered", approved: true, via: "phone" });
  end("x-2", { cause: "answered", approved: false });
  end("x-q", { cause: "cancelled" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.written.slice(2)).toEqual([
    [
      "ext-1",
      {
        type: "approval_resolved",
        requestId: "x-2",
        decision: "approved",
        decidedBy: { kind: "user", surface: "mobile" },
      },
    ],
  ]);
  end("x-1", { cause: "timed_out" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(f.written[3]![1]).toMatchObject({
    requestId: "x-1",
    decision: "expired",
    decidedBy: { kind: "timeout" },
  });
  expect(f.decisions.counts("ext-1")).toEqual({ pendingQuestions: 0, pendingApprovals: 0 });
  expect(sent).toHaveLength(7);
});

test("an external ending that cannot be written stops waiting and stays owed", () => {
  const f = fixture();
  f.external({
    type: "requested",
    sessionId: "ext-1",
    requestId: "x-1",
    toolName: "Bash",
    action: "run placeholder",
  });
  f.fail(true);
  f.external({ type: "resolved", sessionId: "ext-1", requestId: "x-1", decision: "denied" });
  expect(f.decisions.counts("ext-1").pendingApprovals).toBe(0);
  f.fail(false);
  f.decisions.recover();
  expect(f.written.map(([, event]) => [event.type, event.decision])).toEqual([
    ["approval_requested", undefined],
    ["approval_resolved", "expired"],
  ]);
});

test("keepWaiting updates only the original live question, late frames cannot restore it", () => {
  const f = fixture();
  const route = { generation: 1, connectionId: "source" };
  const args = { skippable: true, toolCallId: "ask", question: "?" };
  const updated = { toolName: "__ask_user__", args };
  const first = { ...updated, args: { ...args, keepWaitable: true } };
  for (const id of ["q", "expired"]) f.request(id, { ...route, expiresAt: 1020 }, first);
  f.advance(10);
  expect(f.request("expired", { ...route, connectionId: "another" }, updated)).toBe("stale");
  f.request("expired", route, { ...updated, args: { ...args, question: "replacement" } });
  f.state.observe(frame("agent/approvalResolved", { requestId: "q" }));
  expect(f.decisions.counts("s-1").pendingQuestions).toBe(2);
  expect(f.request("q", route, updated)).toBeUndefined();
  expect(f.request("q", { ...route, expiresAt: 1020 }, first)).toBe("stale");
  f.advance(11);
  expect(f.decisions.counts("s-1").pendingQuestions).toBe(1);
  expect(f.decisions.find("s-1", "q")?.expiresAt).toBeUndefined();
  f.state.observe(frame("agent/approvalResolved", { sessionId: "s-1", requestId: "q", ...route }));
  f.request("q", route, updated);
  expect(f.request("expired", route, updated)).toBe("stale");
  expect(f.decisions.counts("s-1").pendingQuestions).toBe(0);
  expect(f.state.native["approvals/replay"]({ scope: "session", sessionId: "s-1" })).toEqual([]);
});

test("external prompt history binds the captured turn, not a later run", async () => {
  const f = fixture();
  const mirror = externalDecisionMirror(async (_, change) => {
    f.external(change as Record<string, unknown>);
    return undefined as never;
  });
  let active = true;
  await withExternalPrompt(
    "ext-1",
    { origin: { runId: "original", generation: 42 }, current: () => active },
    async (origin) => {
      const route = { sessionId: "ext-1", requestId: "external", ownerWebContentsId: 1, origin };
      mirror({
        ...route,
        type: "requested",
        expiresAt: 1200,
        request: { toolName: "tool", description: "demo", riskLevel: "low" },
      });
      await Promise.resolve();
      expect(f.written[0]?.[1]).toMatchObject({ runId: "original" });
      expect(f.decisions.find(route.sessionId, route.requestId)).toMatchObject({
        runId: "original",
        expiresAt: 1200,
      });
      active = false;
      expect(f.decisions.counts("ext-1").pendingApprovals).toBe(0);
      mirror({ ...route, type: "resolved", cause: "cancelled" });
      await Promise.resolve();
      expect(f.written[1]?.[1]).toMatchObject({
        type: "approval_resolved",
        runId: "original",
        decision: "cancelled",
      });
    },
  );
});

test("invalid routes and correctable rejections keep the card, lost ACKs never re-open it", async () => {
  const f = fixture();
  const { dispatchApproval } = f.state.workerObservers({ recordWindowDecision() {} }, () => {});
  const target = { sessionId: "s-1", requestId: "a", connectionId: "worker", generation: 7 };
  const answer = { ...target, decision: { approved: true } };
  f.request("a", { ...target, ...recorded("a") });
  const calls: unknown[] = [];
  const publish = (line: string) => f.state.observe(parseWorkerLine(line));
  const respond = (params: unknown, result: import("@cjhyy/code-shell-server/worker").WorkerRpcOutcome) =>
    dispatchApproval("agent/approve", params, async (wire) => { calls.push(wire); return result; }, publish);
  const ok = { status: "result", result: { ok: true } } as const;
  for (const invalid of [
    { ...answer, connectionId: "old" }, { ...answer, generation: 6 },
    { ...answer, decision: {} }, { ...answer, sessionId: "other" },
  ]) expect((await respond(invalid, ok)).status).toBe("error");
  expect(calls).toEqual([]);
  await respond(answer, { status: "error", error: { code: -32602 } });
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(1);
  await respond({ requestId: "a", sessionId: "s-1", decision: answer.decision }, { status: "timeout" });
  expect(calls).toEqual([answer, answer]);
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(0);
  expect(f.state.native["approvals/replay"]({ scope: "mimi" })).toHaveLength(0);
  expect((await respond(answer, ok)).status).toBe("error");
  expect(calls).toHaveLength(2);
  f.state.observe(frame("agent/approvalResolved", target));
  expect(f.decisions.find("s-1", "a")).toBeUndefined();
});

test("a worker exit followed by ID reuse fences a late approval ACK", async () => {
  const f = fixture();
  const { dispatchApproval } = f.state.workerObservers({ recordWindowDecision() {} }, () => {});
  const answer = { sessionId: "s-1", requestId: "a", decision: { approved: false } };
  const publish: string[] = [];
  const sent = Promise.withResolvers<{ status: "result"; result: unknown }>();
  f.request("a", recorded("a"));
  const ack = dispatchApproval("agent/approve", answer, () => sent.promise, line => publish.push(line));
  f.state.reset(1);
  f.request("a", recorded("a"));
  sent.resolve({ status: "result", result: { ok: true } });
  await ack;
  expect(publish).toEqual([]);
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(1);
  expect(f.state.native["approvals/replay"]({ scope: "mimi" })).toHaveLength(1);
});

test("the prompt deadline cannot erase a dispatched answer awaiting its ACK", async () => {
  const f = fixture();
  const { dispatchApproval } = f.state.workerObservers({ recordWindowDecision() {} }, () => {});
  const route = { sessionId: "s-1", requestId: "late", connectionId: "c", generation: 7 };
  f.request("late", { ...recorded("late"), ...route, expiresAt: 1_010 });
  const result = Promise.withResolvers<{ status: "result"; result: unknown }>();
  const endings: unknown[] = [];
  let calls = 0;
  const send = () => dispatchApproval("agent/approve", { ...route, decision: { approved: true } },
    () => { calls++; return result.promise; }, (line) => {
      const parsed = parseWorkerLine(line);
      endings.push(parsed.message);
      f.state.observe(parsed);
    });
  const accepted = send();
  f.advance(20);
  expect((await send()).status).toBe("error");
  expect(calls).toBe(1);
  expect(f.state.native["approvals/replay"]({ scope: "session", sessionId: "s-1" })).toEqual([]);
  f.state.observe(frame("agent/approvalResolved", { ...route, generation: 6 }));
  expect(f.decisions.find("s-1", "late")?.submitted).toBe(true);
  result.resolve({ status: "result", result: { ok: true } });
  await accepted;
  expect(endings).toHaveLength(1);
  expect(f.decisions.find("s-1", "late")).toBeUndefined();
});

test("keep waiting accepted just before expiry survives a delayed continuation", async () => {
  const f = fixture();
  const { dispatchApproval } = f.state.workerObservers({ recordWindowDecision() {} }, () => {});
  const route = { sessionId: "s-1", requestId: "q", generation: 3, connectionId: "source" };
  const args = { question: "which?", skippable: true, toolCallId: "ask" };
  f.request("q", { ...route, expiresAt: 1005 }, {
    toolName: "__ask_user__", args: { ...args, keepWaitable: true },
  });
  const publish = (line: string) => f.state.observe(parseWorkerLine(line));
  const ok = { status: "result", result: { ok: true } } as const;
  await dispatchApproval("agent/approvalKeepWaiting", route, async () => {
    f.advance(10);
    f.state.native["approvals/replay"]({ scope: "session", sessionId: "s-1" });
    f.decisions.counts("s-1");
    expect(f.request("q", route, { toolName: "__ask_user__", args })).toBeUndefined();
    return ok;
  }, publish);
  expect(f.decisions.counts("s-1").pendingQuestions).toBe(1);
  let calls = 0;
  for (let i = 0; i < 2; i++)
    await dispatchApproval("agent/approve", { ...route, decision: { approved: true, answer: "yes" } },
      async () => { calls++; return ok; }, publish);
  expect(calls).toBe(1);
});

test.each(["result", "error"] as const)("a late worker %s settles a timed out answer once", async status => {
  const f = fixture();
  const { dispatchApproval } = f.state.workerObservers({ recordWindowDecision() {} }, () => {});
  f.request("a", recorded("a"));
  const input = { sessionId: "s-1", requestId: "a", decision: { approved: true } };
  const result = Promise.withResolvers<import("@cjhyy/code-shell-server/worker").WorkerRpcOutcome>();
  let endings = 0;
  const publish = (line: string) => { endings++; f.state.observe(parseWorkerLine(line)); };
  const ok = { status: "result", result: { ok: true } } as const;
  const timeout = await dispatchApproval("agent/approve", input, () => result.promise, publish, 5);
  expect(timeout.status).toBe("timeout");
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(0);
  result.resolve(status === "result" ? ok : { status: "error", error: { code: -32602 } });
  await result.promise;
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(status === "result" ? 0 : 1);
  let retried = 0;
  await dispatchApproval("agent/approve", input, async () => { retried++; return ok; }, publish);
  expect(retried).toBe(status === "result" ? 0 : 1);
  expect(endings).toBe(1);
}, 1000);
