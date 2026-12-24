import { expect, test } from "bun:test";
import { isSessionWideStop, observeRunStopFrame, onRunStopRequested } from "./run-stop-signals";
import { WorkerSteerReadiness } from "./worker-steer-readiness";
import { WorkerRunOwnership } from "./worker-run-ownership";
import { SessionSnapshotStore } from "./SessionSnapshotStore";

test("worker exit owns admitted runs even before their first stream event", () => {
  const ownership = new WorkerRunOwnership();
  ownership.beginWorker();
  ownership.beginRun("setup", "message-setup");
  ownership.beginRun("running", "message-running");
  ownership.observeWorker("running", {
    type: "session_started",
    runId: "run",
    clientMessageId: "message-running",
  });
  ownership.observeExternal("separate-external", { type: "session_started" });
  expect(ownership.sessionIds()).toEqual(["setup", "running"]);
  expect(ownership.endWorker()).toEqual(["setup", "running"]);
  expect(ownership.endWorker()).toEqual([]);
});

test("completed native Sessions and a Session transferred to another producer survive worker exit", () => {
  const ownership = new WorkerRunOwnership();
  ownership.beginRun("completed");
  ownership.observeWorker("completed", { type: "session_started", runId: "completed-run" });
  ownership.observeWorker("completed", { type: "turn_complete", runId: "completed-run" });
  ownership.beginRun("switched");
  ownership.observeWorker("switched", { type: "session_started", runId: "native-run" });
  ownership.observeExternal("switched", { type: "session_started", runId: "external-run" });
  ownership.observeWorker("switched", { type: "text_delta", text: "late native text" });
  ownership.observeWorker("switched", { type: "turn_complete", runId: "native-run" });
  expect(ownership.sessionIds()).toEqual([]);
});

test("an old relay run cannot retire its admitted or running successor", () => {
  const ownership = new WorkerRunOwnership();
  ownership.beginRun("relay", "old-message");
  ownership.observeWorker("relay", {
    type: "session_started",
    runId: "old-run",
    clientMessageId: "old-message",
  });
  ownership.beginRun("relay", "new-message");
  ownership.observeWorker("relay", {
    type: "turn_complete",
    runId: "old-run",
    clientMessageId: "old-message",
  });
  ownership.observeWorker("relay", { type: "turn_complete", runId: "old-run" });
  expect(ownership.sessionIds()).toEqual(["relay"]);
  ownership.observeWorker("relay", {
    type: "session_started",
    runId: "new-run",
    clientMessageId: "new-message",
  });
  ownership.observeWorker("relay", { type: "error", runId: "old-run" });
  expect(ownership.sessionIds()).toEqual(["relay"]);
  ownership.observeWorker("relay", {
    type: "turn_complete",
    runId: "new-run",
    clientMessageId: "new-message",
  });
  expect(ownership.sessionIds()).toEqual([]);
});

test("child terminal events do not retire the parent and a respawn drops old ownership", () => {
  const ownership = new WorkerRunOwnership();
  ownership.beginRun("parent");
  ownership.observeWorker("parent", { type: "session_started", runId: "parent-run" });
  ownership.observeWorker("parent", { type: "error", agentId: "child" });
  ownership.observeExternal("parent", { type: "session_started", agentId: "child" });
  expect(ownership.sessionIds()).toEqual(["parent"]);
  ownership.beginWorker();
  expect(ownership.sessionIds()).toEqual([]);
  ownership.observeWorker("wakeup", { type: "session_started" });
  expect(ownership.sessionIds()).toEqual(["wakeup"]);
  ownership.observeWorker("wakeup", { type: "turn_complete" });
  expect(ownership.sessionIds()).toEqual([]);
});

test("a worker-driven continuation establishes its own identity without renderer admission", () => {
  const ownership = new WorkerRunOwnership();
  ownership.beginRun("goal", "initial-message");
  ownership.observeWorker("goal", {
    type: "session_started",
    runId: "initial-run",
    clientMessageId: "initial-message",
  });
  ownership.observeWorker("goal", {
    type: "session_started",
    runId: "continuation-run",
    clientMessageId: "continuation-message",
  });
  ownership.observeWorker("goal", {
    type: "turn_complete",
    runId: "initial-run",
    clientMessageId: "initial-message",
  });
  expect(ownership.sessionIds()).toEqual(["goal"]);
  ownership.observeWorker("goal", {
    type: "turn_complete",
    runId: "continuation-run",
    clientMessageId: "continuation-message",
  });
  expect(ownership.sessionIds()).toEqual([]);
});

test("worker exit leaves transferred external and independent Main snapshot liveness intact", () => {
  const ownership = new WorkerRunOwnership();
  const snapshots = new SessionSnapshotStore();
  for (const sessionId of ["native", "transferred"]) {
    const event = { type: "session_started", runId: `worker-${sessionId}` };
    ownership.observeWorker(sessionId, event);
    snapshots.append(sessionId, event);
  }
  for (const sessionId of ["main", "external", "transferred"]) {
    const event = { type: "session_started", runId: `external-${sessionId}` };
    ownership.observeExternal(sessionId, event);
    snapshots.append(sessionId, event);
  }
  snapshots.onWorkerExit(ownership.sessionIds());
  expect(snapshots.get("native").topLevelRunning).toBe(false);
  for (const sessionId of ["main", "external", "transferred"])
    expect(snapshots.get(sessionId).topLevelRunning).toBe(true);
});

