import { expect, test } from "bun:test";
import type { ListSessions } from "../../shared/disk-session-query.js";
import {
  taskInboxKey,
  type TaskInboxRecordV1,
  type TaskInboxSnapshot,
} from "../task-inbox/task-inbox-types.js";
import {
  MOBILE_BACKGROUND_TASK_LIMIT_MAX,
  createMobileBackgroundTasks,
  parseMobileBackgroundTaskLimit,
  respondMobileBackgroundTasks,
  type MobileBackgroundTaskPage,
} from "./background-tasks.js";

// Synthetic data only. Each private string below must never reach the phone.
const SECRET = {
  title: "rm -rf /private/secret-command --token=abc",
  summary: "summary with /Users/someone/secret.txt",
  error: "Error: ENOENT /Users/someone/secret.txt",
  workspacePath: "/Users/someone/private-project",
  artifact: "file:///Users/someone/out.png",
};

function rec(
  p: Partial<TaskInboxRecordV1> & Pick<TaskInboxRecordV1, "source" | "sourceId" | "status">,
): TaskInboxRecordV1 {
  return {
    schemaVersion: 1,
    taskKey: taskInboxKey(p.source, p.sourceId, p.attempt),
    title: SECRET.title,
    summary: SECRET.summary,
    error: SECRET.error,
    workspacePath: SECRET.workspacePath,
    artifacts: [{ kind: "file", label: "out", uri: SECRET.artifact }],
    capabilities: ["open"],
    createdAt: 1_000,
    updatedAt: 2_000,
    sourceRevision: "rev-1",
    ...p,
  };
}
const shell = (id: string, owner: string, status: TaskInboxRecordV1["status"], extra = {}) =>
  rec({
    source: "background-shell",
    sourceId: `worker:${owner}:${id}`,
    sessionId: owner,
    parentSessionId: owner,
    runId: `run-${id}`,
    status,
    ...extra,
  });

type Row = { title: string; cwd: string };
function catalog(rows: Record<string, Row>) {
  const calls: Array<Record<string, unknown>> = [];
  const state = { rows, fail: new Set<string>(), gate: undefined as Promise<void> | undefined };
  const list = (async (opts: Record<string, unknown>) => {
    calls.push(opts);
    await state.gate;
    const id = opts.sessionId as string;
    if (state.fail.has(id)) throw new Error("catalog unavailable");
    const row = state.rows[id];
    return {
      sessions: row
        ? [
            {
              id,
              engineSessionId: id,
              title: row.title,
              cwd: row.cwd,
              updatedAt: 1,
              origin: "desktop",
            },
          ]
        : [],
      nextCursor: null,
    };
  }) as unknown as ListSessions;
  return { list, calls, state };
}

