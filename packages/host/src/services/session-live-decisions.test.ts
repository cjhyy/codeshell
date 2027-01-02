import { SessionApprovals } from "./session-approvals.js";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  SessionLiveDecisions,
  decisionEventPublisher,
  fileDecisionLedger,
  type DecisionTerminalEvent,
  type LiveDecision,
} from "./session-live-decisions.js";

// Synthetic placeholder data only.
const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});
const temp = () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "live-decisions-")));
  cleanup.push(path);
  return path;
};

function fixture(stored?: string) {
  const written: Array<[string, DecisionTerminalEvent]> = [];
  const ledger = { text: stored, writes: 0 };
  let now = 1_000;
  let failing = false;
  const decisions = new SessionLiveDecisions({
    publish(sessionId, event) {
      if (failing) throw new Error("disk");
      written.push([sessionId, event]);
      return true;
    },
    ledger: {
      read: () => ledger.text,
      write(text) {
        ledger.text = text;
        ledger.writes++;
      },
    },
    now: () => now,
  });
  return {
    decisions,
    written,
    ledger,
    owed: () => JSON.parse(ledger.text ?? "[]") as unknown[],
    advance: (ms: number) => (now += ms),
    fail: (value: boolean) => (failing = value),
  };
}
const approval = (requestId: string, extra: Partial<LiveDecision> = {}): LiveDecision => ({
  sessionId: "s-1",
  requestId,
  kind: "approval",
  generation: 1,
  runId: "run-1",
  recorded: true,
  item: { turnId: "run-1", itemId: requestId },
  ...extra,
});

test("two approvals asking the same thing are settled one by one", () => {
  const f = fixture();
  expect(f.decisions.open(approval("a", { toolCallId: "call-1" }))).toBe(true);
  expect(f.decisions.open(approval("b", { toolCallId: "call-2" }))).toBe(true);
  // A replayed announcement is not a second request.
  const before = f.decisions.revision;
  expect(f.decisions.open(approval("a"))).toBe(false);
  expect(f.decisions.revision).toBe(before);
  expect(f.decisions.pending("s-1").pending).toEqual({
    questions: [],
    approvals: [
      { requestId: "a", turnId: "run-1", itemId: "a" },
      { requestId: "b", turnId: "run-1", itemId: "b" },
    ],
  });
  expect(f.decisions.counts("s-1")).toEqual({ pendingQuestions: 0, pendingApprovals: 2 });

  expect(f.decisions.settle("s-1", "b")).toBe(true);
  expect(f.decisions.settle("s-1", "b")).toBe(false);
  expect(f.decisions.pending("s-1").pending.approvals).toEqual([
    { requestId: "a", turnId: "run-1", itemId: "a" },
  ]);
  expect(f.decisions.revision).toBeGreaterThan(before);
  expect(f.owed()).toEqual([
    { sessionId: "s-1", requestId: "a", kind: "approval", runId: "run-1" },
  ]);
  expect(f.decisions.settle("s-1", "a")).toBe(true);
  // The producer recorded both endings; this set writes none.
  expect(f.written).toEqual([]);
  expect(f.owed()).toEqual([]);
});

test("questions and approvals are counted apart and need an address to be offered", () => {
  const f = fixture();
  f.decisions.open({
    sessionId: "s-1",
    requestId: "q-1",
    kind: "question",
    generation: 1,
    runId: "run-1",
    toolCallId: "call-q",
    item: { turnId: "run-1", itemId: "call-q" },
  });
  f.decisions.open(approval("a-1", { item: undefined, runId: undefined }));
  f.decisions.open(approval("other", { sessionId: "s-2" }));
  expect(f.decisions.counts("s-1")).toEqual({ pendingQuestions: 1, pendingApprovals: 1 });
  const read = f.decisions.pending("s-1");
  expect(read.pending).toEqual({
    questions: [{ requestId: "q-1", turnId: "run-1", itemId: "call-q" }],
    approvals: [],
  });
  expect(read.unlocated).toEqual(["a-1"]);

  expect(f.decisions.locate("s-1", "a-1", { turnId: "run-1", itemId: "a-1" })).toBe(true);
  expect(f.decisions.revision).toBeGreaterThan(read.revision);
  const located = f.decisions.revision;
  expect(f.decisions.locate("s-1", "a-1", { turnId: "run-1", itemId: "a-1" })).toBe(true);
  expect(f.decisions.revision).toBe(located);
  expect(f.decisions.locate("s-1", "gone", { turnId: "run-1", itemId: "x" })).toBe(false);
  expect(f.decisions.pending("s-1")).toMatchObject({
    pending: { approvals: [{ requestId: "a-1", turnId: "run-1", itemId: "a-1" }] },
    unlocated: [],
  });
  // A blocking question ends with its tool result, so nothing is owed for it.
  expect(f.owed()).toEqual([
    { sessionId: "s-1", requestId: "a-1", kind: "approval" },
    { sessionId: "s-2", requestId: "other", kind: "approval", runId: "run-1" },
  ]);
});