test("steer readiness only wakes the matching live run and consumes duplicate and late receipts", async () => {
  const readiness = new WorkerSteerReadiness();
  const run = { sessionId: "session", clientMessageId: "leader" };
  const observed: string[] = [];
  let finish!: () => void;
  const receipt = { method: "agent/steerReady", params: { ...run, requestId: "request" } };
  const first = readiness.request(
    "request",
    "agent/run",
    run,
    () => observed.push("ready"),
    (input) => {
      expect(input).toEqual({ ...run, notifySteerReady: true });
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
  );
  for (const mismatch of [
    { requestId: "old" },
    { sessionId: "other" },
    { clientMessageId: "old" },
  ]) {
    expect(readiness.consume({ ...receipt, params: { ...receipt.params, ...mismatch } })).toBe(
      true,
    );
  }
  expect(readiness.consume({ ...receipt, id: "inbound-request" })).toBe(true);
  expect(observed).toEqual([]);
  readiness.consume(receipt);
  readiness.consume(receipt);
  finish();
  await first;
  expect(observed).toEqual(["ready"]);
  await expect(
    readiness.request(
      "failed",
      "agent/run",
      run,
      () => observed.push("stale"),
      async () => {
        throw Error("failed");
      },
    ),
  ).rejects.toThrow("failed");
  readiness.consume({ ...receipt, params: { ...run, requestId: "failed" } });
  expect(observed).toEqual(["ready"]);
});

test("scoped stop receipts belong to the observed run while another admission is pending", () => {
  const owner = new WorkerRunOwnership();
  const first = { type: "session_started", clientMessageId: "old", runId: "one" };
  const next = { type: "session_started", clientMessageId: "new", runId: "two" };
  owner.observeWorker("session", first);
  owner.beginRun("session", "new");
  expect(owner.matches("session", "old", "one")).toBe(true);
  expect(owner.matches("session", "new")).toBe(false);
  owner.observeWorker("session", next);
  owner.observeWorker("session", { ...first, type: "turn_complete" });
  expect(owner.matches("session", "old", "one")).toBe(false);
  expect(owner.matches("session", "new", "two")).toBe(true);
  owner.observeExternal("session", { type: "session_started" });
  expect(owner.matches("session", "new", "two")).toBe(false);
});

test("a scoped stop only interrupts the observed input and preserves queued mobile turns", () => {
  const ownership = new WorkerRunOwnership();
  const stopped: string[] = [];
  const interrupted: string[] = [];
  const unsubscribe = onRunStopRequested((session) => stopped.push(session));
  const params = { sessionId: "work", clientMessageId: "input", runId: "run" };
  const receipt = { method: "host/scopedRunStopped", params };
  const accept = (session: string) => interrupted.push(session);
  try {
    ownership.observeWorker("work", { type: "session_started", ...params });
    observeRunStopFrame({
      method: "agent/cancel",
      params: { sessionId: "work", expectedClientMessageId: "input" },
    });
    expect(ownership.consumeScopedStop({ ...receipt, id: 7 }, accept)).toBe(true);
    expect(
      ownership.consumeScopedStop({ ...receipt, params: { ...params, runId: "old" } }, accept),
    ).toBe(true);
    expect(ownership.consumeScopedStop(receipt, accept)).toBe(true);
    ownership.observeExternal("work", { type: "session_started", clientMessageId: "replacement" });
    expect(ownership.consumeScopedStop(receipt, accept)).toBe(true);
    expect(interrupted).toEqual(["work"]);
    expect(stopped).toEqual([]);
  } finally {
    unsubscribe();
  }
});

test("a confirmed session-wide receipt is reported as a Stop, not as an input interrupt", () => {
  const ownership = new WorkerRunOwnership();
  const scoped: string[] = [];
  const sessionWide: string[] = [];
  const receipt = {
    method: "host/scopedRunStopped",
    params: { sessionId: "work", runId: "run", sessionWide: true },
  };
  // Asking for a run-bound Stop is not yet a Stop: Core may find a newer run.
  expect(
    isSessionWideStop({
      method: "agent/cancel",
      params: { sessionId: "work", expectedRunId: "run" },
    }),
  ).toBe(false);
  expect(
    ownership.consumeScopedStop(
      receipt,
      (id) => scoped.push(id),
      (id) => sessionWide.push(id),
    ),
  ).toBe(true);
  expect(scoped).toEqual([]);
  expect(sessionWide).toEqual(["work"]);
});

test("a live run stays visible while a queued submission waits behind it and is then refused", () => {
  const ownership = new WorkerRunOwnership();
  const wake = { runId: "wake", clientMessageId: "wake-message" };
  ownership.observeWorker("session", { type: "session_started", ...wake });
  expect(ownership.hasStarted("session")).toBe(true);
  // The submission is withdrawn from the queue: only its response ever arrives.
  ownership.beginRun("session", "queued");
  expect(ownership.hasStarted("session")).toBe(true);
  ownership.observeWorker("session", { type: "turn_complete", ...wake });
  expect(ownership.hasStarted("session")).toBe(false);
});

test("a wake that fails without naming its run does not haunt a later refused submission", () => {
  const ownership = new WorkerRunOwnership();
  ownership.observeWorker("session", { type: "session_started", runId: "wake" });
  // The wake's own catch reports a bare error: no run or message identity.
  ownership.observeWorker("session", { type: "error" });
  expect(ownership.hasStarted("session")).toBe(false);
  ownership.beginRun("session", "refused");
  expect(ownership.hasStarted("session")).toBe(false);
});
