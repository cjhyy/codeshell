import { expect, test } from "bun:test";
import { PetDispatchService } from "../pet/pet-dispatch-service.js";
import { taskInboxPetView, type TaskInboxPetViewOptions } from "./task-inbox-pet-view.js";
import type { TaskInboxRecordV1, TaskInboxSnapshot } from "./task-inbox-types.js";

const record: TaskInboxRecordV1 = {
  schemaVersion: 1,
  taskKey: "session:work-a",
  source: "session",
  sourceId: "work-a",
  title: "Build task",
  status: "waiting",
  sessionId: "work-a",
  runId: "actual-run",
  summary: "Needs input",
  artifacts: [{ kind: "internal", label: "secret", uri: "file:///private/task.log" }],
  capabilities: ["open", "cancel"],
  createdAt: 1,
  updatedAt: 2,
  sourceRevision: "r1",
};
const snapshot: TaskInboxSnapshot = { version: 3, records: [record], errors: [] };

test("Mimi discloses the same task keys while omitting private controller fields", () => {
  const view = taskInboxPetView(snapshot);
  expect(view.tasks.map((task) => task.taskKey)).toEqual(
    snapshot.records.map((task) => task.taskKey),
  );
  expect(view.tasks[0]).toMatchObject({
    title: record.title,
    status: record.status,
    sessionId: record.sessionId,
  });
  expect(view.tasks[0]).not.toHaveProperty("artifacts");
  expect(view.tasks[0]).not.toHaveProperty("capabilities");
  expect(view.tasks[0]).not.toHaveProperty("sourceRevision");
  expect(view.tasks[0]).not.toHaveProperty("runId");
  const bounded = taskInboxPetView({
    ...snapshot,
    records: Array.from({ length: 120 }, (_, i) => ({ ...record, taskKey: `session:s${i}` })),
  });
  expect(bounded.tasks).toHaveLength(100);
  expect(bounded).toMatchObject({ total: 120, truncated: true });
});

/** Mimi's structured world state carries durable lists in profileParams.ledgerContext. */
function ledgerOf(call: Record<string, unknown> | undefined): Record<string, any> | undefined {
  const params = call?.profileParams as Record<string, unknown> | undefined;
  const ledger = params?.ledgerContext;
  return ledger && typeof ledger === "object" ? (ledger as Record<string, any>) : undefined;
}

function service(
  provider?: (options?: TaskInboxPetViewOptions) => ReturnType<typeof taskInboxPetView>,
) {
  const calls: Record<string, unknown>[] = [];
  const instance = new PetDispatchService({
    metadata: { ensure: async () => ({ petSessionId: "pet-task-inbox" }) },
    aggregator: {
      getSnapshot: () => ({
        version: 1,
        generation: 1,
        observedAt: 2,
        workerState: "active",
        sessions: [],
        pending: [],
        workMemorySegments: [],
      }),
      resolveNavigation: async () => ({ status: "not-found" }),
    },
    taskInbox: provider,
    longTasks: { context: () => ({ active: [{ taskId: "ledger-fallback" }] }) },
    worker: {
      requestWorker: async (_method, params) => {
        calls.push(params);
        return { ok: true, result: { text: "ok" } };
      },
    },
    hostCwd: "/safe",
  });
  return { instance, calls };
}

test("Mimi status, pending query and manager prompt share the task-center view", async () => {
  const view = taskInboxPetView(snapshot);
  const { instance, calls } = service(() => view);
  expect(await instance.dispatch({ type: "get_global_status" })).toMatchObject({ taskInbox: view });
  expect(await instance.dispatch({ type: "list_pending" })).toMatchObject({ taskInbox: view });
  await instance.dispatch({
    type: "chat",
    message: "有哪些任务？",
    clientMessageId: "task-inbox-query",
  });
  const request = calls.find((call) => ledgerOf(call) !== undefined)!;
  expect(request).toBeDefined();
  // Task inbox and long tasks are durable lists: they travel in ledgerContext.
  const world = ledgerOf(request)!;
  expect(world.taskInbox).toEqual(view);
  expect(world.longTasks.active[0].taskId).toBe("ledger-fallback");
});

test("projection failure falls back to the existing ledger without blocking Mimi", async () => {
  const { instance, calls } = service(() => {
    throw new Error("projection unavailable");
  });
  const status = await instance.dispatch({ type: "get_global_status" });
  expect(status.ok).toBe(true);
  expect(status).not.toHaveProperty("taskInbox");
  await instance.dispatch({
    type: "chat",
    message: "status",
    clientMessageId: "task-inbox-fallback",
  });
  const lists = ledgerOf(calls.find((call) => ledgerOf(call) !== undefined))!;
  expect(lists.longTasks.active[0].taskId).toBe("ledger-fallback");
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_900_000_000_000;
const at = (id: string, status: TaskInboxRecordV1["status"], updatedAt: number) => ({
  ...record,
  taskKey: `session:${id}`,
  sourceId: id,
  sessionId: id,
  status,
  updatedAt,
});

test("Mimi does not see interrupted work older than seven days", () => {
  const view = taskInboxPetView(
    {
      version: 1,
      errors: [],
      records: [
        at("old", "interrupted", NOW - 180 * DAY),
        at("fresh", "interrupted", NOW - DAY),
        at("hidden", "waiting", NOW),
      ].map((r) => (r.sourceId === "hidden" ? { ...r, hidden: true } : r)),
    },
    100,
    { now: NOW },
  );
  expect(view.tasks.map((task) => task.taskKey)).toEqual(["session:fresh"]);
  expect(view.total).toBe(1);
});

test("a status filter applies before the 100-task cut", () => {
  const records = [
    ...Array.from({ length: 150 }, (_, i) => at(`run${i}`, i % 2 ? "running" : "failed", NOW - i)),
    at("delegated", "interrupted", NOW - 1000),
  ];
  const all = taskInboxPetView({ version: 1, errors: [], records }, 100, { now: NOW });
  expect(all.tasks.map((task) => task.taskKey)).not.toContain("session:delegated");
  const pending = taskInboxPetView({ version: 1, errors: [], records }, 100, {
    now: NOW,
    statuses: ["waiting", "paused", "interrupted"],
  });
  expect(pending.tasks.map((task) => task.taskKey)).toEqual(["session:delegated"]);
  expect(pending.total).toBe(1);
});

test("list_pending still returns a freshly interrupted delegation behind 150 other tasks", async () => {
  const records = [
    ...Array.from({ length: 150 }, (_, i) => at(`run${i}`, i % 2 ? "running" : "failed", NOW - i)),
    { ...at("delegated", "interrupted", NOW - 1000), source: "mimi-delegation" as const },
  ];
  const { instance } = service((options) =>
    taskInboxPetView({ version: 1, errors: [], records }, 100, { now: NOW, ...options }),
  );
  const result = (await instance.dispatch({ type: "list_pending" })) as {
    taskInbox: { tasks: { taskKey: string; status: string }[] };
  };
  expect(result.taskInbox.tasks.map((task) => task.taskKey)).toEqual(["session:delegated"]);
});