test("a deadline stops the offer without writing: its producer records the expiry", () => {
  const f = fixture();
  f.decisions.open(approval("a", { expiresAt: 2_000 }));
  expect(f.decisions.open(approval("late", { expiresAt: 1_000 }))).toBe(false);
  f.advance(1_000);
  expect(f.decisions.pending("s-1").pending.approvals).toEqual([]);
  expect(f.decisions.find("s-1", "a")).toBeUndefined();
  expect(f.written).toEqual([]);
  expect(f.owed()).toEqual([]);
});

test("a lost generation ends only what it left open, once", () => {
  const f = fixture();
  f.decisions.open(approval("old"));
  f.decisions.open(approval("auto", { recorded: false }));
  f.decisions.open({
    sessionId: "s-1",
    requestId: "ask",
    kind: "question",
    generation: 1,
    asynchronous: true,
    runId: "run-1",
  });
  f.decisions.open(approval("new", { generation: 2 }));
  f.decisions.closeGeneration(1);
  f.decisions.closeGeneration(1);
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
      { type: "question_closed", requestId: "ask", outcome: "session_closed", runId: "run-1" },
    ],
  ]);
  expect(f.decisions.pending("s-1").pending.approvals.map((ref) => ref.requestId)).toEqual(["new"]);
  // A late answer for a request of the lost generation finds nothing to settle.
  expect(f.decisions.settle("s-1", "old")).toBe(false);
  expect(f.written).toHaveLength(2);
});

test("closing a Session ends its requests; forgetting it writes nothing", () => {
  const f = fixture();
  f.decisions.open(approval("a"));
  f.decisions.open(approval("b", { sessionId: "s-2" }));
  f.decisions.forgetSession("s-2");
  f.decisions.closeSession("s-1");
  f.decisions.closeSession("s-1");
  expect(f.written.map(([sessionId, event]) => [sessionId, event.requestId])).toEqual([
    ["s-1", "a"],
  ]);
  expect(f.owed()).toEqual([]);
  expect(f.decisions.counts("s-2")).toEqual({ pendingQuestions: 0, pendingApprovals: 0 });
});

test("a restart gives leftover requests their ending exactly once", () => {
  const first = fixture();
  first.decisions.open(approval("a"));
  first.decisions.open({
    sessionId: "s-1",
    requestId: "q",
    kind: "question",
    generation: 1,
    asynchronous: true,
  });
  first.decisions.open(approval("done"));
  first.decisions.settle("s-1", "done");

  // The Host died here. The next one starts with nobody waiting.
  const second = fixture(first.ledger.text);
  second.fail(true);
  second.decisions.recover();
  expect(second.written).toEqual([]);
  expect(second.owed()).toHaveLength(2);
  second.fail(false);
  second.decisions.recover();
  second.decisions.recover();
  expect(second.written).toEqual([
    [
      "s-1",
      {
        type: "approval_resolved",
        requestId: "a",
        decision: "expired",
        decidedBy: { kind: "host" },
        runId: "run-1",
      },
    ],
    ["s-1", { type: "question_closed", requestId: "q", outcome: "session_closed" }],
  ]);
  expect(second.owed()).toEqual([]);
  const third = fixture(second.ledger.text);
  third.decisions.recover();
  expect(third.written).toEqual([]);
});

test("recovery leaves a request alone while someone still waits on it", () => {
  const f = fixture(
    JSON.stringify([{ sessionId: "s-1", requestId: "a", kind: "approval", runId: "run-1" }]),
  );
  f.decisions.open(approval("a"));
  f.decisions.recover();
  expect(f.written).toEqual([]);
  expect(f.decisions.pending("s-1").pending.approvals).toHaveLength(1);
});

test("a failed ending stays owed, and a damaged ledger is read as empty", () => {
  const f = fixture("{ not json");
  f.decisions.open(approval("a"));
  f.fail(true);
  f.decisions.closeGeneration(1);
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(0);
  expect(f.owed()).toHaveLength(1);
  f.fail(false);
  f.decisions.recover();
  expect(f.written.map(([, event]) => event.requestId)).toEqual(["a"]);
  expect(f.owed()).toEqual([]);
});

test("an ending its producer could not write keeps the real outcome until it is written", () => {
  const f = fixture();
  const ending = {
    type: "approval_resolved",
    requestId: "a",
    decision: "approved",
    decidedBy: { kind: "user", surface: "mobile" },
    runId: "t1",
  };
  f.decisions.open(approval("a"));
  f.fail(true);
  f.decisions.settle("s-1", "a", ending);
  // The ACK path may end the same request again, without the event.
  f.decisions.settle("s-1", "a");
  expect(f.decisions.counts("s-1").pendingApprovals).toBe(0);
  expect(f.owed()).toMatchObject([{ requestId: "a", ending }]);

  // The next Host start, or the next request this one records, writes it.
  const second = fixture(f.ledger.text);
  second.decisions.recover();
  expect(second.written).toEqual([["s-1", ending]] as never);
  f.fail(false);
  f.decisions.open(approval("b"));
  f.decisions.open(approval("c"));
  expect(f.written).toEqual([["s-1", ending]] as never);
});