function inbox() {
  let current: TaskInboxSnapshot = { version: 0, records: [], errors: [] };
  const listeners = new Set<(s: TaskInboxSnapshot) => void>();
  return {
    snapshot: () => structuredClone(current),
    subscribe(listener: (s: TaskInboxSnapshot) => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    publish(
      records: TaskInboxRecordV1[],
      version: number,
      errors: TaskInboxSnapshot["errors"] = [],
    ) {
      current = { version, records, errors };
      for (const listener of [...listeners]) listener(structuredClone(current));
    },
    /** A Host reconnect or duplicate broadcast replays an older/equal snapshot. */
    replay(snapshot: TaskInboxSnapshot) {
      for (const listener of [...listeners]) listener(structuredClone(snapshot));
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

function setup(rows: Record<string, Row> = { "sess-a": { title: "Project A chat", cwd: "/a" } }) {
  const cat = catalog(rows);
  const notified: string[] = [];
  const tasks = createMobileBackgroundTasks({
    list: cat.list,
    notify: (eventId) => notified.push(eventId),
    key: new Uint8Array(32).fill(7),
  });
  const source = inbox();
  return { cat, notified, tasks, source };
}

async function page(
  tasks: ReturnType<typeof createMobileBackgroundTasks>,
  device = "device-1",
  limit = 30,
): Promise<MobileBackgroundTaskPage> {
  const result = await tasks.read(device, limit);
  if (result === "unavailable") throw new Error("expected a page");
  return result;
}

// ── GET /api/v1/mobile-workbench/tasks ────────────────────────────────

test("the task list is unavailable until a task inbox is attached and has published", async () => {
  const { tasks, source } = setup();
  expect(await tasks.read("device-1", 30)).toBe("unavailable");
  tasks.attach(source);
  expect(await tasks.read("device-1", 30)).toBe("unavailable");
  source.publish([], 1);
  expect(await page(tasks)).toMatchObject({ schemaVersion: 1, tasks: [], truncated: false });
});

test("a cached snapshot published before attach counts as ready", async () => {
  const { tasks, source } = setup();
  source.publish([shell("1", "sess-a", "running")], 4);
  tasks.attach(source);
  expect((await page(tasks)).tasks).toHaveLength(1);
});

test("only background work is listed; conversations and schedule definitions are not", async () => {
  const { tasks, source } = setup();
  tasks.attach(source);
  source.publish(
    [
      rec({ source: "session", sourceId: "sess-a", sessionId: "sess-a", status: "running" }),
      rec({ source: "automation", sourceId: "job-1", automationId: "job-1", status: "running" }),
      rec({ source: "legacy-run", sourceId: "run-x", sessionId: "sess-a", status: "running" }),
      shell("1", "sess-a", "running"),
      rec({
        source: "background-job",
        sourceId: "worker:sess-a:2:job",
        sessionId: "sess-a",
        parentSessionId: "sess-a",
        status: "queued",
      }),
      rec({
        source: "subagent",
        sourceId: "child-1",
        sessionId: "child-1",
        parentSessionId: "sess-a",
        status: "done",
        terminalAt: 3_000,
      }),
      rec({
        source: "mimi-delegation",
        sourceId: "pet-task-1",
        attempt: 2,
        sessionId: "sess-a",
        status: "interrupted",
        capabilities: ["open", "resume", "retry", "verify"],
      }),
      rec({
        source: "session",
        sourceId: "sess-a",
        sessionId: "sess-a",
        automationId: "job-1",
        status: "failed",
      }),
    ],
    1,
  );
  const result = await page(tasks);
  expect(result.tasks.map((t) => [t.kind, t.status]).sort()).toEqual(
    [
      ["automation", "failed"],
      ["delegation", "interrupted"],
      ["job", "queued"],
      ["shell", "running"],
      ["subagent", "done"],
    ].sort(),
  );
  const delegation = result.tasks.find((t) => t.kind === "delegation")!;
  expect(delegation.attempt).toBe(2);
  expect(result.tasks.find((t) => t.kind === "subagent")!.terminalAt).toBe(3_000);
});

test("the page carries no task text, path, artifact or raw identifier", async () => {
  const { tasks, source } = setup();
  tasks.attach(source);
  const record = shell("1", "sess-a", "failed", { stale: true });
  source.publish([record], 1);
  const result = await page(tasks);
  const wire = JSON.stringify(result);
  for (const secret of [
    ...Object.values(SECRET),
    record.taskKey,
    record.sourceId,
    record.runId!,
    record.sourceRevision,
  ])
    expect(wire).not.toContain(secret);
  expect(Object.keys(result.tasks[0]!).sort()).toEqual(
    [
      "createdAt",
      "group",
      "id",
      "kind",
      "ordinal",
      "sessionId",
      "sessionTitle",
      "stale",
      "status",
      "updatedAt",
    ].sort(),
  );
  expect(result.tasks[0]).toMatchObject({
    sessionId: "sess-a",
    sessionTitle: "Project A chat",
    status: "failed",
    group: "failed",
    stale: true,
  });
});

test("ids are opaque, stable per device and not shared between devices", async () => {
  const { tasks, source } = setup();
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running"), shell("2", "sess-a", "running")], 1);
  const first = await page(tasks, "device-1");
  const again = await page(tasks, "device-1");
  const other = await page(tasks, "device-2");
  expect(first.tasks.map((t) => t.id)).toEqual(again.tasks.map((t) => t.id));
  expect(new Set(first.tasks.map((t) => t.id)).size).toBe(2);
  for (const task of first.tasks) {
    expect(task.id).toMatch(/^t_[A-Za-z0-9_-]{22}$/);
    expect(other.tasks.map((t) => t.id)).not.toContain(task.id);
  }
});

test("tasks of unverified, archived, nested or hidden owners never leak", async () => {
  const { tasks, source, cat } = setup({
    "sess-a": { title: "Visible", cwd: "/a" },
    "sess-flaky": { title: "Flaky", cwd: "/f" },
  });
  cat.state.fail.add("sess-flaky");
  tasks.attach(source);
  source.publish(
    [
      shell("1", "sess-a", "running"),
      // Archived, deleted, subagent-owned and unknown owners are all absent from the catalog.
      shell("2", "sess-archived", "running"),
      rec({
        source: "subagent",
        sourceId: "grandchild",
        sessionId: "grandchild",
        parentSessionId: "child-session",
        status: "running",
      }),
      // No owner at all: never guess from title or cwd.
      rec({ source: "background-job", sourceId: "orphan", status: "running" }),
      shell("3", "sess-flaky", "running"),
      shell("4", "sess-a", "done", { hidden: true }),
    ],
    1,
  );
  const result = await page(tasks);
  expect(result.tasks.map((t) => t.sessionId)).toEqual(["sess-a"]);
  expect(result.partial).toBe(true);
  expect(JSON.stringify(result)).not.toContain("sess-archived");
  // Every owner check is a single-session catalog read, never a page or full scan.
  for (const call of cat.calls) expect(call).toMatchObject({ limit: 1 });
  expect(cat.calls.every((call) => typeof call.sessionId === "string")).toBe(true);
  expect(cat.calls.some((call) => call.includeArchived || call.includeSubagents)).toBe(false);
});

test("source errors mark the page partial without exposing their text", async () => {
  const { tasks, source } = setup();
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1, [
    { source: "background-job", message: "EACCES /Users/someone/secret" },
  ]);
  const result = await page(tasks);
  expect(result.partial).toBe(true);
  expect(JSON.stringify(result)).not.toContain("EACCES");
});

test("several tasks in one session and across projects stay distinguishable and ordered", async () => {
  const { tasks, source } = setup({
    "sess-a": { title: "Project A", cwd: "/a" },
    "sess-b": { title: "Project B", cwd: "/b" },
  });
  tasks.attach(source);
  source.publish(
    [
      shell("1", "sess-a", "done", { createdAt: 100, updatedAt: 900, terminalAt: 900 }),
      shell("2", "sess-a", "running", { createdAt: 200, updatedAt: 300 }),
      shell("3", "sess-a", "running", { createdAt: 300, updatedAt: 400 }),
      shell("4", "sess-b", "waiting", { createdAt: 50, updatedAt: 60 }),
      shell("5", "sess-b", "paused", { createdAt: 60, updatedAt: 70 }),
      shell("6", "sess-b", "cancelled", { createdAt: 70, updatedAt: 80, terminalAt: 80 }),
    ],
    1,
  );
  const result = await page(tasks);
  // Needs-attention first, then running, then the rest by latest activity.
  expect(result.tasks.map((t) => [t.sessionId, t.status, t.ordinal])).toEqual([
    ["sess-b", "paused", 2],
    ["sess-b", "waiting", 1],
    ["sess-a", "running", 3],
    ["sess-a", "running", 2],
    ["sess-a", "done", 1],
    ["sess-b", "cancelled", 3],
  ]);
  expect(result.tasks.map((t) => t.sessionTitle)).toEqual([
    "Project B",
    "Project B",
    "Project A",
    "Project A",
    "Project A",
    "Project B",
  ]);
  // One catalog read per owner, not per task.
  expect(new Set(result.tasks.map((t) => t.sessionId)).size).toBe(2);
});

test("the page is capped, says so, and bounds owner lookups", async () => {
  const rows: Record<string, Row> = {};
  const records: TaskInboxRecordV1[] = [];
  for (let i = 0; i < 300; i++) {
    rows[`sess-${i}`] = { title: `S${i}`, cwd: `/p${i}` };
    records.push(shell(String(i), `sess-${i}`, "running", { updatedAt: 10_000 - i }));
  }
  const { tasks, source, cat } = setup(rows);
  tasks.attach(source);
  source.publish(records, 1);
  const small = await page(tasks, "device-1", 5);
  expect(small.tasks).toHaveLength(5);
  expect(small.truncated).toBe(true);
  expect(small.tasks[0]!.sessionId).toBe("sess-0");
  cat.calls.length = 0;
  const big = await page(tasks, "device-1", MOBILE_BACKGROUND_TASK_LIMIT_MAX);
  expect(big.tasks.length).toBeLessThanOrEqual(MOBILE_BACKGROUND_TASK_LIMIT_MAX);
  expect(big.truncated).toBe(true);
  expect(cat.calls.length).toBeLessThanOrEqual(MOBILE_BACKGROUND_TASK_LIMIT_MAX);
});

test("long session titles are cut and marked", async () => {
  const { tasks, source } = setup({ "sess-a": { title: "长".repeat(200), cwd: "/a" } });
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  const [task] = (await page(tasks)).tasks;
  expect([...task!.sessionTitle!].length).toBeLessThanOrEqual(80);
  expect(task!.sessionTitleTruncated).toBe(true);
});

test("the limit query accepts 1–100 and rejects anything else", () => {
  const q = (value?: string) =>
    parseMobileBackgroundTaskLimit(
      new URLSearchParams(value === undefined ? "" : { limit: value }),
    );
  expect(q()).toBe(30);
  expect(q("1")).toBe(1);
  expect(q("100")).toBe(100);
  for (const bad of ["0", "101", "-1", "1.5", "abc", "", "1e2", " 5"])
    expect(q(bad)).toBeUndefined();
});

test("the route answers 400, 401, 503 and 200 without leaking readiness to a revoked device", async () => {
  const { tasks, source } = setup();
  const ok = { deviceId: "device-1", isAuthorized: async () => true };
  const revoked = { deviceId: "device-1", isAuthorized: async () => false };
  const params = (q = "") => new URLSearchParams(q);
  expect((await respondMobileBackgroundTasks(params("limit=0"), ok, tasks.read)).status).toBe(400);
  expect((await respondMobileBackgroundTasks(params(), revoked, tasks.read)).status).toBe(401);
  // Older Desktop wiring without the reader, and a Task inbox not yet attached or published.
  expect(await respondMobileBackgroundTasks(params(), ok, undefined)).toEqual({
    status: 503,
    body: { error: "后台任务暂不可用，请稍后重试", code: "tasks_unavailable" },
  });
  expect((await respondMobileBackgroundTasks(params(), ok, tasks.read)).status).toBe(503);
  const failing = async () => {
    throw new Error("/Users/someone/secret");
  };
  const failed = await respondMobileBackgroundTasks(params(), ok, failing);
  expect(failed.status).toBe(503);
  expect(JSON.stringify(failed)).not.toContain("secret");
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  const reply = await respondMobileBackgroundTasks(params("limit=1"), ok, tasks.read);
  expect(reply.status).toBe(200);
  expect((reply.body as MobileBackgroundTaskPage).tasks).toHaveLength(1);
  expect((await respondMobileBackgroundTasks(params(), revoked, tasks.read)).status).toBe(401);
});

// ── Reminders through the existing generic "reminder" push ───────────────────

test("history present at start-up never reminds; a later observed finish reminds once", async () => {
  const { tasks, source, notified } = setup();
  source.publish(
    [shell("old", "sess-a", "done", { terminalAt: 5 }), shell("1", "sess-a", "running")],
    3,
  );
  tasks.attach(source);
  await tasks.whenIdle();
  expect(notified).toEqual([]);
  source.publish(
    [
      shell("old", "sess-a", "done", { terminalAt: 5 }),
      shell("1", "sess-a", "done", { terminalAt: 9 }),
    ],
    4,
  );
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
  // A duplicate broadcast, an out-of-order older snapshot and a Host reconnect replay do nothing.
  source.publish(
    [
      shell("old", "sess-a", "done", { terminalAt: 5 }),
      shell("1", "sess-a", "done", { terminalAt: 9 }),
    ],
    4,
  );
  source.replay({ version: 3, records: [shell("1", "sess-a", "running")], errors: [] });
  source.publish(
    [
      shell("old", "sess-a", "done", { terminalAt: 5 }),
      shell("1", "sess-a", "done", { terminalAt: 9 }),
    ],
    5,
  );
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
});

test("a stale running row between two copies of the same finish does not remind twice", async () => {
  const { tasks, source, notified } = setup();
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  source.publish([shell("1", "sess-a", "failed", { terminalAt: 9 })], 2);
  source.publish([shell("1", "sess-a", "running")], 3);
  source.publish([shell("1", "sess-a", "failed", { terminalAt: 9 })], 4);
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
});

test("a retry after failure is a new execution and reminds again", async () => {
  const { tasks, source, notified } = setup();
  const delegation = (attempt: number, status: TaskInboxRecordV1["status"], extra = {}) =>
    rec({
      source: "mimi-delegation",
      sourceId: "pet-1",
      attempt,
      sessionId: "sess-a",
      status,
      ...extra,
    });
  tasks.attach(source);
  source.publish([delegation(1, "running")], 1);
  source.publish([delegation(1, "failed", { terminalAt: 10 })], 2);
  source.publish([delegation(1, "failed", { terminalAt: 10 }), delegation(2, "queued")], 3);
  source.publish([delegation(1, "failed", { terminalAt: 10 }), delegation(2, "running")], 4);
  source.publish(
    [delegation(1, "failed", { terminalAt: 10 }), delegation(2, "done", { terminalAt: 20 })],
    5,
  );
  await tasks.whenIdle();
  expect(notified).toHaveLength(2);
  expect(notified[0]).not.toBe(notified[1]);
  // The same subagent session run again finishes at a new time: a new execution.
  const child = (status: TaskInboxRecordV1["status"], extra = {}) =>
    rec({
      source: "subagent",
      sourceId: "child",
      sessionId: "child",
      parentSessionId: "sess-a",
      status,
      ...extra,
    });
  source.publish([child("running")], 6);
  source.publish([child("done", { terminalAt: 30 })], 7);
  source.publish([child("running", { updatedAt: 40 })], 8);
  source.publish([child("interrupted", { terminalAt: 50 })], 9);
  await tasks.whenIdle();
  expect(notified).toHaveLength(4);
});

test("only an observed active → done/failed/interrupted change reminds", async () => {
  const { tasks, source, notified } = setup();
  tasks.attach(source);
  source.publish(
    [
      shell("first-seen-done", "sess-a", "running"),
      shell("waits", "sess-a", "running"),
      shell("cancel", "sess-a", "running"),
      shell("pause", "sess-a", "running"),
    ],
    1,
  );
  source.publish(
    [
      shell("first-seen-done", "sess-a", "running"),
      // Never observed active in this process.
      shell("appeared-done", "sess-a", "done", { terminalAt: 1 }),
      // Approvals already have their own push; user cancellation needs none.
      shell("waits", "sess-a", "waiting"),
      shell("cancel", "sess-a", "cancelled", { terminalAt: 2 }),
      shell("pause", "sess-a", "paused"),
    ],
    2,
  );
  await tasks.whenIdle();
  expect(notified).toEqual([]);
  // waiting → done was a human decision path; only running/queued count as active.
  source.publish([shell("waits", "sess-a", "done", { terminalAt: 3 })], 3);
  await tasks.whenIdle();
  expect(notified).toEqual([]);
});

test("automation runs, conversations and invisible owners never send a task reminder", async () => {
  const { tasks, source, notified, cat } = setup({
    "sess-a": { title: "A", cwd: "/a" },
    "sess-down": { title: "Down", cwd: "/d" },
  });
  cat.state.fail.add("sess-down");
  const run = (status: TaskInboxRecordV1["status"]) =>
    rec({
      source: "session",
      sourceId: "sess-a",
      sessionId: "sess-a",
      automationId: "job",
      status,
    });
  const chat = (status: TaskInboxRecordV1["status"]) =>
    rec({ source: "session", sourceId: "sess-b", sessionId: "sess-b", status });
  tasks.attach(source);
  source.publish(
    [
      run("running"),
      chat("running"),
      shell("1", "sess-gone", "running"),
      shell("2", "sess-down", "running"),
      shell("3", "sess-a", "running", { hidden: true }),
    ],
    1,
  );
  source.publish(
    [
      run("done"),
      chat("done"),
      shell("1", "sess-gone", "done", { terminalAt: 1 }),
      shell("2", "sess-down", "failed", { terminalAt: 1 }),
      shell("3", "sess-a", "done", { terminalAt: 1, hidden: true }),
    ],
    2,
  );
  await tasks.whenIdle();
  expect(notified).toEqual([]);
});

test("several finishes in one snapshot send one generic reminder without identifiers", async () => {
  const { tasks, source, notified } = setup({
    "sess-a": { title: "A", cwd: "/a" },
    "sess-b": { title: "B", cwd: "/b" },
  });
  tasks.attach(source);
  const records = [
    shell("1", "sess-a", "running"),
    shell("2", "sess-a", "running"),
    shell("3", "sess-b", "queued"),
  ];
  source.publish(records, 1);
  source.publish(
    [
      shell("1", "sess-a", "done", { terminalAt: 7 }),
      shell("2", "sess-a", "failed", { terminalAt: 7 }),
      shell("3", "sess-b", "interrupted", { terminalAt: 7 }),
    ],
    2,
  );
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
  const [eventId] = notified;
  expect(eventId).toMatch(/^task-reminder:[A-Za-z0-9_-]{22}$/);
  for (const record of records) {
    expect(eventId).not.toContain(record.sourceId);
    expect(eventId).not.toContain(record.sessionId!);
  }
});

test("detaching or disposing drops listeners and late owner checks", async () => {
  const { tasks, source, notified, cat } = setup();
  const detach = tasks.attach(source);
  expect(source.listenerCount).toBe(1);
  source.publish([shell("1", "sess-a", "running")], 1);
  let release!: () => void;
  cat.state.gate = new Promise<void>((resolve) => (release = resolve));
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 2);
  tasks.dispose();
  release();
  await tasks.whenIdle();
  expect(notified).toEqual([]);
  expect(source.listenerCount).toBe(0);
  expect(await tasks.read("device-1", 30)).toBe("unavailable");
  detach();
  // Attaching after dispose does nothing.
  tasks.attach(source);
  expect(source.listenerCount).toBe(0);
});

test("re-attaching (Host reconnect) keeps one listener and does not replay old finishes", async () => {
  const { tasks, source, notified } = setup();
  const detach = tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 2);
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
  detach();
  expect(source.listenerCount).toBe(0);
  tasks.attach(source);
  tasks.attach(source);
  expect(source.listenerCount).toBe(1);
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 3);
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
});

