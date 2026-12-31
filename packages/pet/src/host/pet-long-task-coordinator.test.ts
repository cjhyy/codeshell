import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ErrorCodes } from "@cjhyy/code-shell-core";
import type { PetLongTask, PetLongTaskStatus } from "../index.js";
import type {
  DesktopPetProjectionEvent,
  DesktopPetProjectionSnapshot,
} from "./pet-state-aggregator.js";
import { createPetDeliveryResolver } from "./pet-delivery-plan.js";
import { PetLongTaskCoordinator, type PetLongTaskWorker } from "./pet-long-task-coordinator.js";
import { PetLongTaskStore } from "./pet-long-task-store.js";
import type { NoticeRule } from "./pet-rule-store.js";
import { PetSessionRuleWatcher, type NoticeDraft } from "./pet-session-rule-watcher.js";
import {
  createSessionOutcomeTap,
  SessionOutcomeDeriver,
  type SessionOutcome,
} from "./session-outcome.js";
import {
  petDelegationClientMessageId,
  petDelegationSessionId,
} from "./pet-work-delegation-host.js";

const roots: string[] = [];
const derivers = new WeakMap<PetLongTaskCoordinator, SessionOutcomeDeriver>();

/** Feed one raw stream event the way the main-process tap does: interpreted once. */
function observeSessionEvent(
  coordinator: PetLongTaskCoordinator,
  sessionId: string,
  event: unknown,
): Promise<void> {
  let deriver = derivers.get(coordinator);
  if (!deriver) derivers.set(coordinator, (deriver = new SessionOutcomeDeriver()));
  return coordinator.observeSessionEvent(sessionId, event, deriver.derive(sessionId, event));
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function emptySnapshot(): DesktopPetProjectionSnapshot {
  return {
    version: 1,
    generation: 1,
    workerState: "active",
    sessions: [],
    pending: [],
    observedAt: 100,
    workMemorySegments: [],
  };
}

function fakeProjection(snapshot = emptySnapshot()) {
  let current = snapshot;
  const listeners = new Set<(event: DesktopPetProjectionEvent) => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener: (event: DesktopPetProjectionEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event: DesktopPetProjectionEvent) => {
      for (const listener of listeners) listener(event);
    },
    setSnapshot: (next: DesktopPetProjectionSnapshot) => {
      current = next;
    },
  };
}

async function harness(
  snapshot = emptySnapshot(),
  hooks: {
    onDelegationStarted?: (task: PetLongTask) => Promise<void>;
    uncertain?: boolean;
    worker?: PetLongTaskWorker;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "pet-long-task-coordinator-"));
  roots.push(root);
  let now = 1_000;
  const store = new PetLongTaskStore(join(root, "tasks.json"), () => now);
  const projection = fakeProjection(snapshot);
  const identities = new Map(
    snapshot.sessions.map((session) => [
      session.agentSessionId,
      {
        runId: session.runId,
        clientMessageId: session.clientMessageId,
      },
    ]),
  );
  const launches: Array<Record<string, unknown>> = [];
  const workerRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const closed: Array<{ id: string; status: string }> = [];
  const corrected: Array<{ id: string; status: string; resultSummary?: string }> = [];
  const backgroundErrors: Array<{ operation: string; error: unknown }> = [];
  const coordinator = new PetLongTaskCoordinator({
    store,
    projection,
    worker: hooks.worker ?? {
      hasLiveWorker: () => false,
      requestWorker: async (method, params) => {
        workerRequests.push({ method, params });
        return { ok: false as const, message: "no worker" };
      },
    },
    launcher: {
      start: async (delegation) => {
        if (delegation.executionBackend === "codex") throw new Error("Codex is not supported");
        launches.push(delegation as unknown as Record<string, unknown>);
        const sessionId =
          delegation.targetSessionId ?? petDelegationSessionId(delegation.clientMessageId);
        if (hooks.uncertain)
          return { sessionId, cwd: delegation.workspacePath ?? "", uncertain: true as const };
        const identity = {
          runId: `fixture-run:${delegation.clientMessageId}`,
          clientMessageId: petDelegationClientMessageId(delegation.clientMessageId),
        };
        const previousRunId = identities.get(sessionId)?.runId;
        identities.set(sessionId, identity);
        await observeSessionEvent(coordinator, sessionId, {
          type: "session_started",
          sessionId,
          promptTokens: 0,
          previousRunId,
          ...identity,
        });
        return {
          sessionId:
            delegation.targetSessionId ?? petDelegationSessionId(delegation.clientMessageId),
          cwd: delegation.workspacePath ?? "/safe/no-repo",
        };
      },
    },
    now: () => now,
    onTaskClosed: async (task) => {
      closed.push({ id: task.id, status: task.status });
    },
    onResultUpdated: (task) => {
      corrected.push({
        id: task.id,
        status: task.status,
        ...(task.resultSummary !== undefined && { resultSummary: task.resultSummary }),
      });
    },
    ...(hooks.onDelegationStarted ? { onDelegationStarted: hooks.onDelegationStarted } : {}),
    onBackgroundError: (operation, error) => backgroundErrors.push({ operation, error }),
  });
  await coordinator.start();
  return {
    root,
    backgroundErrors,
    corrected,
    store,
    projection,
    coordinator,
    launches,
    workerRequests,
    closed,
    identity: (sessionId: string) => identities.get(sessionId)!,
    stream: (sessionId: string, event: Record<string, unknown>) =>
      observeSessionEvent(coordinator, sessionId, { ...identities.get(sessionId), ...event }),
    idle: async (sessionId: string, taskId: string) => {
      const snapshot = projection.getSnapshot();
      const session = {
        ...snapshot.sessions.find((entry) => entry.agentSessionId === sessionId)!,
        runState: "idle" as const,
        lastActivityAt: now,
      };
      projection.setSnapshot({
        ...snapshot,
        sessions: snapshot.sessions.map((entry) =>
          entry.agentSessionId === sessionId ? session : entry,
        ),
      });
      projection.emit({
        kind: "session-upsert",
        session,
        version: snapshot.version + 1,
        generation: snapshot.generation,
        observedAt: now,
      });
      await waitForTaskClosure(store, taskId);
    },
    tick: (value: number) => {
      now = value;
    },
  };
}

function waitForTaskClosure(store: PetLongTaskStore, taskId: string): Promise<void> {
  if (store.get(taskId)?.closureRecordedAt !== undefined) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const subscription: { unsubscribe?: () => void } = {};
    const timeout = setTimeout(() => {
      subscription.unsubscribe?.();
      reject(new Error(`Timed out waiting for task closure: ${taskId}`));
    }, 4_000);
    subscription.unsubscribe = store.subscribe((snapshot) => {
      const task = snapshot.tasks.find((candidate) => candidate.id === taskId);
      if (task?.closureRecordedAt === undefined) return;
      clearTimeout(timeout);
      subscription.unsubscribe?.();
      resolve();
    });
  });
}

function waitForTaskStatus(
  store: PetLongTaskStore,
  taskId: string,
  expectedStatus: PetLongTaskStatus,
): Promise<void> {
  if (store.get(taskId)?.status === expectedStatus) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const subscription: { unsubscribe?: () => void } = {};
    const timeout = setTimeout(() => {
      subscription.unsubscribe?.();
      reject(
        new Error(
          `Timed out waiting for task status ${expectedStatus}: ${taskId} (current=${store.get(taskId)?.status ?? "missing"})`,
        ),
      );
    }, 4_000);
    subscription.unsubscribe = store.subscribe((snapshot) => {
      const task = snapshot.tasks.find((candidate) => candidate.id === taskId);
      if (task?.status !== expectedStatus) return;
      clearTimeout(timeout);
      subscription.unsubscribe?.();
      resolve();
    });
  });
}

