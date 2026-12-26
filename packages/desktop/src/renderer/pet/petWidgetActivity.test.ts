import { describe, expect, test } from "bun:test";
import type {
  PetLongTask,
  PetLongTaskSnapshot,
  PetProjectionSnapshot,
  PetSessionProjection,
} from "../../preload/types";
import {
  buildPetWidgetActivity,
  PET_WIDGET_RECEIPTS_KEY,
  initialPetWidgetReceiptState,
  markPetWidgetCompletionSeen,
  markPetWidgetActivityDismissed,
  markPetWidgetCompletionsSeen,
  parsePetWidgetReceiptState,
} from "./petWidgetActivity";

function session(id: string, patch: Partial<PetSessionProjection> = {}): PetSessionProjection {
  return {
    agentSessionId: id,
    title: id,
    runState: "idle",
    queueDepth: 0,
    lastActivityAt: 100,
    pendingDecisionCount: 0,
    freshness: { source: "disk", observedAt: 100, workerState: "active" },
    ...patch,
  };
}

function snapshot(sessions: PetSessionProjection[]): PetProjectionSnapshot {
  return {
    version: 3,
    generation: 2,
    workerState: "active",
    sessions,
    pending: [],
    observedAt: 200,
  };
}

function longTask(patch: Partial<PetLongTask> = {}): PetLongTask {
  return {
    schemaVersion: 1,
    id: "task-one",
    originClientMessageId: "message-one",
    objective: "Codex 只读调查 JPEG 报错",
    workspacePath: "/work/codeshell",
    sessionId: "work",
    verificationMode: "turn",
    status: "running",
    phase: "executing",
    attempt: 1,
    revision: 2,
    createdAt: 210,
    updatedAt: 300,
    summary: "等待后台结果",
    artifacts: [],
    events: [],
    ...patch,
  };
}

function longTaskSnapshot(tasks: PetLongTask[]): PetLongTaskSnapshot {
  return { revision: 4, observedAt: 400, tasks };
}