test("work that finished while detached is not reminded after re-attaching", async () => {
  const { tasks, source, notified } = setup();
  const detach = tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  detach();
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 2);
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 3);
  await tasks.whenIdle();
  expect(notified).toEqual([]);
});

test("nothing reminds without a notifier, and a throwing notifier is contained", async () => {
  const cat = catalog({ "sess-a": { title: "A", cwd: "/a" } });
  const errors: unknown[] = [];
  const tasks = createMobileBackgroundTasks({
    list: cat.list,
    notify: () => {
      throw new Error("push down");
    },
    onError: (error) => errors.push(error),
  });
  const source = inbox();
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 2);
  await tasks.whenIdle();
  expect(errors).toHaveLength(1);
});

// ── Task inbox switch, connection generations and late results ─────────────

function lifecycle() {
  const cat = catalog({ "sess-a": { title: "A", cwd: "/a" } });
  const notified: string[] = [];
  const state = { on: true as boolean | "throw", clock: 1_000 };
  const tasks = createMobileBackgroundTasks({
    list: cat.list,
    notify: (eventId) => notified.push(eventId),
    enabled: () => {
      if (state.on === "throw") throw new Error("settings unreadable");
      return state.on;
    },
    now: () => state.clock,
  });
  const source = inbox();
  const hold = () => {
    let release!: () => void;
    cat.state.gate = new Promise<void>((resolve) => (release = resolve));
    return () => {
      cat.state.gate = undefined;
      release();
    };
  };
  return { cat, notified, state, tasks, source, hold };
}

