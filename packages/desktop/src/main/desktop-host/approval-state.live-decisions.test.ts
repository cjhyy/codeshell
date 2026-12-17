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