test("only an ending of the same request is taken from a producer", () => {
  const f = fixture();
  f.decisions.open(approval("a"));
  f.decisions.settle("s-1", "a", {
    type: "approval_resolved",
    requestId: "b",
    decision: "approved",
    decidedBy: { kind: "host" },
  });
  expect(f.written).toEqual([]);
  expect(f.owed()).toEqual([]);
});

test("an unreadable ledger is never written over", () => {
  let writes = 0;
  const decisions = new SessionLiveDecisions({
    publish: () => true,
    ledger: {
      read() {
        throw new Error("EACCES");
      },
      write: () => void writes++,
    },
  });
  decisions.open(approval("a"));
  decisions.closeGeneration(1);
  expect(writes).toBe(0);
});

test("endings land in the real Session history, one frame each, across a restart", () => {
  const root = temp();
  const manager = new SessionManager(root);
  manager.create(root, "fixture", "fixture", "s-1");
  const ledger = fileDecisionLedger(join(root, "host", "live-decisions.json"));
  const publish = decisionEventPublisher(() => root);
  expect(
    publish("s-1", {
      type: "approval_requested",
      requestId: "a",
      toolName: "Bash",
      action: "run placeholder",
    }),
  ).toBe(true);
  const first = new SessionLiveDecisions({ publish, ledger });
  first.open(approval("a", { runId: undefined, item: undefined }));

  const second = new SessionLiveDecisions({
    publish: decisionEventPublisher(() => root),
    ledger,
  });
  second.recover();
  second.recover();
  new SessionLiveDecisions({ publish: decisionEventPublisher(() => root), ledger }).recover();
  const page = readOutputJournal(root, "s-1");
  expect(page.status).toBe("ok");
  expect(page.frames.map((frame) => (frame.event as { type: string }).type)).toEqual([
    "approval_requested",
    "approval_resolved",
  ]);
  expect(page.frames[1]!.event).toMatchObject({
    requestId: "a",
    decision: "expired",
    decidedBy: { kind: "host" },
  });
  expect(ledger.read()).toBe("[]");

  // A Session without history reports that nothing was written.
  expect(decisionEventPublisher(() => root)("missing", { type: "question_closed" })).toBe(false);
  writeFileSync(join(root, "host", "live-decisions.json"), "[]");
});

test("a reader tracks only its session, including replacement, deadline and submit/retry", () => {
  const { decisions, advance } = fixture();
  const live = approval("same");
  decisions.open(live);
  const first = decisions.snapshot("s-1");
  for (let n = 0; n < 100; n++) decisions.open(approval(String(n), { sessionId: "s-2" }));
  expect(first.current()).toBe(true);
  expect(decisions.open(live)).toBe(false);
  expect(first.current()).toBe(true);
  decisions.submitted("s-1", "same", true);
  decisions.submitted("s-1", "same", false);
  expect(first.current()).toBe(false);
  const second = decisions.snapshot("s-1");
  decisions.closeGeneration(1);
  expect(decisions.open({ ...live, generation: 2, expiresAt: 1200 })).toBe(true);
  expect(second.current()).toBe(false);
  const third = decisions.snapshot("s-1");
  advance(201);
  expect(third.current()).toBe(false);
});

test("submission ownership survives disconnect and late answers cannot settle a reused id", () => {
  const service = new SessionApprovals<string>();
  const id = { sessionId: "s", requestId: "r", connectionId: "A", generation: 1 };
  expect(service.open(id, "one")).toBe(true);
  expect(service.open(id, "other")).toBe(false);
  expect(service.submit({ ...id, generation: 2 })).toBeUndefined();
  expect(service.submit({ ...id, connectionId: "B" })).toBeUndefined();
  const attempt = service.submit(id)!;
  expect(attempt.value).toBe("one");
  expect(service.submit(id)).toBeUndefined();
  expect(service.snapshot()).toEqual([]);
  expect(attempt.finish("unknown")).toBe(false);
  expect(service.submit(id)).toBeUndefined();
  expect(service.resolve(id)).toBe("one");
  expect(service.open(id, "two")).toBe(true);
  expect(attempt.finish("accepted")).toBe(false);
  const retry = service.submit(id)!;
  expect(retry.finish("retry")).toBe(true);
  const next = service.submit(id)!;
  expect(retry.finish("accepted")).toBe(false);
  expect(service.submit(id)).toBeUndefined();
  expect(next.finish("accepted")).toBe(true);
  expect(service.snapshot()).toEqual([]);
});

test("same prompt id in different sessions is independent and local delivery cannot reenter", () => {
  const service = new SessionApprovals<string>();
  const a = { sessionId: "first", requestId: "same" };
  const b = { ...a, sessionId: "second" };
  service.open(a, "A");
  service.open(b, "B");
  expect(service.take(a)).toBe("A");
  expect(service.take(a)).toBeUndefined();
  expect(service.snapshot()).toEqual(["B"]);
  expect(service.take(b)).toBe("B");
});