test("a switched-off or unreadable Task inbox switch serves no cached tasks", async () => {
  const { tasks, source, state } = lifecycle();
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  expect((await page(tasks)).tasks).toHaveLength(1);
  state.on = false;
  expect(await tasks.read("device-1", 30)).toBe("unavailable");
  state.on = "throw";
  expect(await tasks.read("device-1", 30)).toBe("unavailable");
  // Switched back on: the snapshot cached before the switch-off is not served again…
  state.on = true;
  expect(await tasks.read("device-1", 30)).toBe("unavailable");
  // …until the inbox publishes again.
  source.publish([shell("1", "sess-a", "running")], 2);
  expect((await page(tasks)).tasks).toHaveLength(1);
});

test("a switch that is off at attach time is not ready", async () => {
  const { tasks, source, state } = lifecycle();
  source.publish([shell("1", "sess-a", "running")], 3);
  state.on = false;
  tasks.attach(source);
  expect(await tasks.read("device-1", 30)).toBe("unavailable");
});

test("no reminder while switched off, and none backfilled after switching on", async () => {
  const { tasks, source, state, notified } = lifecycle();
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running"), shell("2", "sess-a", "running")], 1);
  state.on = false;
  source.publish(
    [shell("1", "sess-a", "done", { terminalAt: 5 }), shell("2", "sess-a", "running")],
    2,
  );
  await tasks.whenIdle();
  expect(notified).toEqual([]);
  state.on = true;
  source.publish(
    [
      shell("1", "sess-a", "done", { terminalAt: 5 }),
      shell("2", "sess-a", "done", { terminalAt: 6 }),
    ],
    3,
  );
  await tasks.whenIdle();
  expect(notified).toEqual([]);
  // Observed again after switching on: a fresh finish reminds normally.
  source.publish([shell("3", "sess-a", "running")], 4);
  source.publish([shell("3", "sess-a", "failed", { terminalAt: 7 })], 5);
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
});