describe("PetLongTaskCoordinator", () => {
  test.each(["pause", "cancel"] as const)(
    "task list %s targets only the recorded immediate input",
    async (action) => {
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      let accept = false;
      const h = await harness(emptySnapshot(), {
        worker: {
          hasLiveWorker: () => true,
          requestWorker: async (method, params) => {
            calls.push({ method, params });
            if (method !== "agent/cancel") throw Error("unexpected session control");
            return { ok: true, result: { stopped: accept } };
          },
        },
      });
      const origin = "mimi-launch-v1:" + "a".repeat(64) + ":" + "b".repeat(64);
      const launched = await h.coordinator.startDelegation({
        clientMessageId: origin,
        task: "Inspect a local note",
        workspacePath: null,
      });
      const identity = h.identity(launched.sessionId);
      const expected = {
        sessionId: launched.sessionId,
        expectedClientMessageId: identity.clientMessageId,
        expectedRunId: identity.runId,
      };
      expect(await h.coordinator.control({ taskId: launched.taskId, action })).toMatchObject({
        ok: false,
        code: "invalid-state",
      });
      expect(h.store.get(launched.taskId)?.status).toBe("running");
      accept = true;
      expect(await h.coordinator.control({ taskId: launched.taskId, action })).toMatchObject({
        ok: true,
        task: { status: action === "pause" ? "paused" : "cancelled" },
      });
      if (action === "pause")
        expect(
          await h.coordinator.control({ taskId: launched.taskId, action: "cancel" }),
        ).toMatchObject({ ok: true, task: { status: "cancelled" } });
      expect(calls).toEqual([
        { method: "agent/cancel", params: expected },
        { method: "agent/cancel", params: expected },
      ]);
    },
  );

  test("racing launch retries share their outcome and reject changed input before and after reload", async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const h = await harness(emptySnapshot(), {
      onDelegationStarted: async () => {
        entered.resolve();
        await gate.promise;
      },
    });
    const req = {
      clientMessageId: "same-launch",
      task: "Summarize an existing document",
      workspacePath: "/work/app",
    };
    const first = h.coordinator.startDelegation(req);
    const replay = h.coordinator.startDelegation({ ...req });
    try {
      await entered.promise;
      await expect(
        h.coordinator.startDelegation({ ...req, task: "Different work" }),
      ).rejects.toThrow("different request");
      expect(h.launches).toHaveLength(1);
    } finally {
      gate.resolve();
    }
    expect(await replay).toEqual(await first);
    await h.store.load();
    await expect(
      h.coordinator.startDelegation({ ...req, workspacePath: "/work/other" }),
    ).rejects.toThrow("different request");
    expect(await h.coordinator.startDelegation(req)).toEqual(await first);
    expect(h.launches).toHaveLength(1);
    h.coordinator.stop();
  });

  test("a lost launch receipt stays pending across reload until the original input is observed", async () => {
    const h = await harness(emptySnapshot(), { uncertain: true });
    const req = {
      clientMessageId: "uncertain-delegation",
      task: "Check the document",
      workspacePath: "/work/app",
    };
    await expect(h.coordinator.startDelegation(req)).rejects.toThrow(
      "awaiting its original launch receipt",
    );
    const task = h.store.getSnapshot().tasks[0]!;
    expect(task.status).toBe("queued");
    expect(h.closed).toEqual([]);
    await h.store.load();
    await expect(h.coordinator.startDelegation(req)).rejects.toThrow(
      "awaiting its original launch receipt",
    );
    await observeSessionEvent(h.coordinator, task.sessionId, {
      type: "session_started",
      sessionId: task.sessionId,
      runId: "wrong-run",
      clientMessageId: "different-input",
      promptTokens: 0,
    });
    expect(h.store.get(task.id)?.status).toBe("queued");
    await observeSessionEvent(h.coordinator, task.sessionId, {
      type: "session_started",
      sessionId: task.sessionId,
      runId: "original-run",
      clientMessageId: task.clientMessageId,
      promptTokens: 0,
    });
    expect(await h.coordinator.startDelegation(req)).toMatchObject({
      taskId: task.id,
      sessionId: task.sessionId,
    });
    expect(h.launches).toHaveLength(1);
    h.coordinator.stop();
  });

  test("an accepted delegation arms its notice rule once; replays and failed launches do not", async () => {
    const started: PetLongTask[] = [];
    const h = await harness(emptySnapshot(), {
      onDelegationStarted: async (task) => {
        started.push(task);
      },
    });
    const request = {
      clientMessageId: "arm-once",
      task: "Fix login",
      goalObjective: "Fix login",
      workspacePath: "/work/app",
      completionTarget: { kind: "im-gateway" as const, channel: "wechat", target: "owner" },
    };
    const launch = await h.coordinator.startDelegation(request);
    await h.coordinator.startDelegation(request);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      id: launch.taskId,
      sessionId: launch.sessionId,
      status: "running",
      verificationMode: "goal",
      completionTarget: request.completionTarget,
    });
    await expect(
      h.coordinator.startDelegation({
        clientMessageId: "arm-never",
        task: "Run with Codex",
        workspacePath: "/work/app",
        targetSessionId: "missing",
        executionBackend: "codex",
      }),
    ).rejects.toThrow("Codex is not supported");
    expect(started).toHaveLength(1);
    h.coordinator.stop();
  });

  test.each(["rejects", "throws"])(
    "a notice rule that %s never fails the accepted delegation",
    async (mode) => {
      const h = await harness(emptySnapshot(), {
        onDelegationStarted:
          mode === "rejects"
            ? async () => {
                throw new Error("rules.json is read-only");
              }
            : ((() => {
                throw new Error("rules.json is read-only");
              }) as () => Promise<void>),
      });
      const launch = await h.coordinator.startDelegation({
        clientMessageId: `arm-${mode}`,
        task: "Fix login",
        workspacePath: "/work/app",
      });
      expect(h.store.get(launch.taskId)?.status).toBe("running");
      expect(h.launches).toHaveLength(1);
      expect(h.backgroundErrors).toEqual([
        { operation: "delegationStarted", error: new Error("rules.json is read-only") },
      ]);
      h.coordinator.stop();
    },
  );

  test.each(["met", "exhausted"])(
    "defers %s Goal closure through end hooks until the same run becomes idle",
    async (status) => {
      const h = await harness();
      const launch = await h.coordinator.startDelegation({
        clientMessageId: "deferred-goal",
        task: "Finish objective",
        goalObjective: "Finish objective",
        workspacePath: "/work/app",
      });
      const session = {
        agentSessionId: launch.sessionId,
        ...h.identity(launch.sessionId),
        runState: "running",
        pendingDecisionCount: 0,
        lastActivityAt: 2000,
      } as DesktopPetProjectionSnapshot["sessions"][number];
      h.projection.setSnapshot({ ...emptySnapshot(), sessions: [session] });
      await h.stream(launch.sessionId, { type: "goal_progress", status });
      expect(h.closed).toEqual([]);
      expect(h.store.get(launch.taskId)?.closureRecordedAt).toBeUndefined();
      await h.stream(launch.sessionId, {
        type: "turn_complete",
        reason: status === "met" ? "completed" : "max_turns",
        text: "Final checkpoint after end hooks",
      });
      expect(h.closed).toEqual([]);
      const idle = { ...session, runState: "idle" as const };
      h.projection.setSnapshot({ ...emptySnapshot(), sessions: [idle] });
      h.projection.emit({
        kind: "session-upsert",
        session: idle,
        version: 2,
        generation: 1,
        observedAt: 3000,
      });
      await waitForTaskClosure(h.store, launch.taskId);
      expect(h.closed).toEqual([
        { id: launch.taskId, status: status === "met" ? "completed" : "failed" },
      ]);
      if (status === "met")
        expect(h.store.get(launch.taskId)?.resultSummary).toBe("Final checkpoint after end hooks");
      h.coordinator.stop();
    },
  );
  test("an immediate pre-admission refusal can be answered and cleared without scheduling a closure", async () => {
    const h = await harness();
    const input = {
      clientMessageId: "mimi-launch-v1:fixture",
      task: "Check the source",
      workspacePath: null,
      executionBackend: "codex" as const,
    };
    await expect(h.coordinator.startDelegation(input)).rejects.toThrow("not supported");
    const [task] = h.store.getSnapshot().tasks;
    expect(task).toMatchObject({ status: "failed", closureRecordedAt: expect.any(Number) });
    expect(h.closed).toEqual([]);
    await h.store.removeTerminal(task!.id);
    h.coordinator.stop();
  });
  test("replaying an unaccepted missing-Session launch does not claim continuation succeeded", async () => {
    const h = await harness();
    const created = await h.store.create({
      id: "failed-before-acceptance",
      originClientMessageId: "same-continuation",
      objective: "Continue checking the source",
      workspacePath: "/work/app",
      sessionId: "missing-original",
      at: 1_000,
    });
    await h.store.transition(created.id, {
      kind: "failed",
      at: 1_001,
      error: "Original Session does not exist",
    });
    await expect(
      h.coordinator.startDelegation({
        clientMessageId: "same-continuation",
        task: "Continue checking the source",
        workspacePath: "/work/app",
        targetSessionId: "missing-original",
      }),
    ).rejects.toThrow("Original Session does not exist");
    expect(h.launches).toEqual([]);
  });

  test("keeps the original objective in a resumed ledger entry without enabling Goal", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "continuation-with-context",
      task: "Recovery prompt with original objective, checkpoint and next step",
      originalObjective: "Verify the exact original addresses without changing renamed targets",
      targetSessionId: "original-session",
      workspacePath: "/work/app",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      objective: "Verify the exact original addresses without changing renamed targets",
      sessionId: "original-session",
      verificationMode: "turn",
    });
  });

  test("turn budget exhaustion preserves the checkpoint and closes as incomplete for bounded continuation", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "budget-checkpoint",
      task: "Verify all rows",
      workspacePath: "/work/app",
    });
    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "max_turns",
      text: "Only rows 1–2 verified; the remaining rows still require checking.",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "failed",
      resultSummary: "Only rows 1–2 verified; the remaining rows still require checking.",
      lastError: expect.stringContaining("max_turns"),
    });
    expect(h.closed).toEqual([{ id: launch.taskId, status: "failed" }]);
  });

  test("uses finalized text when watching starts after the last assistant checkpoint", async () => {
    const h = await harness({
      ...emptySnapshot(),
      sessions: [
        {
          agentSessionId: "late-watch",
          runId: "run-1",
          clientMessageId: "submit-1",
          runState: "running",
          queueDepth: 0,
          lastActivityAt: 1_000,
          pendingDecisionCount: 0,
          freshness: { source: "live-event", observedAt: 1_000, workerState: "active" },
        },
      ],
    });
    const watched = await h.coordinator.watchSession({
      originClientMessageId: "watch",
      requestedAt: 1_000,
      sessionId: "late-watch",
      objective: "report result",
      workspacePath: null,
      completionTarget: { kind: "im-gateway", channel: "wechat", target: "owner" },
    });
    h.tick(2_000);
    await h.stream("late-watch", {
      type: "turn_complete",
      reason: "completed",
      text: "Verified final answer",
    });
    expect(h.store.get(watched.task.id)?.resultSummary).toBe("Verified final answer");
    await h.idle("late-watch", watched.task.id);
    expect(h.closed).toHaveLength(1);
  });
  test("does not backfill a closed task from model or tool intermediate messages", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "intermediate-result",
      task: "work",
      workspacePath: null,
    });
    await h.store.transition(launch.taskId, { kind: "completed", at: 1_100 });
    h.tick(2_000);
    const revision = h.store.get(launch.taskId)!.revision;
    // TurnLoop emits a plain assistant_message before the Goal judge and
    // consumeQueuedSteer can request another model round.
    await h.stream(launch.sessionId, {
      type: "assistant_message",
      message: { role: "assistant", content: "I will continue with the missing steps." },
    });
    await h.stream(launch.sessionId, { type: "goal_progress", status: "not_met", round: 1 });
    await h.stream(launch.sessionId, { type: "stream_request_start", turnNumber: 2 });
    await h.stream(launch.sessionId, {
      type: "tool_use_start",
      toolCall: { id: "tool", toolName: "Bash", args: {} },
    });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      completionKind: "background_wait",
      text: "Still waiting for results",
    });
    expect(h.store.get(launch.taskId)?.revision).toBe(revision);
    expect(h.store.get(launch.taskId)?.resultSummary).toBeUndefined();
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      text: "The complete verified result",
    });
    expect(h.store.get(launch.taskId)?.resultSummary).toBe("The complete verified result");
    expect(h.closed).toHaveLength(0);
  });

  test("rejects a stale background start before its late terminal can rebind the task", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "current-background-task",
      task: "work",
      workspacePath: null,
    });
    const identity = h.identity(launch.sessionId);
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      completionKind: "background_wait",
    });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      runId: "stale-background",
      previousRunId: "older-parent",
    });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      runId: "stale-background",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({ status: "waiting", ...identity });
  });

  test("accepts a pre-start failure only for the expected launch client id", async () => {
    const h = await harness();
    const task = await h.store.create({
      id: "starting",
      originClientMessageId: "submit",
      objective: "work",
      sessionId: "starting-session",
      workspacePath: null,
      at: 900,
      clientMessageId: "expected-launch",
    });
    await observeSessionEvent(h.coordinator, task.sessionId, {
      type: "turn_complete",
      reason: "model_error",
      clientMessageId: "previous-launch",
    });
    expect(h.store.get(task.id)?.status).toBe("queued");
    await observeSessionEvent(h.coordinator, task.sessionId, {
      type: "turn_complete",
      reason: "model_error",
      clientMessageId: "expected-launch",
    });
    expect(h.store.get(task.id)?.status).toBe("failed");
  });
  test("two delegated tasks sharing a Session bind only their original inputs", async () => {
    const h = await harness();
    const sessionId = "shared-work";
    for (const [id, at] of [
      ["one", 100],
      ["two", 101],
    ] as const)
      await h.store.create({
        id,
        originClientMessageId: "launch-" + id,
        clientMessageId: "user-" + id,
        objective: id,
        sessionId,
        workspacePath: null,
        at,
      });
    await h.stream(sessionId, {
      type: "session_started",
      clientMessageId: "user-one",
      runId: "run-one",
    });
    expect(h.store.get("one")?.runId).toBe("run-one");
    expect(h.store.get("two")?.runId).toBeUndefined();
    await h.stream(sessionId, {
      type: "session_started",
      clientMessageId: "user-two",
      runId: "run-two",
    });
    await h.stream(sessionId, {
      type: "assistant_message",
      clientMessageId: "user-one",
      runId: "run-one",
      message: { content: [{ type: "text", text: "first result" }] },
    });
    expect(h.store.get("one")?.resultSummary).toBe("first result");
    expect(h.store.get("two")?.resultSummary).toBeUndefined();
  });

  test("fences stale stream and projection terminals after a new attempt starts", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "identity-task",
      task: "work",
      workspacePath: null,
    });
    const old = h.identity(launch.sessionId);
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      ...old,
    });
    await h.store.transition(launch.taskId, { kind: "failed", at: 1_100, error: "retry me" });
    h.tick(2_000);
    await h.coordinator.control({ taskId: launch.taskId, action: "retry" });
    const current = h.identity(launch.sessionId);
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      ...current,
    });
    h.tick(3_000);
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      ...old,
    });
    expect(h.store.get(launch.taskId)?.status).toBe("running");
    h.projection.setSnapshot({
      ...emptySnapshot(),
      observedAt: 3_100,
      sessions: [
        {
          agentSessionId: launch.sessionId,
          runState: "terminal",
          queueDepth: 0,
          lastActivityAt: 3_100,
          pendingDecisionCount: 0,
          ...old,
          terminal: { status: "completed", at: 3_100, ...old },
          freshness: { source: "live-event", observedAt: 3_100, workerState: "active" },
        },
      ],
    });
    await h.coordinator.reconcileNow();
    expect(h.store.get(launch.taskId)?.status).toBe("running");
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      ...current,
    });
    expect(h.store.get(launch.taskId)?.status).toBe("completed");
  });

  test("updates a prematurely completed task only for its retained current attempt", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "result-task",
      task: "work",
      workspacePath: null,
    });
    const identity = h.identity(launch.sessionId);
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      ...identity,
    });
    await h.store.transition(launch.taskId, { kind: "completed", at: 1_100 });
    const revisions: number[] = [];
    const unsubscribe = h.store.subscribe((snapshot) => revisions.push(snapshot.revision));
    h.tick(2_000);
    const summary = "Verified final result. ".repeat(120).trim();
    const resultEvent = {
      type: "assistant_message",
      message: { role: "assistant", content: summary },
      ...identity,
    };
    await observeSessionEvent(h.coordinator, launch.sessionId, { ...resultEvent, runId: "old" });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "text_delta",
      text: "partial",
      ...identity,
    });
    expect(h.store.get(launch.taskId)?.resultSummary).toBeUndefined();
    await observeSessionEvent(h.coordinator, launch.sessionId, resultEvent);
    expect(h.store.get(launch.taskId)?.resultSummary).toBeUndefined();
    const terminalEvent = {
      ...identity,
      type: "turn_complete",
      reason: "completed",
      text: summary,
    };
    await observeSessionEvent(h.coordinator, launch.sessionId, terminalEvent);
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "completed",
      resultSummary: summary,
      attempt: 1,
    });
    expect(h.store.get(launch.taskId)?.events.at(-1)?.kind).toBe("result-updated");
    // The corrected task is handed on, so the closure row can show it in place.
    expect(h.corrected).toEqual([
      { id: launch.taskId, status: "completed", resultSummary: summary },
    ]);
    await observeSessionEvent(h.coordinator, launch.sessionId, resultEvent);
    await observeSessionEvent(h.coordinator, launch.sessionId, terminalEvent);
    expect(revisions).toHaveLength(1);
    const reloaded = new PetLongTaskStore(join(h.root, "tasks.json"));
    await reloaded.load();
    expect(reloaded.get(launch.taskId)).toMatchObject({
      runId: identity.runId,
      clientMessageId: identity.clientMessageId,
      resultSummary: summary,
    });
    unsubscribe();
  });

  test("does not rebind a running task to a late start with the same client id", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "start-fence",
      task: "work",
      workspacePath: null,
    });
    const current = h.identity(launch.sessionId);
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      ...current,
      runId: "stale-start",
    });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      ...current,
      runId: "stale-start",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({ status: "running", runId: current.runId });
  });

  test.each(["completed", "model_error"])(
    "records the real %s terminal after premature closure even without a body",
    async (reason) => {
      const h = await harness();
      const launch = await h.coordinator.startDelegation({
        clientMessageId: `terminal-${reason}`,
        task: "work",
        workspacePath: null,
      });
      await h.store.transition(launch.taskId, { kind: "completed", at: 1_100 });
      h.tick(2_000);
      await h.stream(launch.sessionId, { type: "turn_complete", reason });
      expect(h.store.get(launch.taskId)?.status).toBe(
        reason === "completed" ? "completed" : "failed",
      );
      expect(h.store.get(launch.taskId)?.events.at(-1)).toMatchObject({
        kind: "result-updated",
        runId: h.identity(launch.sessionId).runId,
        attempt: 1,
      });
      expect(h.corrected.map((task) => task.status)).toEqual([
        reason === "completed" ? "completed" : "failed",
      ]);
    },
  );

  test("requires a fresh boundary before closing a historical task without identity", async () => {
    const h = await harness();
    const task = await h.store.create({
      id: "historical",
      originClientMessageId: "old-submit",
      objective: "old work",
      workspacePath: null,
      sessionId: "old-session",
      at: 500,
    });
    await h.store.transition(task.id, { kind: "started", at: 600 });
    await observeSessionEvent(h.coordinator, task.sessionId, {
      type: "turn_complete",
      reason: "completed",
    });
    await observeSessionEvent(h.coordinator, task.sessionId, {
      type: "turn_complete",
      reason: "completed",
      runId: "old",
    });
    expect(h.store.get(task.id)?.status).toBe("running");
    await Promise.all([
      observeSessionEvent(h.coordinator, task.sessionId, {
        type: "session_started",
        sessionId: task.sessionId,
        promptTokens: 0,
        runId: "fresh",
      }),
      observeSessionEvent(h.coordinator, task.sessionId, {
        type: "assistant_message",
        runId: "fresh",
        message: { role: "assistant", content: "Fresh verified result" },
      }),
      observeSessionEvent(h.coordinator, task.sessionId, {
        type: "turn_complete",
        reason: "completed",
        runId: "fresh",
      }),
    ]);
    expect(h.store.get(task.id)).toMatchObject({
      status: "completed",
      resultSummary: "Fresh verified result",
    });
  });

  test("adopts an already-running Session and routes its later completion", async () => {
    const h = await harness({
      ...emptySnapshot(),
      sessions: [
        {
          agentSessionId: "standalone-session",
          runId: "watch-run",
          title: "Review the backend roadmap",
          workspaceDisplayName: "coding-learning",
          runState: "running",
          phase: "model",
          queueDepth: 0,
          lastActivityAt: 900,
          pendingDecisionCount: 0,
          freshness: { source: "live-event", observedAt: 900, workerState: "active" },
        },
      ],
    });
    const watched = await h.coordinator.watchSession({
      originClientMessageId: "im:wechat:watch-one",
      requestedAt: 1_000,
      sessionId: "standalone-session",
      objective: "Review the backend roadmap",
      workspacePath: null,
      completionTarget: {
        kind: "im-gateway",
        channel: "wechat",
        target: "owner-conversation",
      },
    });

    expect(watched.alreadyWatching).toBe(false);
    expect(watched.task).toMatchObject({
      status: "running",
      sessionId: "standalone-session",
      completionTarget: {
        kind: "im-gateway",
        channel: "wechat",
        target: "owner-conversation",
      },
    });

    h.tick(2_000);
    await h.stream("standalone-session", {
      type: "assistant_message",
      message: { role: "assistant", content: "Roadmap review complete." },
    });
    await h.stream("standalone-session", {
      type: "turn_complete",
      reason: "completed",
    });

    expect(h.store.get(watched.task.id)).toMatchObject({
      status: "completed",
      resultSummary: "Roadmap review complete.",
    });
    await h.idle("standalone-session", watched.task.id);
    expect(h.closed).toEqual([{ id: watched.task.id, status: "completed" }]);
  });

  test("attaches the current IM route to an existing task that had no completion target", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "desktop-launch",
      task: "Review the roadmap",
      workspacePath: "/work/app",
    });

    const watched = await h.coordinator.watchSession({
      originClientMessageId: "im:wechat:watch-existing",
      requestedAt: 1_000,
      sessionId: launch.sessionId,
      objective: "Review the roadmap",
      workspacePath: "/work/app",
      completionTarget: {
        kind: "im-gateway",
        channel: "wechat",
        target: "owner-conversation",
      },
    });

    expect(watched).toMatchObject({
      alreadyWatching: false,
      task: {
        id: launch.taskId,
        completionTarget: {
          kind: "im-gateway",
          channel: "wechat",
          target: "owner-conversation",
        },
      },
    });
    expect(h.store.get(launch.taskId)?.events.at(-1)?.kind).toBe("completion-target-set");
  });

  test("reconciles a completion that lands while the Session watch is being registered", async () => {
    const running = {
      agentSessionId: "racing-session",
      runId: "race-run",
      title: "Race-safe review",
      workspaceDisplayName: "coding-learning",
      runState: "running" as const,
      phase: "model" as const,
      queueDepth: 0,
      lastActivityAt: 900,
      pendingDecisionCount: 0,
      freshness: { source: "live-event" as const, observedAt: 900, workerState: "active" as const },
    };
    const h = await harness({ ...emptySnapshot(), sessions: [running] });
    h.tick(1_500);
    const watched = await h.coordinator.watchSession({
      originClientMessageId: "im:wechat:watch-race",
      requestedAt: 1_000,
      sessionId: "racing-session",
      objective: "Race-safe review",
      workspacePath: null,
      completionTarget: {
        kind: "im-gateway",
        channel: "wechat",
        target: "owner-conversation",
      },
    });

    h.projection.setSnapshot({
      ...emptySnapshot(),
      version: 2,
      observedAt: 1_200,
      sessions: [
        {
          ...running,
          runState: "terminal",
          phase: undefined,
          lastActivityAt: 1_200,
          terminal: { status: "completed", at: 1_200, runId: "race-run" },
        },
      ],
    });
    await h.coordinator.reconcileNow();

    expect(h.store.get(watched.task.id)?.status).toBe("completed");
    expect(h.closed).toEqual([{ id: watched.task.id, status: "completed" }]);
  });

  test("repairs a persisted completion that was written while background work was pending", async () => {
    const root = await mkdtemp(join(tmpdir(), "pet-long-task-background-recovery-"));
    roots.push(root);
    const filePath = join(root, "tasks.json");
    const seed = new PetLongTaskStore(filePath, () => 2_200);
    await seed.load();
    const task = await seed.create({
      id: "pet-task-background-recovery",
      originClientMessageId: "message-background-recovery",
      objective: "Download the file and report the result",
      workspacePath: "/work/app",
      sessionId: "session-background-recovery",
      at: 1_000,
    });
    await seed.transition(task.id, { kind: "started", at: 1_100 });
    await seed.transition(task.id, {
      kind: "progress",
      at: 2_000,
      phase: "executing",
      summary: "等待后台结果",
    });
    // Shape written by the old coordinator: background_wait became interrupted,
    // then a generic projection terminal incorrectly promoted it to completed.
    await seed.transition(task.id, {
      kind: "interrupted",
      at: 2_100,
      reason: "The work session yielded until its background result notification arrives",
    });
    await seed.transition(task.id, {
      kind: "completed",
      at: 2_150,
      artifacts: [{ kind: "result", label: "Completed work session", reference: task.sessionId }],
    });
    await seed.transition(task.id, { kind: "closure-recorded", at: 2_200 });
    await seed.flush();

    const projection = fakeProjection({
      ...emptySnapshot(),
      observedAt: 2_300,
      sessions: [
        {
          agentSessionId: task.sessionId,
          runState: "running",
          queueDepth: 0,
          lastActivityAt: 2_300,
          pendingDecisionCount: 0,
          freshness: { source: "live-event", observedAt: 2_300, workerState: "active" },
        },
      ],
    });
    const recoveredStore = new PetLongTaskStore(filePath, () => 2_300);
    const closed: string[] = [];
    const coordinator = new PetLongTaskCoordinator({
      store: recoveredStore,
      projection,
      worker: {
        hasLiveWorker: () => true,
        requestWorker: async () => ({ ok: true as const, result: {} }),
      },
      launcher: {
        start: async () => ({ sessionId: task.sessionId, cwd: "/work/app" }),
      },
      now: () => 2_300,
      onTaskClosed: async (closedTask) => closed.push(closedTask.id),
    });
    await coordinator.start();

    expect(recoveredStore.get(task.id)).toMatchObject({
      status: "running",
      completedAt: undefined,
      closureRecordedAt: undefined,
    });
    expect(recoveredStore.get(task.id)?.artifacts).toEqual([
      { kind: "session", label: "Work session", reference: task.sessionId },
    ]);
    expect(closed).toEqual([]);
  });

  test("replays an unacknowledged terminal closure once after restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "pet-long-task-coordinator-"));
    roots.push(root);
    const filePath = join(root, "tasks.json");
    const seed = new PetLongTaskStore(filePath, () => 1_000);
    await seed.load();
    const task = await seed.create({
      id: "pet-task-replay",
      originClientMessageId: "message-replay",
      objective: "Finish durably",
      workspacePath: "/work/app",
      sessionId: "session-replay",
      at: 1_000,
    });
    await seed.transition(task.id, {
      kind: "completed",
      at: 2_000,
      summary: "Finished before the process exited",
    });

    const closed: string[] = [];
    const coordinator = new PetLongTaskCoordinator({
      store: new PetLongTaskStore(filePath, () => 3_000),
      projection: fakeProjection(),
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({ ok: false as const, message: "no worker" }),
      },
      launcher: {
        start: async () => ({ sessionId: "session-replay", cwd: "/work/app" }),
      },
      now: () => 3_000,
      onTaskClosed: async (closedTask) => {
        closed.push(closedTask.id);
      },
    });
    await coordinator.start();
    expect(closed).toEqual([task.id]);
    expect(coordinator.context().recent[0]?.taskId).toBe(task.id);
    coordinator.stop();

    const replayed: string[] = [];
    const afterAck = new PetLongTaskCoordinator({
      store: new PetLongTaskStore(filePath, () => 4_000),
      projection: fakeProjection(),
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({ ok: false as const, message: "no worker" }),
      },
      launcher: {
        start: async () => ({ sessionId: "session-replay", cwd: "/work/app" }),
      },
      now: () => 4_000,
      onTaskClosed: async (closedTask) => {
        replayed.push(closedTask.id);
      },
    });
    await afterAck.start();
    expect(replayed).toEqual([]);
    afterAck.stop();
  });

  test("retries failed work-memory distillation without replaying delivered closure effects", async () => {
    const root = await mkdtemp(join(tmpdir(), "pet-long-task-coordinator-"));
    roots.push(root);
    const filePath = join(root, "tasks.json");
    const seed = new PetLongTaskStore(filePath, () => 1_000);
    await seed.load();
    const task = await seed.create({
      id: "pet-task-memory-retry",
      originClientMessageId: "message-memory-retry",
      objective: "Persist the closure memory",
      workspacePath: "/work/app",
      sessionId: "session-memory-retry",
      at: 1_000,
    });
    await seed.transition(task.id, { kind: "completed", at: 2_000, summary: "done" });

    const closureDeliveries: string[] = [];
    let memoryAttempts = 0;
    const first = new PetLongTaskCoordinator({
      store: new PetLongTaskStore(filePath, () => 3_000),
      projection: fakeProjection(),
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({ ok: false as const, message: "no worker" }),
      },
      launcher: { start: async () => ({ sessionId: task.sessionId, cwd: "/work/app" }) },
      now: () => 3_000,
      onTaskClosed: async (closedTask) => {
        closureDeliveries.push(closedTask.id);
      },
      onTaskWorkMemory: async () => {
        memoryAttempts += 1;
        throw new Error("memory unavailable");
      },
    });
    await first.start();
    expect(first.context().recent[0]).toMatchObject({ taskId: task.id });
    expect(closureDeliveries).toEqual([task.id]);
    expect(memoryAttempts).toBe(1);
    first.stop();

    const replay = new PetLongTaskCoordinator({
      store: new PetLongTaskStore(filePath, () => 4_000),
      projection: fakeProjection(),
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({ ok: false as const, message: "no worker" }),
      },
      launcher: { start: async () => ({ sessionId: task.sessionId, cwd: "/work/app" }) },
      now: () => 4_000,
      onTaskClosed: async (closedTask) => {
        closureDeliveries.push(closedTask.id);
      },
      onTaskWorkMemory: async () => {
        memoryAttempts += 1;
      },
    });
    await replay.start();

    expect(closureDeliveries).toEqual([task.id]);
    expect(memoryAttempts).toBe(2);
    expect(replay.context().recent[0]).toMatchObject({ taskId: task.id });
    replay.stop();

    const persisted = new PetLongTaskStore(filePath);
    await persisted.load();
    expect(persisted.get(task.id)).toMatchObject({
      closureRecordedAt: 3_000,
      workMemoryRecordedAt: 4_000,
    });
  });

  test("keeps launch running, checkpoints output, and closes only on real completion", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-1",
      task: "Implement and verify the feature",
      goalObjective: "Implement and verify the feature",
      workspacePath: "/work/app",
      completionTarget: {
        kind: "im-gateway",
        channel: "wechat",
        target: "owner-conversation",
        replyAttachmentKinds: ["image", "file"],
      },
      continuationDepth: 1,
    });
    expect(h.store.get(launch.taskId)?.status).toBe("running");
    expect(h.store.get(launch.taskId)?.completionTarget).toEqual({
      kind: "im-gateway",
      channel: "wechat",
      target: "owner-conversation",
      replyAttachmentKinds: ["image", "file"],
    });
    expect(h.store.get(launch.taskId)?.continuationDepth).toBe(1);
    expect(h.closed).toEqual([]);

    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "assistant_message",
      message: { role: "assistant", content: "Implementation done; running final checks." },
    });
    expect(h.store.get(launch.taskId)?.summary).toBe("Implementation done; running final checks.");

    h.projection.emit({
      kind: "session-upsert",
      version: 2,
      generation: 1,
      observedAt: 2_100,
      session: {
        agentSessionId: launch.sessionId,
        ...h.identity(launch.sessionId),
        runState: "running",
        phase: "executing",
        summary: "模型处理中",
        queueDepth: 0,
        lastActivityAt: 2_100,
        pendingDecisionCount: 0,
        freshness: { source: "live-event", observedAt: 2_100, workerState: "active" },
      },
    });
    // The task is written to disk before it changes here.
    for (let i = 0; i < 1_000 && h.store.get(launch.taskId)?.summary !== "模型处理中"; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 2));
    expect(h.store.get(launch.taskId)).toMatchObject({
      summary: "模型处理中",
      resultSummary: "Implementation done; running final checks.",
    });

    h.tick(3_000);
    await h.stream(launch.sessionId, {
      type: "goal_progress",
      status: "met",
      goalId: "goal-1",
      revision: 1,
    });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "completed",
      summary: "Implementation done; running final checks.",
    });
    expect(h.closed).toEqual([{ id: launch.taskId, status: "completed" }]);

    // Duplicate projection completion is fenced and does not duplicate closure memory.
    h.projection.emit({
      kind: "session-upsert",
      version: 2,
      generation: 1,
      observedAt: 3_100,
      session: {
        agentSessionId: launch.sessionId,
        ...h.identity(launch.sessionId),
        runState: "terminal",
        queueDepth: 0,
        lastActivityAt: 3_100,
        pendingDecisionCount: 0,
        terminal: { status: "completed", at: 3_100, ...h.identity(launch.sessionId) },
        freshness: { source: "live-event", observedAt: 3_100, workerState: "active" },
      },
    });
    await Promise.resolve();
    expect(h.closed).toHaveLength(1);
  });

  test("records a successful generated-image tool result as a deliverable artifact", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-generated-image",
      task: "Generate a comic image",
      workspacePath: "/work/app",
    });

    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "tool_result",
      result: {
        id: "tool-1",
        toolName: "GenerateImage",
        result: "Image generated successfully and saved to /work/app/comic.png",
      },
    });

    expect(h.store.get(launch.taskId)?.artifacts).toContainEqual({
      kind: "file",
      label: "Generated image",
      reference: "/work/app/comic.png",
    });
  });

  test("does not promote a path from a generic tool result into a sendable artifact", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-found-image",
      task: "Find the latest generated comic",
      workspacePath: "/work/app",
    });

    await h.stream(launch.sessionId, {
      type: "tool_result",
      result: {
        id: "tool-find",
        toolName: "Bash",
        result: "/work/app/.code-shell/generated_images/latest comic.png\n",
      },
    });

    expect(h.store.get(launch.taskId)?.artifacts).toEqual([
      { kind: "session", label: "Work session", reference: launch.sessionId },
    ]);
  });

  test("does not confuse a generic completed turn with a verified Goal outcome", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-unverified-stop",
      task: "Finish the objective, not merely one turn",
      goalObjective: "Finish the objective, not merely one turn",
      workspacePath: "/work/app",
    });
    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "interrupted",
      waitingFor: "The work session stopped without a verified Goal-complete signal",
    });
    expect(h.closed).toEqual([]);
  });

  test("closes an ordinary Work Session without requiring a Goal", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-ordinary-completion",
      task: "Inspect the log and report the cause",
      workspacePath: "/work/app",
    });
    expect(h.store.get(launch.taskId)?.verificationMode).toBe("turn");

    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "assistant_message",
      message: { role: "assistant", content: "The cause is confirmed." },
    });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
    });

    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "completed",
      summary: "The cause is confirmed.",
    });
    expect(h.closed).toEqual([{ id: launch.taskId, status: "completed" }]);

    const cleared = await h.coordinator.clearTerminal();
    expect(cleared.tasks).toEqual([]);
    expect(h.store.get(launch.taskId)).toBeUndefined();
  });

  test("recovers a missed ordinary completion from the durable projection", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-recovered-turn-completion",
      task: "Inspect the durable result",
      workspacePath: "/work/app",
    });
    h.coordinator.stop();
    await h.store.flush();

    const closed: string[] = [];
    const recoveredStore = new PetLongTaskStore(join(h.root, "tasks.json"), () => 3_000);
    const recovered = new PetLongTaskCoordinator({
      store: recoveredStore,
      projection: fakeProjection({
        ...emptySnapshot(),
        observedAt: 2_000,
        sessions: [
          {
            agentSessionId: launch.sessionId,
            ...h.identity(launch.sessionId),
            runState: "terminal",
            queueDepth: 0,
            lastActivityAt: 2_000,
            pendingDecisionCount: 0,
            terminal: { status: "completed", at: 2_000, ...h.identity(launch.sessionId) },
            freshness: { source: "disk", observedAt: 2_000, workerState: "reclaimed" },
          },
        ],
      }),
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({ ok: false as const, message: "no worker" }),
      },
      launcher: {
        start: async () => ({ sessionId: launch.sessionId, cwd: "/work/app" }),
      },
      now: () => 3_000,
      onTaskClosed: async (task) => {
        closed.push(task.id);
      },
    });

    await recovered.start();

    expect(recoveredStore.get(launch.taskId)).toMatchObject({
      status: "completed",
      closureRecordedAt: 3_000,
    });
    expect(closed).toEqual([launch.taskId]);
    recovered.stop();
  });

  test.each([
    { projectionStatus: "completed" as const, expectedStatus: "completed" as const },
    { projectionStatus: "failed" as const, expectedStatus: "failed" as const },
    { projectionStatus: "cancelled" as const, expectedStatus: "cancelled" as const },
  ])(
    "moves a launched task from running to $expectedStatus on a real projection terminal",
    async ({ projectionStatus, expectedStatus }) => {
      const h = await harness();
      const launch = await h.coordinator.startDelegation({
        clientMessageId: `message-projection-${projectionStatus}`,
        task: `Reach a real ${projectionStatus} terminal`,
        workspacePath: "/work/app",
      });
      expect(h.store.get(launch.taskId)?.status).toBe("running");
      expect(h.closed).toEqual([]);

      h.tick(3_000);
      const closed = waitForTaskClosure(h.store, launch.taskId);
      h.projection.emit({
        kind: "session-upsert",
        version: 2,
        generation: 1,
        observedAt: 2_000,
        session: {
          agentSessionId: launch.sessionId,
          ...h.identity(launch.sessionId),
          runState: "terminal",
          summary: projectionStatus === "failed" ? "Projection reported a failure" : undefined,
          queueDepth: 0,
          lastActivityAt: 2_000,
          pendingDecisionCount: 0,
          terminal: { status: projectionStatus, at: 2_000, ...h.identity(launch.sessionId) },
          freshness: { source: "live-event", observedAt: 2_000, workerState: "active" },
        },
      });
      await closed;

      const terminal = h.store.get(launch.taskId);
      expect(terminal).toMatchObject({
        status: expectedStatus,
        completedAt: 2_000,
        closureRecordedAt: 3_000,
      });
      expect(terminal?.events.map((event) => event.kind)).toEqual([
        "created",
        "run-bound",
        "started",
        expectedStatus,
        "closure-recorded",
      ]);
      if (expectedStatus === "failed") {
        expect(terminal?.lastError).toBe("Projection reported a failure");
      }
      expect(h.closed).toEqual([{ id: launch.taskId, status: expectedStatus }]);
    },
  );

  test("waits for a background notification instead of closing on the generic Session terminal", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-background-wait",
      task: "Delegate the implementation and report its result",
      workspacePath: "/work/app",
    });

    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      completionKind: "background_wait",
    });

    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "waiting",
      phase: "waiting-worker",
      waitingFor: "The work session yielded until its background result notification arrives",
    });
    expect(h.closed).toEqual([]);

    // Session projection writes a generic completed terminal whenever the
    // foreground turn yields. That terminal is not evidence that the detached
    // background command finished, so it must not close the durable task.
    h.projection.emit({
      kind: "session-upsert",
      version: 2,
      generation: 1,
      observedAt: 2_100,
      session: {
        agentSessionId: launch.sessionId,
        ...h.identity(launch.sessionId),
        runState: "terminal",
        queueDepth: 0,
        lastActivityAt: 2_100,
        pendingDecisionCount: 0,
        terminal: { status: "completed", at: 2_100, ...h.identity(launch.sessionId) },
        freshness: { source: "live-event", observedAt: 2_100, workerState: "active" },
      },
    });
    await Bun.sleep(10);
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "waiting",
      phase: "waiting-worker",
    });
    expect(h.closed).toEqual([]);

    // The background-result notification starts a new foreground run in the
    // same Session. Only that run's ordinary final response closes the task.
    h.tick(3_000);
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      runId: "background-result-run",
      previousRunId: h.identity(launch.sessionId).runId,
    });
    await h.stream(launch.sessionId, { type: "turn_complete", reason: "completed" });
    expect(h.store.get(launch.taskId)?.status).toBe("running");
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      runId: "background-result-run",
      type: "stream_request_start",
      turnNumber: 2,
    });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      runId: "background-result-run",
      type: "assistant_message",
      message: { role: "assistant", content: "The background download finished." },
    });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      runId: "background-result-run",
      type: "turn_complete",
      reason: "completed",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "completed",
      summary: "The background download finished.",
    });
    expect(h.closed).toEqual([{ id: launch.taskId, status: "completed" }]);
  });

  test("Claude background progress keeps a delegated task pending until the original run completes", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "claude-background",
      task: "Read notes",
      workspacePath: "/work/app",
    });
    const background = {
      type: "runtime_background_tasks",
      waiting: true,
      tasks: [{ id: "a", kind: "subagent" }],
      hasMore: false,
    };
    await h.stream(launch.sessionId, background);
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "waiting",
      phase: "waiting-worker",
    });
    expect(h.closed).toHaveLength(0);
    await h.stream(launch.sessionId, { ...background, waiting: false, tasks: [] });
    expect(h.store.get(launch.taskId)).toMatchObject({ status: "running", phase: "executing" });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      text: "Found the notes.",
    });
    expect(h.store.get(launch.taskId)?.status).toBe("completed");
  });

  test("an empty provider refusal interrupts delegated work and retains its reason", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-provider-stop",
      task: "Summarize the report",
      workspacePath: "/work/app",
    });
    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      text: "",
      outcome: { didWork: false, backgroundPending: false, modelStop: "refused" },
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "interrupted",
      waitingFor: "The model declined the work session request",
    });
    expect(h.closed).toEqual([]);
  });

  test("a Codex wait is visible and clears only after the same delegated run resumes", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "codex-status",
      task: "Read notes",
      workspacePath: "/work/app",
    });
    await h.stream(launch.sessionId, { type: "runtime_thread_status", status: "waiting_input" });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "waiting",
      phase: "waiting-user",
      runtimeWait: "input",
    });
    await h.stream(launch.sessionId, {
      type: "runtime_background_terminals",
      terminals: [{ processId: "term" }],
      hasMore: false,
    });
    expect(h.store.get(launch.taskId)?.status).toBe("waiting");
    await h.stream(launch.sessionId, { type: "runtime_thread_status", status: "active" });
    expect(h.store.get(launch.taskId)).toMatchObject({ status: "running", phase: "executing" });
    expect(h.store.get(launch.taskId)?.runtimeWait).toBeUndefined();
    await h.stream(launch.sessionId, { type: "turn_complete", reason: "completed", text: "Read." });
    expect(h.store.get(launch.taskId)?.status).toBe("completed");
  });

  test("does not report a run-limit stop as ordinary completion", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-limit-stop",
      task: "Finish within the run budget",
      workspacePath: "/work/app",
    });

    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      completionKind: "limit_stop",
    });

    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "interrupted",
      waitingFor: "The work session reached its run limit before a final response",
    });
    expect(h.closed).toEqual([]);
  });

  test("a completion kind from a newer core interrupts the task without completing it", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-unknown-kind",
      task: "Finish the delegated implementation",
      workspacePath: "/work/app",
    });
    h.tick(2_000);

    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      completionKind: "handed_off",
      text: "Handed off.",
    });

    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "interrupted",
      waitingFor: "The work session ended in a way this version does not recognise",
    });
    expect(h.closed).toEqual([]);
  });

  test("continues and reports completion after an explicit Goal clear", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-goal-clear",
      task: "Finish the delegated implementation",
      goalObjective: "Finish the delegated implementation",
      workspacePath: "/work/app",
    });

    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "goal_cleared",
      goalId: "goal-1",
      revision: 2,
    });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      completionKind: "goal_control_stop",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "interrupted",
      verificationMode: "turn",
    });

    h.tick(3_000);
    await h.stream(launch.sessionId, {
      type: "stream_request_start",
      turnNumber: 2,
    });
    await h.stream(launch.sessionId, {
      type: "assistant_message",
      message: { role: "assistant", content: "The delegated work finished successfully." },
    });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
    });

    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "completed",
      summary: "The delegated work finished successfully.",
    });
    expect(h.closed).toEqual([{ id: launch.taskId, status: "completed" }]);
  });

  test("records Goal exhaustion as a retryable failure, never success", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-exhausted",
      task: "Finish within the continuation budget",
      goalObjective: "Finish within the continuation budget",
      workspacePath: "/work/app",
    });
    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "goal_progress",
      status: "exhausted",
      goalId: "goal-1",
      revision: 1,
    });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "failed",
      lastError: "The Goal continuation limit was exhausted before completion",
    });
    expect(h.closed).toEqual([{ id: launch.taskId, status: "failed" }]);
  });

  test("projects pending decisions into waiting state and resumes after resolution", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-wait",
      task: "Deploy the app",
      workspacePath: "/work/app",
    });
    await h.stream(launch.sessionId, {
      type: "assistant_message",
      message: { role: "assistant", content: "Deployment is prepared and awaiting approval." },
    });
    h.projection.emit({
      kind: "pending-upsert",
      version: 2,
      generation: 1,
      observedAt: 2_000,
      pending: {
        agentSessionId: launch.sessionId,
        ...h.identity(launch.sessionId),
        requestId: "request-1",
        workerGeneration: 1,
        kind: "tool_approval",
        title: "Approve deployment",
        createdAt: 2_000,
        status: "pending",
      },
    });
    await waitForTaskStatus(h.store, launch.taskId, "waiting");
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "waiting",
      waitingFor: "Approve deployment",
    });
    expect(h.coordinator.context().active[0]).toMatchObject({
      taskId: launch.taskId,
      summary: "Deployment is prepared and awaiting approval.",
      waitingFor: "Approve deployment",
      nextAction: "Open the work session and resolve the pending decision",
    });
    h.projection.emit({
      kind: "pending-remove",
      version: 3,
      generation: 1,
      observedAt: 2_100,
      sessionId: launch.sessionId,
      requestId: "request-1",
    });
    await waitForTaskStatus(h.store, launch.taskId, "running");
    expect(h.store.get(launch.taskId)?.status).toBe("running");
  });

  test("a cold native resume checks the persisted pause before kicking its worker", async () => {
    const updates: unknown[] = [];
    let live = true;
    let paused = false;
    const objective = "Check the release";
    const h = await harness(emptySnapshot(), {
      worker: {
        hasLiveWorker: () => live,
        requestWorker: async (method, params) => {
          if (method === "agent/goalGet") {
            live = true;
            return {
              ok: true,
              result: { goal: objective, goalId: "stored", revision: paused ? 2 : 1, paused },
            };
          }
          if (method === "agent/goalUpdate") {
            updates.push(params);
            paused = params.paused === true;
            return { ok: true, result: { updated: true } };
          }
          return { ok: true, result: {} };
        },
      },
    });
    const { taskId, sessionId } = await h.coordinator.startDelegation({
      clientMessageId: "cold-native",
      task: objective,
      goalObjective: objective,
      workspacePath: "/work/app",
    });
    expect((await h.coordinator.control({ taskId, action: "pause" })).ok).toBe(true);
    expect(paused).toBe(true);
    live = false;
    expect((await h.coordinator.control({ taskId, action: "resume" })).ok).toBe(true);
    expect(updates).toHaveLength(2);
    expect(updates.at(-1)).toEqual({
      sessionId,
      paused: false,
      continues: true,
      expectedGoalId: "stored",
      expectedRevision: 2,
    });
    expect(h.launches).toHaveLength(1);
    h.coordinator.stop();
  });

  test("supports explicit pause and resume with the same durable session", async () => {
    const h = await harness(emptySnapshot(), {
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async (method) => {
          expect(method).toBe("agent/goalGet");
          return {
            ok: true,
            result: {
              goal: "Finish a long migration",
              goalId: "stored",
              revision: 2,
              paused: false,
            },
          };
        },
      },
    });
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-control",
      task: "Finish a long migration",
      goalObjective: "Finish a long migration",
      workspacePath: "/work/app",
    });
    const paused = await h.coordinator.control({ taskId: launch.taskId, action: "pause" });
    expect(paused.ok && paused.task.status).toBe("paused");
    const resumed = await h.coordinator.control({ taskId: launch.taskId, action: "resume" });
    expect(resumed.ok && resumed.task.status).toBe("running");
    expect(h.launches.at(-1)).toMatchObject({
      targetSessionId: launch.sessionId,
      goalContinuation: { goalId: "stored", revision: 2 },
    });
  });

  test("retries a failed task in the same Session and can cancel the new attempt", async () => {
    const h = await harness(emptySnapshot(), {
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async (method) => {
          expect(method).toBe("agent/goalGet");
          return {
            ok: true,
            result: {
              goal: "Finish a recoverable migration",
              goalId: "stored",
              revision: 2,
              paused: false,
            },
          };
        },
      },
    });
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-retry-cancel",
      task: "Finish a recoverable migration",
      goalObjective: "Finish a recoverable migration",
      workspacePath: "/work/app",
    });
    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "error",
      error: "temporary worker failure",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({ status: "failed", attempt: 1 });

    const retried = await h.coordinator.control({ taskId: launch.taskId, action: "retry" });
    expect(retried.ok && retried.task).toMatchObject({ status: "running", attempt: 2 });
    expect(h.launches.at(-1)).toMatchObject({
      targetSessionId: launch.sessionId,
      goalContinuation: { goalId: "stored", revision: 2 },
    });

    const cancelled = await h.coordinator.control({ taskId: launch.taskId, action: "cancel" });
    expect(cancelled.ok && cancelled.task).toMatchObject({ status: "cancelled", attempt: 2 });
    expect(h.closed).toEqual([
      { id: launch.taskId, status: "failed" },
      { id: launch.taskId, status: "cancelled" },
    ]);
    expect(h.store.get(launch.taskId)?.closureRecordedAt).toBeDefined();
    const cleared = await h.coordinator.clearTerminalTask(launch.taskId);
    expect(cleared.tasks).toEqual([]);
  });

  test("cancelling a WeChat task invokes rule cleanup once even when cleared", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-owner-clears-wechat-task",
      task: "Inventory linked repositories",
      workspacePath: "/work/app",
      completionTarget: { kind: "im-gateway", channel: "wechat", target: "owner" },
    });
    const cancelled = await h.coordinator.control({ taskId: launch.taskId, action: "cancel" });
    expect(cancelled.ok && cancelled.task.status).toBe("cancelled");
    expect(h.store.get(launch.taskId)?.closureRecordedAt).toBeDefined();
    const cleared = await h.coordinator.clearTerminal();
    expect(cleared.tasks).toEqual([]);
    expect(h.closed).toEqual([{ id: launch.taskId, status: "cancelled" }]);
  });

  test.each(["resume", "retry"] as const)(
    "%s refuses a different Goal with the original objective",
    async (action) => {
      const objective = "Verify the build";
      const methods: string[] = [];
      const h = await harness(emptySnapshot(), {
        worker: {
          hasLiveWorker: () => false,
          requestWorker: async (method) => {
            methods.push(method);
            if (method === "agent/goalUpdate") return { ok: true, result: { updated: true } };
            const paused = action === "resume";
            return {
              ok: true,
              result: { goal: objective, goalId: "other", revision: 1, paused },
            };
          },
        },
      });
      const { sessionId, taskId } = await h.coordinator.startDelegation({
        clientMessageId: "goal-replaced",
        task: objective,
        goalObjective: objective,
        workspacePath: "/work/app",
      });
      const old = { goalId: "old", revision: 1 };
      if (action === "retry")
        await h.stream(sessionId, { type: "goal_progress", status: "exhausted", ...old, round: 1 });
      else {
        await h.stream(sessionId, { type: "goal_set", objective, ...old, replaced: false });
        await h.store.transition(taskId, { kind: "interrupted", at: 1100, reason: "stopped" });
      }
      expect((await h.coordinator.control({ taskId, action })).ok).toBe(false);
      expect(methods).toEqual(["agent/goalGet"]);
      expect(h.launches).toHaveLength(1);
      const restored = new PetLongTaskStore(join(h.root, "tasks.json"));
      await restored.load();
      expect(restored.get(taskId)?.goalId).toBe("old");
    },
  );

  test("resume keeps the empty Goal condition until dispatch and accepts its new identity", async () => {
    const objective = "Verify the build";
    let reads = 0;
    const h = await harness(emptySnapshot(), {
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({
          ok: true,
          result:
            ++reads === 1
              ? { goal: null, paused: false }
              : { goal: objective, goalId: "fresh", revision: 2, paused: false },
        }),
      },
    });
    const { sessionId, taskId } = await h.coordinator.startDelegation({
      clientMessageId: "goal-absent",
      task: objective,
      goalObjective: objective,
      goalContinuation: { goalId: "old", revision: 1 },
      targetSessionId: "existing-session",
      workspacePath: "/work/app",
    });
    await h.store.transition(taskId, { kind: "interrupted", at: 1100, reason: "stopped" });
    h.tick(1200);
    expect((await h.coordinator.control({ taskId, action: "resume" })).ok).toBe(true);
    expect(h.launches[1]).toMatchObject({ goalObjective: objective, requireNoGoal: true });
    expect(h.launches[1]).not.toHaveProperty("goalContinuation");
    await h.stream(sessionId, {
      type: "goal_set",
      objective,
      goalId: "fresh",
      revision: 1,
      replaced: false,
    });
    await h.stream(sessionId, { type: "error", error: "lost worker" });
    expect((await h.coordinator.control({ taskId, action: "retry" })).ok).toBe(true);
    expect(h.launches[2]).toMatchObject({ goalContinuation: { goalId: "fresh", revision: 2 } });
  });

  test.each([true, false])(
    "resume never unpauses another goal that took over the session (live=%s)",
    async (live) => {
      const updates: unknown[] = [];
      const h = await harness(emptySnapshot(), {
        worker: {
          hasLiveWorker: () => live,
          requestWorker: async (method, params) => {
            if (method === "agent/goalGet")
              return {
                ok: true,
                result: { goal: "Someone else's goal", goalId: "new", revision: 1, paused: true },
              };
            if (method === "agent/goalUpdate") updates.push(params);
            return { ok: true, result: { updated: true } };
          },
        },
      });
      const launch = await h.coordinator.startDelegation({
        clientMessageId: "goal-replaced",
        task: "Original goal",
        goalObjective: "Original goal",
        workspacePath: "/work/app",
      });
      await h.store.transition(launch.taskId, {
        kind: "interrupted",
        at: 1100,
        reason: "restarted",
      });
      const result = await h.coordinator.control({ taskId: launch.taskId, action: "resume" });
      expect(result.ok).toBe(false);
      expect(!result.ok && result.message).toContain("目标");
      expect(updates).toEqual([]);
      expect(h.launches).toHaveLength(1);
    },
  );

  test.each([
    ["retry", true],
    ["retry", false],
    ["resume", true],
    ["resume", false],
  ] as const)(
    "%s starts the objective again once its Goal has ended (live=%s)",
    async (action, live) => {
      const h = await harness(emptySnapshot(), {
        worker: {
          hasLiveWorker: () => live,
          requestWorker: async (method) => {
            expect(method).toBe("agent/goalGet");
            // What Core answers for an exhausted Goal.
            return { ok: true, result: { ok: true, goal: null, paused: false } };
          },
        },
      });
      const launch = await h.coordinator.startDelegation({
        clientMessageId: "goal-ended",
        task: "Finish the migration",
        goalObjective: "Finish the migration",
        workspacePath: "/work/app",
      });
      h.tick(2_000);
      if (action === "retry")
        await h.stream(launch.sessionId, {
          type: "goal_progress",
          status: "exhausted",
          goalId: "ended",
          revision: 1,
        });
      else
        await h.store.transition(launch.taskId, {
          kind: "interrupted",
          at: 2_000,
          reason: "stopped",
        });
      const result = await h.coordinator.control({ taskId: launch.taskId, action });
      expect(result.ok && result.task.status).toBe("running");
      expect(h.launches).toHaveLength(2);
      expect(h.launches[1]).toMatchObject({
        targetSessionId: launch.sessionId,
        goalObjective: "Finish the migration",
        requireNoGoal: true,
        redrive: true,
      });
      expect(h.launches[1]).not.toHaveProperty("goalContinuation");
    },
  );

  test("resume and retry are re-drives that keep the IM route and re-arm the rule", async () => {
    const started: PetLongTask[] = [];
    const h = await harness(emptySnapshot(), {
      onDelegationStarted: async (task) => {
        started.push(task);
      },
    });
    const route = { kind: "im-gateway" as const, channel: "wechat", target: "owner" };
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-redrive",
      task: "Finish a long migration",
      workspacePath: "/work/app",
      completionTarget: route,
    });
    expect(h.launches[0]).not.toHaveProperty("redrive");

    await h.coordinator.control({ taskId: launch.taskId, action: "pause" });
    const resumed = await h.coordinator.control({ taskId: launch.taskId, action: "resume" });
    expect(resumed.ok).toBe(true);
    expect(h.launches.at(-1)).toMatchObject({ redrive: true, completionTarget: route });

    h.tick(2_000);
    await h.stream(launch.sessionId, { type: "error", error: "temporary worker failure" });
    expect(h.store.get(launch.taskId)).toMatchObject({ status: "failed" });
    const retried = await h.coordinator.control({ taskId: launch.taskId, action: "retry" });
    expect(retried.ok && retried.task).toMatchObject({ status: "running", attempt: 2 });
    expect(h.launches.at(-1)).toMatchObject({ redrive: true, completionTarget: route });
    // The failed attempt's closure spent the automatic rule; each re-drive re-arms it.
    expect(started.map((task) => [task.id, task.attempt])).toEqual([
      [launch.taskId, 1],
      [launch.taskId, 1],
      [launch.taskId, 2],
    ]);
    h.coordinator.stop();
  });

  test("retrying a delegation the worker never accepted still sends the brief", async () => {
    const started: PetLongTask[] = [];
    const h = await harness(emptySnapshot(), {
      onDelegationStarted: async (task) => {
        started.push(task);
      },
    });
    const route = { kind: "im-gateway" as const, channel: "lark", target: "owner" };
    const created = await h.store.create({
      id: "never-accepted",
      originClientMessageId: "never-accepted",
      objective: "Rename billing",
      workspacePath: "/work/app",
      sessionId: "work-never",
      completionTarget: route,
      at: 1_000,
    });
    await h.store.transition(created.id, { kind: "failed", at: 1_001, error: "worker offline" });
    const retried = await h.coordinator.control({ taskId: created.id, action: "retry" });
    expect(retried.ok).toBe(true);
    expect(h.launches.at(-1)).toMatchObject({ completionTarget: route });
    expect(h.launches.at(-1)).not.toHaveProperty("redrive");
    expect(started).toHaveLength(1);
    h.coordinator.stop();
  });

  test("ignores an old terminal replay after retrying the same Session", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-retry-fence",
      task: "Retry without replaying the old failure",
      workspacePath: "/work/app",
    });
    h.tick(2_000);
    await h.stream(launch.sessionId, {
      type: "error",
      error: "attempt one failed",
    });
    h.tick(3_000);
    const retried = await h.coordinator.control({ taskId: launch.taskId, action: "retry" });
    expect(retried.ok && retried.task).toMatchObject({ status: "running", attempt: 2 });

    h.projection.emit({
      kind: "session-upsert",
      version: 2,
      generation: 1,
      observedAt: 3_100,
      session: {
        agentSessionId: launch.sessionId,
        runState: "terminal",
        queueDepth: 0,
        lastActivityAt: 2_000,
        pendingDecisionCount: 0,
        terminal: { status: "failed", at: 2_000 },
        freshness: { source: "disk", observedAt: 3_100, workerState: "reclaimed" },
      },
    });
    await Bun.sleep(10);

    expect(h.store.get(launch.taskId)).toMatchObject({ status: "running", attempt: 2 });
    expect(h.closed).toEqual([{ id: launch.taskId, status: "failed" }]);
  });

  test("ignores a dormant Session terminal older than a fresh reuse attempt", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-reuse-fence",
      task: "Continue the dormant Session",
      workspacePath: "/work/app",
      targetSessionId: "dormant-session",
    });
    h.projection.emit({
      kind: "session-upsert",
      version: 2,
      generation: 1,
      observedAt: 1_100,
      session: {
        agentSessionId: launch.sessionId,
        runState: "terminal",
        queueDepth: 0,
        lastActivityAt: 900,
        pendingDecisionCount: 0,
        terminal: { status: "completed", at: 900 },
        freshness: { source: "disk", observedAt: 1_100, workerState: "reclaimed" },
      },
    });
    h.projection.emit({
      kind: "reset",
      version: 3,
      generation: 1,
      observedAt: 1_100,
    });
    await Bun.sleep(10);

    expect(h.store.get(launch.taskId)).toMatchObject({ status: "running", attempt: 1 });
    expect(h.store.get(launch.taskId)?.events.map((event) => event.kind)).toEqual([
      "created",
      "run-bound",
      "started",
    ]);
    expect(h.closed).toEqual([]);
  });

  test("leaves the ledger running when a live worker rejects cancellation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pet-long-task-cancel-failure-"));
    roots.push(root);
    const store = new PetLongTaskStore(join(root, "tasks.json"), () => 1_000);
    const errors: string[] = [];
    const coordinator = new PetLongTaskCoordinator({
      store,
      projection: fakeProjection(),
      worker: {
        hasLiveWorker: () => true,
        requestWorker: async (method) =>
          method === "agent/cancel"
            ? { ok: false as const, message: "worker refused cancel" }
            : { ok: true as const, result: {} },
      },
      launcher: {
        start: async () => ({ sessionId: "cancel-failure-session", cwd: "/work/app" }),
      },
      now: () => 1_000,
      onBackgroundError: (_operation, error) => errors.push(String(error)),
    });
    await coordinator.start();
    const launch = await coordinator.startDelegation({
      clientMessageId: "message-cancel-failure",
      task: "Keep running if cancel fails",
      workspacePath: "/work/app",
      targetSessionId: "cancel-failure-session",
    });

    const result = await coordinator.control({ taskId: launch.taskId, action: "cancel" });
    expect(result).toMatchObject({ ok: false, code: "worker-error" });
    expect(store.get(launch.taskId)?.status).toBe("running");
    expect(errors[0]).toContain("worker refused cancel");
  });

  test("closes the ledger when cancellation finds the Session already gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "pet-long-task-cancel-missing-session-"));
    roots.push(root);
    const store = new PetLongTaskStore(join(root, "tasks.json"), () => 1_000);
    const coordinator = new PetLongTaskCoordinator({
      store,
      projection: fakeProjection(),
      worker: {
        hasLiveWorker: () => true,
        requestWorker: async (method) =>
          method === "agent/cancel"
            ? {
                ok: false as const,
                message: "No such session: s-already-gone",
                code: ErrorCodes.SessionClosed,
              }
            : { ok: true as const, result: {} },
      },
      launcher: {
        start: async () => ({ sessionId: "s-already-gone", cwd: "/work/app" }),
      },
      now: () => 1_000,
    });
    await coordinator.start();
    const launch = await coordinator.startDelegation({
      clientMessageId: "message-cancel-missing-session",
      task: "Close a stale Mimi task",
      workspacePath: "/work/app",
      targetSessionId: "s-already-gone",
    });

    const result = await coordinator.control({ taskId: launch.taskId, action: "cancel" });

    expect(result.ok && result.task).toMatchObject({ status: "cancelled" });
    expect(store.get(launch.taskId)?.status).toBe("cancelled");
  });

  test("persists core Goal pause and wakes it in place when the worker is live", async () => {
    const root = await mkdtemp(join(tmpdir(), "pet-long-task-live-goal-"));
    roots.push(root);
    const store = new PetLongTaskStore(join(root, "tasks.json"), () => 1_000);
    const projection = fakeProjection();
    const methods: string[] = [];
    let revision = 1;
    let paused = false;
    let launchCount = 0;
    const coordinator = new PetLongTaskCoordinator({
      store,
      projection,
      worker: {
        hasLiveWorker: () => true,
        requestWorker: async (method, params) => {
          methods.push(method);
          if (method === "agent/goalGet") {
            return {
              ok: true,
              result: {
                ok: true,
                goal: "Finish the live goal",
                goalId: "goal-1",
                revision,
                paused,
              },
            };
          }
          if (method === "agent/goalUpdate") {
            paused = params.paused === true;
            // Mimi resumes it, not its user: the turn keeps to the last run's permission.
            expect(params.continues).toBe(paused ? undefined : true);
            revision += 1;
            return { ok: true, result: { ok: true, updated: true, revision, paused } };
          }
          return { ok: true, result: { ok: true } };
        },
      },
      launcher: {
        start: async (delegation) => {
          launchCount += 1;
          return {
            sessionId:
              delegation.targetSessionId ?? petDelegationSessionId(delegation.clientMessageId),
            cwd: delegation.workspacePath ?? "/safe/no-repo",
          };
        },
      },
      now: () => 1_000,
    });
    await coordinator.start();
    const launch = await coordinator.startDelegation({
      clientMessageId: "message-live-goal",
      task: "Finish the live goal",
      goalObjective: "Finish the live goal",
      workspacePath: "/work/app",
    });
    const identity = {
      runId: "live-goal-run",
      clientMessageId: petDelegationClientMessageId("message-live-goal"),
    };
    await observeSessionEvent(coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      ...identity,
    });
    expect((await coordinator.control({ taskId: launch.taskId, action: "pause" })).ok).toBe(true);
    expect(paused).toBe(true);
    expect((await coordinator.control({ taskId: launch.taskId, action: "resume" })).ok).toBe(true);
    expect(paused).toBe(false);
    expect(launchCount).toBe(1);
    // GoalUpdate can resume an existing Goal loop without session_started.
    await observeSessionEvent(coordinator, launch.sessionId, {
      type: "goal_progress",
      status: "met",
      round: 1,
      ...identity,
    });
    await observeSessionEvent(coordinator, launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      text: "Verified Goal result",
      ...identity,
    });
    expect(store.get(launch.taskId)).toMatchObject({
      status: "completed",
      resultSummary: "Verified Goal result",
      ...identity,
    });
    expect(methods).toEqual([
      "agent/goalGet",
      "agent/goalUpdate",
      "agent/cancel",
      "agent/goalGet",
      "agent/goalUpdate",
    ]);
  });

  test("marks a formerly running durable task interrupted after process recovery", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-recovery",
      task: "Finish overnight work",
      workspacePath: "/work/app",
    });
    await h.store.flush();
    h.coordinator.stop();

    const recoveredStore = new PetLongTaskStore(join(h.root, "tasks.json"), () => 5_000);
    const recovered = new PetLongTaskCoordinator({
      store: recoveredStore,
      projection: fakeProjection({
        ...emptySnapshot(),
        workerState: "reclaimed",
        observedAt: 5_000,
      }),
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({ ok: false, message: "no worker" }),
      },
      launcher: { start: async () => ({ sessionId: launch.sessionId, cwd: "/work/app" }) },
      now: () => 5_000,
    });
    await recovered.start();
    expect(recoveredStore.get(launch.taskId)).toMatchObject({
      status: "interrupted",
      nextAction: "Resume from the durable work session",
      // The snapshot says why the Session is gone: its worker was reclaimed.
      waitingFor: "The worker was reclaimed before task completion was observed",
    });
  });
});