describe("Pet widget work activity", () => {
  test("makes a corrected result unread without changing its original completion time", () => {
    const task = longTask({ status: "completed", completedAt: 300 });
    const receipts = { baselineAt: 200, seenCompletionKeys: ["completed-task:task-one:300"] };
    expect(
      buildPetWidgetActivity(snapshot([]), receipts, longTaskSnapshot([task])).unreadCompletedCount,
    ).toBe(0);
    const corrected = {
      ...task,
      summary: "Corrected answer",
      updatedAt: 500,
      events: [
        {
          id: "update",
          sequence: 8,
          kind: "result-updated" as const,
          at: 500,
          attempt: 1,
        },
      ],
    };
    const result = buildPetWidgetActivity(snapshot([]), receipts, longTaskSnapshot([corrected]));
    expect(result.unreadCompletedCount).toBe(1);
    expect(result.items[0]).toMatchObject({ detail: "Corrected answer", lastActivityAt: 500 });
    const seen = markPetWidgetCompletionSeen(receipts, result.items[0].key);
    expect(
      buildPetWidgetActivity(snapshot([]), seen, longTaskSnapshot([corrected]))
        .unreadCompletedCount,
    ).toBe(0);
  });
  test("counts active sessions and only completions newer than the persisted baseline", () => {
    const value = snapshot([
      session("running", { runState: "running", lastActivityAt: 350 }),
      session("old", { runState: "terminal", terminal: { status: "completed", at: 150 } }),
      session("new", { runState: "terminal", terminal: { status: "completed", at: 300 } }),
    ]);

    const activity = buildPetWidgetActivity(value, { baselineAt: 200, seenCompletionKeys: [] });

    expect(activity.badgeCount).toBe(2);
    expect(activity.runningCount).toBe(1);
    expect(activity.unreadCompletedCount).toBe(1);
    expect(activity.items.map((item) => item.agentSessionId)).toEqual(["running", "new"]);
  });

  test("deduplicates a running session that is also waiting for a decision", () => {
    const value = snapshot([session("work", { runState: "running", lastActivityAt: 250 })]);
    value.pending.push({
      agentSessionId: "work",
      requestId: "ask-1",
      workerGeneration: 2,
      kind: "ask_user",
      title: "选择方案",
      createdAt: 300,
      status: "pending",
    });

    const activity = buildPetWidgetActivity(value, { baselineAt: 200, seenCompletionKeys: [] });

    expect(activity.badgeCount).toBe(1);
    expect(activity.items[0]).toMatchObject({ kind: "needs-action", requestId: "ask-1" });
  });

  test.each([true, false])(
    "a live approval keeps its badge and route ahead of task updates (catalog row %s)",
    (listed) => {
      const value = snapshot(listed ? [session("work", { runState: "running" })] : []);
      value.pending.push({
        agentSessionId: "work",
        requestId: "approve",
        routeGeneration: 7,
        workerGeneration: 2,
        kind: "tool_approval",
        title: "允许读取",
        toolName: "Read",
        createdAt: 250,
        status: "pending",
      });
      const receipts = initialPetWidgetReceiptState(value);
      for (const status of ["running", "waiting", "completed", "cancelled"] as const) {
        const tasks = longTaskSnapshot([longTask({ status, updatedAt: 305 })]);
        const activity = buildPetWidgetActivity(value, receipts, tasks);
        expect(activity.items).toMatchObject([
          { kind: "needs-action", requestId: "approve", routeGeneration: 7 },
        ]);
        expect(activity).toMatchObject({ badgeCount: 1, runningCount: 0, unreadCompletedCount: 0 });
        expect(markPetWidgetActivityDismissed(receipts, activity.items[0])).toBe(receipts);
      }
      value.pending = [];
      const next = buildPetWidgetActivity(value, receipts, longTaskSnapshot([longTask()]));
      expect(next.items).toMatchObject([{ kind: "working" }]);
    },
  );

  test("retains external locator metadata on global activity cards", () => {
    const value = snapshot([
      session("external", {
        runState: "running",
        external: { cli: "claude", cwd: "/tmp/project" },
      }),
    ]);

    const activity = buildPetWidgetActivity(value, { baselineAt: 200, seenCompletionKeys: [] });
    expect(activity.items[0]?.external).toEqual({
      cli: "claude",
      cwd: "/tmp/project",
    });
  });

  test("clears an unread completion only after that completion row is seen", () => {
    const value = snapshot([
      session("done", { runState: "terminal", terminal: { status: "completed", at: 300 } }),
    ]);
    const receipts = markPetWidgetCompletionSeen(
      { baselineAt: 200, seenCompletionKeys: [] },
      "completed:done:300",
    );

    expect(buildPetWidgetActivity(value, receipts).badgeCount).toBe(0);
    expect(parsePetWidgetReceiptState(JSON.stringify(receipts))).toEqual(receipts);
    expect(initialPetWidgetReceiptState(value).baselineAt).toBe(200);
  });

  describe("one unread per finished turn", () => {
    const initial = { baselineAt: 200, seenCompletionKeys: [] };
    const finished = (runId: string, at: number, patch: Partial<PetSessionProjection> = {}) =>
      snapshot([
        session("work", {
          runState: "terminal",
          runId,
          lastActivityAt: at,
          terminal: { status: "completed", at, runId },
          ...patch,
        }),
      ]);

    test("a turn read live stays read when its stored row carries another time", () => {
      const read = markPetWidgetCompletionsSeen(initial, finished("run-1", 300));
      // The worker is reclaimed and the same turn now comes from disk.
      expect(buildPetWidgetActivity(finished("run-1", 307), read).badgeCount).toBe(0);
      expect(buildPetWidgetActivity(finished("run-2", 400), read).unreadCompletedCount).toBe(1);
    });

    test("receipts written before the run-named key still hold after an update", () => {
      expect(PET_WIDGET_RECEIPTS_KEY).toBe("codeshell.pet.widget-work-receipts.v1");
      const saved = { baselineAt: 200, seenCompletionKeys: ["completed:work:300"] };
      expect(buildPetWidgetActivity(finished("run-1", 300), saved).badgeCount).toBe(0);
      // A result nobody looked at before the update is still unread.
      expect(buildPetWidgetActivity(finished("run-2", 400), saved).unreadCompletedCount).toBe(1);
    });

    test("a delegated turn read as a task is not unread again as a Session", () => {
      const tasks = longTaskSnapshot([
        longTask({ status: "completed", runId: "run-1", updatedAt: 300, completedAt: 300 }),
      ]);
      const read = markPetWidgetCompletionsSeen(initial, finished("run-1", 298), tasks);
      expect(read.seenCompletionKeys).toEqual(["completed-task:task-one:300"]);
      expect(buildPetWidgetActivity(finished("run-1", 305), read, tasks).badgeCount).toBe(0);
      // A turn the owner starts there afterwards is a new result.
      expect(buildPetWidgetActivity(finished("run-2", 400), read, tasks).unreadCompletedCount).toBe(
        1,
      );
    });

    test("an observed CLI Session is unread only for work Mimi delegated", () => {
      const observed = finished("run-1", 300, { external: { cli: "codex", cwd: "/work" } });
      expect(buildPetWidgetActivity(observed, initial).badgeCount).toBe(0);
      const tasks = longTaskSnapshot([
        longTask({ status: "completed", updatedAt: 310, completedAt: 310 }),
      ]);
      expect(buildPetWidgetActivity(observed, initial, tasks).unreadCompletedCount).toBe(1);
    });
  });

  test("never surfaces dormant sessions and clears only the clicked completion", () => {
    const value = snapshot([
      session("done-a", { runState: "terminal", terminal: { status: "completed", at: 300 } }),
      session("done-b", { runState: "terminal", terminal: { status: "completed", at: 400 } }),
      session("dormant", { runState: "dormant", lastActivityAt: 500 }),
    ]);
    const initial = { baselineAt: 200, seenCompletionKeys: [] };
    const activity = buildPetWidgetActivity(value, initial);
    expect(activity.items.map((item) => item.agentSessionId)).toEqual(["done-b", "done-a"]);
    const seen = markPetWidgetCompletionSeen(initial, activity.items[0].key);
    const remaining = buildPetWidgetActivity(value, seen);
    expect(remaining.items.map((item) => item.agentSessionId)).toEqual(["done-a"]);
    expect(remaining).toMatchObject({ unreadCompletedCount: 1, badgeCount: 1 });
  });

  test("marks only desktop-viewed completions and leaves live work counted", () => {
    const value = snapshot([
      session("running", { runState: "running", lastActivityAt: 500 }),
      session("done-a", { runState: "terminal", terminal: { status: "completed", at: 300 } }),
      session("done-b", { runState: "terminal", terminal: { status: "completed", at: 400 } }),
    ]);
    const initial = { baselineAt: 200, seenCompletionKeys: [] };
    const viewed = markPetWidgetCompletionsSeen(initial, value, null, new Set(["done-a"]));
    const remaining = buildPetWidgetActivity(value, viewed);

    expect(viewed.seenCompletionKeys).toEqual(["completed:done-a:300"]);
    expect(remaining.items.map((item) => item.agentSessionId)).toEqual(["running", "done-b"]);
    expect(remaining).toMatchObject({ runningCount: 1, unreadCompletedCount: 1, badgeCount: 2 });
  });

  test("lets a durable completion replace a stale running Session projection", () => {
    const value = snapshot([
      session("work", {
        title: "Codex 只读调查 JPEG 报错",
        runState: "running",
        lastActivityAt: 250,
        summary: "等待后台结果",
      }),
    ]);
    const tasks = longTaskSnapshot([
      longTask({
        status: "completed",
        phase: "finalizing",
        revision: 5,
        updatedAt: 350,
        completedAt: 340,
        summary: "调查已完成",
      }),
    ]);

    const activity = buildPetWidgetActivity(
      value,
      { baselineAt: 200, seenCompletionKeys: [] },
      tasks,
    );

    expect(activity).toMatchObject({ runningCount: 0, unreadCompletedCount: 1, badgeCount: 1 });
    expect(activity.items).toEqual([
      expect.objectContaining({
        key: "completed-task:task-one:340",
        agentSessionId: "work",
        kind: "completed",
        detail: "调查已完成",
      }),
    ]);
  });

  test("does not let an older durable result overwrite a newer Session run", () => {
    const value = snapshot([
      session("work", { runState: "running", lastActivityAt: 500, summary: "等待后台结果" }),
    ]);
    const tasks = longTaskSnapshot([
      longTask({ status: "completed", updatedAt: 350, completedAt: 340 }),
    ]);

    const activity = buildPetWidgetActivity(
      value,
      { baselineAt: 200, seenCompletionKeys: [] },
      tasks,
    );

    expect(activity).toMatchObject({ runningCount: 1, unreadCompletedCount: 0 });
    expect(activity.items[0]).toMatchObject({ kind: "working", detail: "等待后台结果" });
  });

  test("treats a newer background-wait projection as stale after durable closure", () => {
    const value = snapshot([
      session("work", {
        runState: "running",
        lastActivityAt: 352,
        completionKind: "background_wait",
        summary: "Waiting for the download",
      }),
    ]);
    const tasks = longTaskSnapshot([
      longTask({
        status: "completed",
        phase: "finalizing",
        updatedAt: 350,
        completedAt: 340,
        summary: "调查已完成",
      }),
    ]);

    const activity = buildPetWidgetActivity(
      value,
      { baselineAt: 200, seenCompletionKeys: [] },
      tasks,
    );

    expect(activity).toMatchObject({ runningCount: 0, unreadCompletedCount: 1 });
    expect(activity.items[0]).toMatchObject({ kind: "completed", detail: "调查已完成" });
  });

  describe("orphaned interrupted/failed long-task reminders", () => {
    // Real incident shape: the Session was archived (so it is absent from the
    // projection and the default catalog), while its durable long task was
    // left `interrupted`. The card cannot navigate anywhere and must still be
    // dismissible from the widget.
    const orphanSnapshot = (): PetProjectionSnapshot => snapshot([]);
    const orphanTasks = (patch: Partial<PetLongTask> = {}) =>
      longTaskSnapshot([
        longTask({
          id: "task-orphan",
          sessionId: "pet-work-archived",
          status: "interrupted",
          revision: 5,
          updatedAt: 320,
          summary: "后台任务中断",
          ...patch,
        }),
      ]);
    const initial = { baselineAt: 200, seenCompletionKeys: [] };

    test("an orphaned interrupted task is counted and offered as dismissible", () => {
      const activity = buildPetWidgetActivity(orphanSnapshot(), initial, orphanTasks());
      expect(activity.badgeCount).toBe(1);
      expect(activity.items[0]).toMatchObject({
        agentSessionId: "pet-work-archived",
        kind: "needs-action",
        dismissible: true,
      });
    });

    test("dismissing clears the badge and survives persistence plus repeated snapshots", () => {
      const activity = buildPetWidgetActivity(orphanSnapshot(), initial, orphanTasks());
      const dismissed = markPetWidgetActivityDismissed(initial, activity.items[0]);
      expect(dismissed).not.toBe(initial);
      const reloaded = parsePetWidgetReceiptState(JSON.stringify(dismissed))!;

      for (const receipts of [dismissed, reloaded]) {
        const again = buildPetWidgetActivity(orphanSnapshot(), receipts, orphanTasks());
        expect(again).toMatchObject({ badgeCount: 0, activeCount: 0, items: [] });
      }
      // A fresh long-task snapshot revision (journal re-read) with the same task
      // revision must not resurrect the reminder.
      const resnapshot = { ...orphanTasks(), revision: 9, observedAt: 900 };
      expect(buildPetWidgetActivity(orphanSnapshot(), reloaded, resnapshot).badgeCount).toBe(0);
    });

    test("a new task event re-alerts instead of muting the session forever", () => {
      const activity = buildPetWidgetActivity(orphanSnapshot(), initial, orphanTasks());
      const dismissed = markPetWidgetActivityDismissed(initial, activity.items[0]);

      const failedLater = orphanTasks({ status: "failed", revision: 6, updatedAt: 400 });
      const realerted = buildPetWidgetActivity(orphanSnapshot(), dismissed, failedLater);
      expect(realerted.badgeCount).toBe(1);
      expect(realerted.items[0]).toMatchObject({ kind: "needs-action", dismissible: true });

      const otherTask = longTaskSnapshot([
        ...orphanTasks().tasks,
        longTask({
          id: "task-next",
          sessionId: "pet-work-archived",
          status: "interrupted",
          revision: 1,
          updatedAt: 500,
        }),
      ]);
      expect(buildPetWidgetActivity(orphanSnapshot(), dismissed, otherTask).badgeCount).toBe(1);
    });

    test("also dismisses a failed task on a projected (navigable) session", () => {
      const value = snapshot([session("work", { lastActivityAt: 250 })]);
      const tasks = longTaskSnapshot([longTask({ status: "failed", updatedAt: 300 })]);
      const activity = buildPetWidgetActivity(value, initial, tasks);
      expect(activity.items[0]).toMatchObject({ kind: "needs-action", dismissible: true });
      const dismissed = markPetWidgetActivityDismissed(initial, activity.items[0]);
      expect(buildPetWidgetActivity(value, dismissed, tasks).badgeCount).toBe(0);
    });

    test("never treats a real pending approval or AskUser as handled", () => {
      const value = orphanSnapshot();
      value.pending.push({
        agentSessionId: "pet-work-archived",
        requestId: "approve-1",
        workerGeneration: 2,
        kind: "tool_approval",
        title: "允许运行命令",
        toolName: "Bash",
        createdAt: 310,
        status: "pending",
      });

      const activity = buildPetWidgetActivity(value, initial, orphanTasks());
      expect(activity.badgeCount).toBe(1);
      expect(activity.items[0]?.dismissible).toBeFalsy();
      expect(markPetWidgetActivityDismissed(initial, activity.items[0])).toBe(initial);

      // Even a stale dismissal recorded before the decision arrived must not
      // hide the live decision.
      const stale = buildPetWidgetActivity(orphanSnapshot(), initial, orphanTasks());
      const dismissed = markPetWidgetActivityDismissed(initial, stale.items[0]);
      const withPending = buildPetWidgetActivity(value, dismissed, orphanTasks());
      expect(withPending.badgeCount).toBe(1);
      expect(withPending.items[0]?.kind).toBe("needs-action");

      const pendingOnly = buildPetWidgetActivity(value, initial, null);
      expect(pendingOnly.items[0]).toMatchObject({ requestId: "approve-1" });
      expect(pendingOnly.items[0]?.dismissible).toBeFalsy();
      expect(markPetWidgetActivityDismissed(initial, pendingOnly.items[0])).toBe(initial);
    });

    test("keeps live work from a cold worker visible and non-dismissible", () => {
      for (const status of ["running", "queued", "waiting", "paused"] as const) {
        const activity = buildPetWidgetActivity(orphanSnapshot(), initial, orphanTasks({ status }));
        expect(activity.badgeCount).toBe(1);
        expect(activity.items[0]?.dismissible).toBeFalsy();
        expect(markPetWidgetActivityDismissed(initial, activity.items[0])).toBe(initial);
      }
    });

    test("dismissing a completion still behaves as marking it read", () => {
      const value = snapshot([
        session("done", { runState: "terminal", terminal: { status: "completed", at: 300 } }),
      ]);
      const activity = buildPetWidgetActivity(value, initial);
      expect(activity.items[0]).toMatchObject({ kind: "completed" });
      const read = markPetWidgetActivityDismissed(initial, activity.items[0]);
      expect(read).toEqual(markPetWidgetCompletionSeen(initial, "completed:done:300"));
      expect(buildPetWidgetActivity(value, read).badgeCount).toBe(0);
    });
  });
});