for (const mode of ["detach", "reattach-same", "replace", "disable", "disable-and-back"] as const)
  test(`a finish or read still checking owners is dropped after ${mode}`, async () => {
    const { tasks, source, state, notified, hold } = lifecycle();
    const off = tasks.attach(source);
    source.publish([shell("1", "sess-a", "running")], 1);
    const release = hold();
    const reading = tasks.read("device-1", 30);
    source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 2);
    if (mode === "detach") off();
    if (mode === "reattach-same") {
      off();
      tasks.attach(source);
    }
    if (mode === "replace") tasks.attach({ ...source });
    if (mode === "disable") state.on = false;
    if (mode === "disable-and-back") {
      state.on = false;
      expect(await tasks.read("device-1", 30)).toBe("unavailable");
      state.on = true;
    }
    release();
    expect(await reading).toBe("unavailable");
    await tasks.whenIdle();
    expect(notified).toEqual([]);
  });

test("an unchanged connection keeps its in-flight read and its one reminder", async () => {
  const { tasks, source, notified, hold } = lifecycle();
  tasks.attach(source);
  source.publish([shell("1", "sess-a", "running")], 1);
  const release = hold();
  const reading = tasks.read("device-1", 30);
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 2);
  release();
  const result = await reading;
  expect(result).not.toBe("unavailable");
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
});