describe("one interpretation for the long task and the notice rules", () => {
  test("an exhausted Goal fails the task and tells the owner the Session is blocked", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "message-shared-outcome",
      task: "Finish within the continuation budget",
      goalObjective: "Finish within the continuation budget",
      workspacePath: "/work/app",
    });
    h.tick(2_000);
    const drafts: NoticeDraft[] = [];
    const rule = {
      id: "rule-blocked",
      version: 1,
      state: "active",
      when: {
        kind: "session",
        sessionId: launch.sessionId,
        events: ["done", "failed", "blocked"],
        scope: "goal",
        armedAt: 0,
      },
      attention: "always",
      channel: "auto",
      target: { kind: "owner" },
    } as unknown as NoticeRule;
    const watcher = new PetSessionRuleWatcher({
      rules: { activeForSession: () => [rule], update: async () => rule },
      onNotice: (draft) => drafts.push(draft),
      onPendingDecision: () => undefined,
      // The task owns the run; blocked is still the rules' to report.
      deliveries: createPetDeliveryResolver({
        rules: { activeForSession: () => [rule] },
        longTasks: h.store,
        replyRoutes: async () => [],
        delegatedFromDesktop: () => "auto",
      }),
      isSessionBusy: () => false,
      isEligibleSession: () => true,
    });
    const handed: Array<{ to: string; outcomes: readonly SessionOutcome[] }> = [];
    const work: Promise<void>[] = [];
    const tap = createSessionOutcomeTap({
      coordinator: (sessionId, event, outcomes) => {
        handed.push({ to: "coordinator", outcomes });
        work.push(h.coordinator.observeSessionEvent(sessionId, event, outcomes));
      },
      watcher: (sessionId, outcomes) => {
        handed.push({ to: "watcher", outcomes });
        work.push(watcher.observe(sessionId, outcomes));
      },
    });

    tap(launch.sessionId, {
      ...h.identity(launch.sessionId),
      type: "goal_progress",
      status: "exhausted",
      goalId: "goal-1",
      revision: 1,
    });
    await Promise.all(work);

    expect(handed.map((entry) => entry.to)).toEqual(["coordinator", "watcher"]);
    expect(handed[0]!.outcomes).toHaveLength(1);
    expect(handed[1]!.outcomes[0]).toBe(handed[0]!.outcomes[0]);
    expect(handed[0]!.outcomes[0]).toMatchObject({
      kind: "blocked",
      reason: "goal_exhausted",
      final: false,
    });
    // The same outcome, two deliberate readings.
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "failed",
      lastError: "The Goal continuation limit was exhausted before completion",
    });
    expect(drafts.map((draft) => [draft.kind, draft.dedupeKey])).toEqual([
      [
        "session.paused",
        `${launch.sessionId}:goal-pause:goal-1:1:${h.identity(launch.sessionId).runId}`,
      ],
    ]);
  });
  test("a user run that replaces the task's unfinished run interrupts it instead of adopting it", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "runtime-swap",
      task: "Fix image sending",
      workspacePath: "/work/app",
    });
    const original = h.identity(launch.sessionId);
    h.tick(2_000);
    // Switching the Session to another runtime replays the last message as a
    // user run; the provider does not echo the submit id, only the trigger.
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      runId: "claude-run",
      previousRunId: original.runId,
      trigger: "user",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({
      status: "interrupted",
      runId: original.runId,
    });
    // Approvals in later runs of the Session do not revive the task.
    h.projection.emit({
      kind: "pending-upsert",
      version: 2,
      generation: 1,
      observedAt: 2_100,
      pending: {
        agentSessionId: launch.sessionId,
        requestId: "later-approval",
        workerGeneration: 1,
        kind: "tool_approval",
        title: "Approve Bash",
        createdAt: 2_100,
        status: "pending",
      },
    });
    await Bun.sleep(10);
    expect(h.store.get(launch.taskId)?.status).toBe("interrupted");
  });

  test("a background wake still continues the task's run", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "background-wake",
      task: "Wait for the build",
      workspacePath: "/work/app",
    });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      runId: "wake-run",
      previousRunId: h.identity(launch.sessionId).runId,
      trigger: "background_wake",
    });
    expect(h.store.get(launch.taskId)).toMatchObject({ status: "running", runId: "wake-run" });
  });

  test("restore closes a task whose Session already finished a later run", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation({
      clientMessageId: "stuck-running",
      task: "Fix image sending",
      workspacePath: "/work/app",
    });
    expect(h.store.get(launch.taskId)?.status).toBe("running");
    const session = {
      agentSessionId: launch.sessionId,
      runId: "later-run",
      runState: "terminal" as const,
      queueDepth: 0,
      lastActivityAt: 5_000,
      pendingDecisionCount: 0,
      terminal: { status: "completed" as const, at: 5_000, runId: "later-run" },
      freshness: { source: "disk" as const, observedAt: 5_100, workerState: "active" as const },
    };
    h.projection.setSnapshot({ ...emptySnapshot(), sessions: [session], observedAt: 5_100 });
    h.projection.emit({ kind: "reset", version: 2, generation: 1, observedAt: 5_100 });
    await waitForTaskStatus(h.store, launch.taskId, "interrupted");
    expect(h.store.get(launch.taskId)?.runId).toBe(h.identity(launch.sessionId).runId);
  });
});

