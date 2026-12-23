import { finishHubDecision, routeHubDecision } from "../serve/hub-session-decisions.js";
import { describe, expect, test } from "bun:test";
import { SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";
import { ApprovalLeases, type ApprovalLease } from "./approval-lease.js";

describe("Hub approval leases", () => {
  test("snapshot reads preserve reservations and never reopen submitted approvals", () => {
    let now = 10;
    const changes: ApprovalLease[] = [];
    const leases = new ApprovalLeases(
      (value) => changes.push(value),
      100,
      () => now,
    );
    leases.add({ requestId: "one", sessionId: "session" });
    const claimed = leases.claim("one", "device");
    expect(leases.snapshotLeases()).toEqual([claimed]);
    expect(leases.snapshotLeases()).toEqual([claimed]);
    expect(changes).toHaveLength(1);
    now = 111;
    expect(leases.snapshotLeases()).toEqual([
      { requestId: "one", holderId: null, expiresAt: null },
    ]);
    expect(changes).toHaveLength(1);
    leases.submit("one", "device");
    expect(leases.snapshotLeases()).toEqual([]);
    expect(leases.snapshot()).toEqual([]);
    leases.releaseHolder("device");
    expect(() => leases.claim("one", "other")).toThrow("no longer pending");
  });
  test("first device wins, explicit release and expiry permit another claimant", () => {
    let now = 1_000;
    const changes: ApprovalLease[] = [];
    const leases = new ApprovalLeases(
      (event) => changes.push(event),
      100,
      () => now,
    );
    leases.add({ requestId: "approval", sessionId: "session" });
    leases.claim("approval", "a");
    expect(() => leases.claim("approval", "b")).toThrow(/another device/);
    leases.release("approval", "b");
    expect(() => leases.claim("approval", "b")).toThrow();
    leases.releaseHolder("a");
    leases.claim("approval", "b");
    now += 101;
    expect(leases.claim("approval", "a").holderId).toBe("a");
    expect(changes.filter((event) => event.holderId === null)).toHaveLength(2);
  });

  test("a submitted decision is one-shot even after TTL or disconnect; worker error can retry", () => {
    let now = 0;
    const leases = new ApprovalLeases(
      () => {},
      10,
      () => now,
    );
    leases.add({ requestId: "approval", sessionId: "session" });
    expect(leases.snapshot()).toHaveLength(1);
    leases.submit("approval", "a");
    now = 100;
    leases.releaseHolder("a");
    expect(() => leases.submit("approval", "b")).toThrow(/no longer pending/);
    expect(leases.snapshot()).toHaveLength(0);
    leases.retry("approval");
    leases.submit("approval", "b");
    leases.resolved("approval");
    expect(leases.get("approval")).toBeUndefined();
  });

  test("a republished request replaces its payload and keeps the holder lease", () => {
    let now = 10;
    const leases = new ApprovalLeases(
      () => undefined,
      100,
      () => now,
    );
    leases.add({ requestId: "q", sessionId: "s", expiresAt: 500 });
    const claimed = leases.claim("q", "device");
    // The user chose to keep waiting: same requestId, no deadline.
    leases.add({ requestId: "q", sessionId: "s" });
    expect(leases.get("q")).toEqual({ requestId: "q", sessionId: "s" });
    expect(leases.snapshot()).toEqual([{ requestId: "q", sessionId: "s" }]);
    expect(leases.snapshotLeases()).toEqual([claimed]);
    now = 20;
  });
});

describe("ApprovalLeases live decisions", () => {
  // Synthetic placeholder data only.
  const announce = (requestId: string, extra: Record<string, unknown> = {}) => ({
    requestId,
    sessionId: "s-1",
    request: { toolName: "Bash", args: { command: "placeholder" }, description: "run placeholder" },
    recorded: true,
    item: { turnId: "run-1", itemId: requestId },
    ...extra,
  });
  function live() {
    const written: Array<[string, { requestId: string }]> = [];
    const decisions = new SessionLiveDecisions({
      publish(sessionId, event) {
        written.push([sessionId, event]);
        return true;
      },
    });
    return {
      decisions,
      written,
      leases: new ApprovalLeases(() => {}, 30_000, Date.now, decisions),
    };
  }

  test("two approvals with the same text settle one by one, each at its own item", () => {
    const { decisions, written, leases } = live();
    leases.add(announce("a"));
    leases.add(announce("b"));
    // A republished request replaces its payload and is not a second request.
    leases.add(announce("a"));
    expect(decisions.pending("s-1").pending.approvals).toEqual([
      { requestId: "a", turnId: "run-1", itemId: "a" },
      { requestId: "b", turnId: "run-1", itemId: "b" },
    ]);
    leases.submit("b", "device-1");
    leases.resolved("b");
    leases.resolved("b");
    expect(decisions.pending("s-1").pending.approvals).toEqual([
      { requestId: "a", turnId: "run-1", itemId: "a" },
    ]);
    // The worker recorded the answered request; the Hub wrote nothing.
    expect(written).toEqual([]);
  });

  test("a lost worker ends what it recorded, once; a decision retried is still waiting", () => {
    const { decisions, written, leases } = live();
    leases.add(announce("a"));
    leases.add(announce("auto", { recorded: undefined }));
    leases.add(
      announce("q", {
        recorded: undefined,
        item: { turnId: "run-1", itemId: "call-q" },
        request: { toolName: "__ask_user__", args: { question: "?", toolCallId: "call-q" } },
      }),
    );
    leases.submit("a", "device-1");
    leases.retry("a");
    expect(decisions.counts("s-1")).toEqual({ pendingQuestions: 1, pendingApprovals: 2 });
    leases.clear();
    leases.clear();
    expect(written.map(([sessionId, event]) => [sessionId, event.requestId])).toEqual([
      ["s-1", "a"],
    ]);
    expect(decisions.counts("s-1")).toEqual({ pendingQuestions: 0, pendingApprovals: 0 });
    expect(leases.snapshot()).toEqual([]);
    // The next worker's requests belong to a new generation.
    leases.add(announce("next"));
    expect(decisions.find("s-1", "next")?.generation).toBe(2);
  });
});

test("submitted decisions leave open and directory until retry, with the ending still owed", () => {
  const events: string[] = [];
  const decisions = new SessionLiveDecisions({
    publish: (_, e) => {
      events.push(e.requestId);
      return true;
    },
  });
  const leases = new ApprovalLeases(() => {}, 30, Date.now, decisions);
  const approval = {
    sessionId: "s",
    requestId: "r",
    recorded: true,
    item: { turnId: "run", itemId: "r" },
    request: { toolName: "tool" },
  };
  leases.add(approval);
  const revision = decisions.revision;
  leases.submit("r", "owner");
  expect(leases.snapshot()).toEqual([]);
  expect(decisions.counts("s").pendingApprovals).toBe(0);
  expect(decisions.revision).toBeGreaterThan(revision);
  expect(decisions.pending("s").pending.approvals).toEqual([]);
  leases.add(approval);
  expect(() => leases.claim("r", "second")).toThrow();
  leases.retry("r");
  expect(decisions.counts("s").pendingApprovals).toBe(1);
  leases.submit("r", "second");
  leases.resolved("r");
  leases.retry("r");
  leases.add(approval);
  expect(decisions.counts("s").pendingApprovals).toBe(0);
  expect(leases.snapshot()).toEqual([]);
  leases.add({ ...approval, requestId: "other" });
  leases.submit("other", "owner");
  leases.clear();
  expect(events).toEqual(["other"]);
});

test("only a matching producer can remove the question deadline", () => {
  let now = 100;
  const decisions = new SessionLiveDecisions({ publish: () => true, now: () => now });
  const leases = new ApprovalLeases(
    () => {},
    10,
    () => now,
    decisions,
  );
  const request = (dated: boolean) => ({
    toolName: "__ask_user__",
    args: {
      toolCallId: "ask",
      question: "?",
      skippable: true,
      ...(dated && { keepWaitable: true }),
    },
  });
  const route = { requestId: "q", sessionId: "s", connectionId: "source", generation: 1 };
  leases.add({ ...route, expiresAt: 120, request: request(true) });
  now = 110;
  leases.add({ ...route, request: request(false), generation: 2 });
  expect(leases.get("q")?.expiresAt).toBe(120);
  leases.add({ ...route, request: request(false) });
  leases.add({ ...route, expiresAt: 120, request: request(true) });
  now = 121;
  expect(decisions.counts("s").pendingQuestions).toBe(1);
  expect(leases.snapshot()[0]?.expiresAt).toBeUndefined();
  expect(leases.resolved("q", route)).toBe(true);
  leases.add({ ...route, request: request(false) });
  expect(leases.snapshot()).toEqual([]);
});

test("deadline during submission does not unlock the request or discard an owed ending", () => {
  let now = 100;
  const events: string[] = [];
  const decisions = new SessionLiveDecisions({
    now: () => now,
    publish: (_, e) => {
      events.push(e.requestId);
      return true;
    },
  });
  const leases = new ApprovalLeases(
    () => {},
    5,
    () => now,
    decisions,
  );
  for (const requestId of ["lost", "ack", "rejected"]) {
    leases.add({
      requestId,
      sessionId: "s",
      recorded: true,
      request: { toolName: "demo" },
      expiresAt: 120,
    });
    leases.submit(requestId, "tab");
  }
  now = 121;
  leases.sweep();
  leases.releaseHolder("tab");
  expect(decisions.counts("s").pendingApprovals).toBe(0);
  expect(leases.hasSession("s")).toBe(true);
  leases.resolved("ack");
  leases.retry("rejected");
  expect(leases.snapshot()).toEqual([]);
  expect(() => leases.claim("lost", "another")).toThrow();
  expect(() => leases.claim("rejected", "another")).toThrow();
  leases.clear();
  expect(events).toEqual(["lost"]);
});

test("a routed worker ending must include the entire original producer route", () => {
  const decisions = new SessionLiveDecisions({ publish: () => true });
  const leases = new ApprovalLeases(() => {}, 30000, Date.now, decisions);
  const route = { requestId: "question", sessionId: "s", connectionId: "worker", generation: 2 };
  const request = { toolName: "demo" };
  for (const submitted of [false, true]) {
    const req = { ...route, requestId: submitted ? "submitted" : "question" };
    leases.add({ ...req, request, recorded: true });
    if (submitted) leases.submit(req.requestId, "device");
    for (const missing of ["sessionId", "generation", "connectionId"]) {
      expect(leases.resolved(req.requestId, { ...req, [missing]: undefined })).toBe(false);
    }
    expect(leases.resolved(req.requestId, { requestId: req.requestId })).toBe(false);
    expect(leases.resolved(req.requestId, { ...req, generation: 1 })).toBe(false);
    expect(decisions.counts("s").pendingApprovals).toBe(submitted ? 0 : 1);
    expect(leases.resolved(req.requestId, req)).toBe(true);
  }
  leases.add({ requestId: "legacy", sessionId: "s", request });
  expect(leases.resolved("legacy", { requestId: "legacy" })).toBe(true);
  leases.add({ ...route, requestId: "ack", request });
  const previous = leases.submit("ack", "holder");
  expect(leases.resolved("ack")).toBe(false);
  expect(leases.finishSubmission(previous, false)).toBe(true);
  const next = leases.submit("ack", "holder");
  expect(leases.finishSubmission(previous, true)).toBe(false);
  expect(leases.finishSubmission(previous, false)).toBe(false);
  expect(leases.get("ack")).toBeUndefined();
  expect(leases.finishSubmission(next, true)).toBe(true);
  expect(leases.finishSubmission(next, true)).toBe(false);
});

test("a claim notification cannot route an answer to a replacement prompt", () => {
  const route = { sessionId: "one", requestId: "r", generation: 1 };
  const leases = new ApprovalLeases((lease) => {
    if (!lease.holderId) return;
    leases.resolved("r", route);
    leases.add({ ...route, sessionId: "two", generation: 2 });
  });
  leases.add(route);
  expect(() => leases.submit("r", "tab")).toThrow(/no longer pending/);
  expect(leases.get("r")?.sessionId).toBe("two");
});

test("an uncertain handoff stays locked and a stale worker card is retired, never restored", () => {
  const route = { sessionId: "s", requestId: "r", connectionId: "c", generation: 2 };
  const leases = new ApprovalLeases(() => {});
  leases.add(route);
  const attempt = leases.submit("r", "tab");
  const events: unknown[] = [];
  const notify = (method: string, params: unknown) => { events.push([method, params]); };
  finishHubDecision(leases, attempt, { data: { delivery: "unknown" } }, notify);
  expect(leases.hasSession("s")).toBe(true);
  expect(() => leases.submit("r", "another")).toThrow();
  expect(events).toEqual([]);
  finishHubDecision(leases, attempt, { data: { failure: "not_pending" } }, notify);
  expect(leases.hasSession("s")).toBe(false);
  expect(events).toEqual([["agent/approvalResolved", route]]);
  finishHubDecision(leases, attempt, undefined, notify);
  expect(events).toHaveLength(1);
});

test("a late keepWaiting continuation preserves the Hub holder and is not an answer", () => {
  let now = 0;
  const live = new SessionLiveDecisions({ now: () => now, publish: () => true });
  const leases = new ApprovalLeases(() => {}, 500, () => now, live);
  const route = { sessionId: "s", requestId: "q", generation: 1 };
  const args = { skippable: true, question: "test" };
  const toolName = "__ask_user__";
  leases.add({ ...route, expiresAt: 10, request: { toolName, args: { ...args, keepWaitable: true } } });
  leases.claim("q", "first");
  const wait = routeHubDecision(leases, "second", "agent/approvalKeepWaiting", route);
  if ("error" in wait || !wait.submission) throw Error("missing extension");
  now = 11;
  live.counts("s");
  expect(leases.add({ ...route, request: { toolName, args } })).toBe(true);
  finishHubDecision(leases, wait.submission, undefined, () => { throw Error("late ACK"); });
  expect(live.counts("s").pendingQuestions).toBe(1);
  expect(() => leases.submit("q", "second")).toThrow();
  expect(leases.finishSubmission(leases.submit("q", "first"), true)).toBe(true);
});