test("an old detach handle cannot detach a later connection to the same source", async () => {
  const { tasks, source, notified } = lifecycle();
  const first = tasks.attach(source);
  first();
  first();
  tasks.attach(source);
  first();
  expect(source.listenerCount).toBe(1);
  source.publish([shell("1", "sess-a", "running")], 1);
  expect((await page(tasks)).tasks).toHaveLength(1);
  source.publish([shell("1", "sess-a", "done", { terminalAt: 2 })], 2);
  await tasks.whenIdle();
  expect(notified).toHaveLength(1);
});

test("refreshedAt is when Desktop received the snapshot, not when the phone asked", async () => {
  const { tasks, source, state } = lifecycle();
  tasks.attach(source);
  state.clock = 5_000;
  source.publish([shell("1", "sess-a", "running")], 1);
  state.clock = 9_000;
  expect((await page(tasks)).refreshedAt).toBe(5_000);
  state.clock = 12_000;
  const again = await page(tasks);
  expect(again.refreshedAt).toBe(5_000);
  expect(again.partial).toBe(false);
  expect(again.tasks[0]!.stale).toBeUndefined();
  source.publish([shell("1", "sess-a", "running")], 2);
  expect((await page(tasks)).refreshedAt).toBe(12_000);
});

test("a snapshot cached before attach is dated at attach", async () => {
  const { tasks, source, state } = lifecycle();
  source.publish([shell("1", "sess-a", "running")], 4);
  state.clock = 7_000;
  tasks.attach(source);
  state.clock = 8_000;
  expect((await page(tasks)).refreshedAt).toBe(7_000);
});