describe("durable controls for a waiting Work input", () => {
  const request = {
    clientMessageId: "mimi-launch-v1:waiting",
    task: "Track an export",
    workspacePath: "/work/app",
  };
  const yielded = { type: "turn_complete", reason: "completed", completionKind: "background_wait" };
  for (const action of ["pause", "cancel"] as const)
    test(action + " withdraws only the input that started the wait", async () => {
      const stopped: Record<string, unknown>[] = [];
      const h = await harness(emptySnapshot(), {
        worker: {
          hasLiveWorker: () => true,
          requestWorker: async (method, params) => {
            stopped.push(params);
            return {
              ok: true,
              result: {
                stopped: method === "agent/cancel" && params.withdrawInput === true,
                withdrawn: true,
              },
            };
          },
        },
      });
      try {
        const launch = await h.coordinator.startDelegation(request);
        await h.stream(launch.sessionId, yielded);
        const before = h.store.get(launch.taskId)!;
        expect(before.status).toBe("waiting");
        expect(await h.coordinator.control({ taskId: launch.taskId, action })).toMatchObject({
          ok: true,
          task: { status: action === "pause" ? "paused" : "cancelled" },
        });
        expect(stopped.at(-1)).toMatchObject({
          sessionId: launch.sessionId,
          expectedRunId: before.runId,
          expectedClientMessageId: before.clientMessageId,
          withdrawInput: true,
        });
      } finally {
        h.coordinator.stop();
      }
    });

  test("restart waits for restored work and interrupts and reports only a confirmed missing wait", async () => {
    const h = await harness();
    const launch = await h.coordinator.startDelegation(request);
    h.tick(2000);
    await h.stream(launch.sessionId, yielded);
    h.coordinator.stop();
    let state = "waiting";
    const callbacks: string[] = [];
    let firstReport = true;
    const store = new PetLongTaskStore(join(h.root, "tasks.json"), () => 10000);
    const restored = new PetLongTaskCoordinator({
      store,
      projection: fakeProjection(emptySnapshot()),
      now: () => 10000,
      launcher: {
        start: async () => {
          throw Error("unexpected launch");
        },
      },
      worker: {
        hasLiveWorker: () => true,
        requestWorker: async (method, params) => {
          if (method === "agent/queuedInput" && params.includeBackground)
            return { ok: true, result: { background: state } };
          if (method === "agent/cancel")
            return {
              ok: true,
              result: { stopped: false, withdrawn: true, idle: state === "clear" },
            };
          throw Error("unexpected control");
        },
      },
      onTaskInterrupted: async (task) => {
        if (firstReport) {
          firstReport = false;
          throw Error("notice storage unavailable");
        }
        callbacks.push(task.id);
      },
    });
    try {
      await restored.start();
      expect(store.get(launch.taskId)?.status).toBe("waiting");
      state = "busy";
      await restored.reconcileNow();
      expect(store.get(launch.taskId)?.status).toBe("waiting");
      state = "clear";
      await restored.reconcileNow();
      expect(store.get(launch.taskId)?.waitInterruption).toBe("pending");
      restored.stop();
      await restored.start();
      expect(store.get(launch.taskId)?.waitInterruption).toBe("reported");
      await restored.reconcileNow();
      expect(store.get(launch.taskId)?.status).toBe("interrupted");
      expect(callbacks).toEqual([launch.taskId]);
      state = "busy";
      expect((await restored.control({ taskId: launch.taskId, action: "cancel" })).ok).toBe(false);
      state = "clear";
      expect((await restored.control({ taskId: launch.taskId, action: "cancel" })).ok).toBe(true);
    } finally {
      restored.stop();
    }
  });

  for (const action of ["cancel", "retry"] as const)
    test(
      "unconfirmed delivery requires explicit " +
        action +
        " and withdraws the previous identity first",
      async () => {
        const ids: unknown[] = [];
        const hooks = {
          uncertain: true,
          worker: {
            hasLiveWorker: () => false,
            requestWorker: async (method: string, params: Record<string, unknown>) => {
              if (method !== "agent/cancel" || params.withdrawInput !== true)
                throw Error("expected withdrawal");
              ids.push(params.expectedClientMessageId);
              return { ok: true as const, result: { withdrawn: true, idle: true, stopped: false } };
            },
          },
        };
        const h = await harness(emptySnapshot(), hooks);
        try {
          await expect(h.coordinator.startDelegation(request)).rejects.toThrow("awaiting");
          const task = h.store.getSnapshot().tasks[0]!;
          await h.coordinator.reconcileNow();
          expect(h.launches.length).toBe(1);
          hooks.uncertain = false;
          const result = await h.coordinator.control({ taskId: task.id, action });
          expect(result).toMatchObject({
            ok: true,
            task: { status: action === "retry" ? "running" : "cancelled" },
          });
          expect(ids).toEqual([task.clientMessageId]);
          expect(h.launches.length).toBe(action === "retry" ? 2 : 1);
          if (action === "retry")
            expect(h.store.get(task.id)?.clientMessageId).not.toBe(task.clientMessageId);
        } finally {
          h.coordinator.stop();
        }
      },
    );
});

test.each(["mimi-launch-v1:waiting", "deferred-request"])(
  "cancel after the wake run was observed (%s)",
  async (clientMessageId) => {
    const calls: any[] = [];
    const h = await harness(emptySnapshot(), {
      worker: {
        hasLiveWorker: () => true,
        requestWorker: async (method: string, params: any) => {
          calls.push([method, params]);
          return { ok: true, result: { stopped: true, withdrawn: true } };
        },
      },
    });
    const launch = await h.coordinator.startDelegation({
      clientMessageId,
      task: "Track an export",
      workspacePath: "/work/app",
    });
    await h.stream(launch.sessionId, {
      type: "turn_complete",
      reason: "completed",
      completionKind: "background_wait",
    });
    await observeSessionEvent(h.coordinator, launch.sessionId, {
      type: "session_started",
      sessionId: launch.sessionId,
      promptTokens: 0,
      runId: "wake-run",
      previousRunId: h.identity(launch.sessionId).runId,
      trigger: "background_wake",
    });
    const t = h.store.get(launch.taskId)!;

    const r = await h.coordinator.control({ taskId: launch.taskId, action: "cancel" });

    h.coordinator.stop();
    expect(t.runId).toBe("wake-run");
    expect(r.ok).toBe(true);
    expect(calls).toEqual([
      [
        "agent/cancel",
        {
          sessionId: launch.sessionId,
          expectedRunId: "wake-run",
          expectedClientMessageId: petDelegationClientMessageId(clientMessageId),
        },
      ],
    ]);
  },
);
