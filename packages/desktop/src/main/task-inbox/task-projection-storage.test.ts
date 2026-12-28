import { afterEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rename, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { TaskRefreshClaim } from "./task-refresh-schedule.js";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { openStateStorage, type StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { createTaskInboxStore } from "./task-inbox-store.js";
import { mapTaskInboxRecord } from "./task-inbox-mappers.js";
import type { TaskInboxSnapshot } from "./task-inbox-types.js";
import type { TaskSnapshotRead } from "./task-reads.js";

const stores: StateStorage[] = [];
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map((s) => s.close()));
  await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
const task = (id: string, overrides: Partial<ReturnType<typeof mapTaskInboxRecord>> = {}) =>
  mapTaskInboxRecord({
    source: "session",
    sourceId: id,
    sessionId: id,
    status: "done",
    title: id,
    createdAt: 1,
    updatedAt: 2,
    sourceRevision: "1",
    ...overrides,
  });
async function fixture() {
  const d = await mkdtemp(join(tmpdir(), "codeshell-task-projection-"));
  roots.push(d);
  const dir = join(d, "data", "task-inbox"),
    root = join(d, "worker", "sessions");
  await mkdir(dir, { recursive: true });
  const entry = join(d, "worker.mjs");
  const core = import.meta.resolve("@cjhyy/code-shell-core/internal/storage");
  const handler = new URL("./task-projection-storage.ts", import.meta.url).href;
  await writeFile(
    entry,
    `import {serveStorageWorker} from ${JSON.stringify(core)};
    import {createTaskInboxStorageHandlers} from ${JSON.stringify(handler)};
    import {workerData} from "node:worker_threads";
    await serveStorageWorker(createTaskInboxStorageHandlers(() => workerData.config.notify?.postMessage(Date.now())));`,
  );
  const reader = join(d, "reader.mjs");
  await writeFile(
    reader,
    `import {serveStorageReader} from ${JSON.stringify(core)};
    import {taskReads} from ${JSON.stringify(new URL("./task-reads.ts", import.meta.url).href)};
    await serveStorageReader(taskReads);`,
  );
  const open = async (sessionsRoot = root, readerUrl?: URL, notify?: MessagePort) => {
    const s = await openStateStorage(sessionsRoot, {
      workerUrl: pathToFileURL(entry),
      workerConfig: { taskInboxDirectory: dir, notify },
      workerPorts: notify ? [notify] : undefined,
      readerUrl,
    });
    stores.push(s);
    return s;
  };
  return { open, dir, root, d, reader: pathToFileURL(reader) };
}
async function snapshot(s: StateStorage, visibility = "visible") {
  const r = await s.request<TaskInboxSnapshot>("tasks/snapshot", { visibility });
  if (!r) throw new Error("Task storage unavailable");
  return r;
}
const ingest = (s: StateStorage, records: ReturnType<typeof task>[], complete = false) =>
  s.request("tasks/reconcile", { sources: [{ source: "session", records, complete }] });
const intent = (s: StateStorage, p: unknown) => s.request("tasks/intent", p);

test("dirty merges freeze hidden rows, limit deletion to eligible states and only revive on an explicit foreground run", async () => {
  const f = await fixture(),
    s = await f.open();
  expect(s.mode).toBe("sqlite");
  await ingest(
    s,
    [
      task("one"),
      task("paused", { status: "paused" }),
      task("interrupted", { status: "interrupted" }),
    ],
    true,
  );
  await intent(s, { type: "hide", taskKey: "session:one", expectedRevision: "1" });
  await ingest(s, [task("one", { title: "renamed", updatedAt: 20, sourceRevision: "2" })]);
  expect((await snapshot(s, "hidden")).records).toMatchObject([{ title: "renamed", updatedAt: 2 }]);
  await rejects(
    intent(s, { type: "delete", taskKey: "session:paused", expectedRevision: "1" }),
    /ended or interrupted/,
  );
  await intent(s, { type: "delete", taskKey: "session:interrupted", expectedRevision: "1" });
  await ingest(s, [task("interrupted", { status: "running", updatedAt: 30, sourceRevision: "2" })]);
  expect((await snapshot(s, "all")).records.map((r) => r.sessionId)).not.toContain("interrupted");
  await intent(s, { type: "userContinued", sessionId: "interrupted" });
  await ingest(s, [task("interrupted", { status: "running", updatedAt: 40, sourceRevision: "3" })]);
  expect((await snapshot(s)).records.map((r) => r.sessionId)).toContain("interrupted");
  await intent(s, { type: "sessionArchived", sessionId: "one" });
  await intent(s, { type: "sessionUnarchived", sessionId: "one" });
  expect((await snapshot(s, "hidden")).records).toHaveLength(1);
  await intent(s, { type: "sessionDeleted", sessionId: "one" });
  await ingest(s, [task("one", { updatedAt: 99, sourceRevision: "3" })]);
  expect((await snapshot(s, "all")).records.map((r) => r.sessionId)).not.toContain("one");
});

test("0.11 external task navigation survives migration, owner disappearance, downgrade and SQLite quarantine", async () => {
  const f = await fixture(),
    legacy = join(f.dir, "v1.json");
  const retained = task("cli", {
    source: "external-runtime",
    externalCli: "codex",
    workspacePath: "/fixture",
    status: "running",
    capabilities: ["open", "cancel"],
  });
  await writeFile(
    legacy,
    JSON.stringify({ schemaVersion: 1, version: 3, errors: [], records: [retained] }),
  );
  const s = await f.open();
  await s.request("tasks/reconcile", {
    sources: [{ source: "external-runtime", complete: true, records: [] }],
  });
  await ingest(s, [task("current")]);
  await intent(s, { type: "hide", taskKey: "external-runtime:cli", expectedRevision: "1" });
  await s.request("tasks/flush");
  const old = createTaskInboxStore({ filePath: legacy }).load();
  expect(old.records).toMatchObject([
    {
      taskKey: "external-runtime:cli",
      externalCli: "codex",
      workspacePath: "/fixture",
      capabilities: ["open"],
      status: "interrupted",
    },
  ]);
  const file = (await s.query<{ file: string }[]>("sql", { sql: "PRAGMA database_list" }))![0]!
    .file;
  await s.close();
  await writeFile(file, "damaged test sqlite");
  const restored = await f.open();
  expect(restored.mode).toBe("sqlite");
  expect((await snapshot(restored, "hidden")).records.map((r) => r.taskKey)).toEqual([
    "external-runtime:cli",
  ]);
  expect((await snapshot(restored)).records).toEqual([]);
});

test("JSON fallback persists intent atomically and imports the degraded projection after recovery", async () => {
  const f = await fixture();
  await mkdir(dirname(f.root), { recursive: true });
  await writeFile(f.root, "fixture blocks SQLite");
  const s = await f.open();
  expect(s.mode).toBe("json");
  await ingest(s, [task("one"), task("two")]);
  await intent(s, { type: "delete", taskKey: "session:one", expectedRevision: "1" });
  await s.close();
  const image = JSON.parse(await readFile(join(f.dir, "user-state.json"), "utf8"));
  expect(image.intents).toMatchObject([
    { taskKey: "session:one", deletedRevision: "1", deletedActivityAt: 2 },
  ]);
  await rm(f.root);
  const t = await f.open();
  expect(t.mode).toBe("sqlite");
  await ingest(t, [task("one"), task("two")]);
  expect((await snapshot(t)).records.map((r) => r.sessionId)).toEqual(["two"]);
  expect(
    JSON.parse(await readFile(join(f.dir, "user-state.json"), "utf8")).fallback,
  ).toBeUndefined();
});

test("return to a surviving database preserves healthy rows and imports offline changes and tombstones", async () => {
  const f = await fixture();
  const old = await f.open();
  await ingest(old, [task("retained"), task("removed"), task("updated")]);
  await old.close();
  await rename(f.root, f.root + ".old");
  await writeFile(f.root, "fixture blocks SQLite");
  const degraded = await f.open();
  expect(degraded.mode).toBe("json");
  await ingest(degraded, [
    task("offline"),
    task("removed"),
    task("updated", { title: "offline title", updatedAt: 8, sourceRevision: "2" }),
  ]);
  await intent(degraded, { type: "delete", taskKey: "session:removed", expectedRevision: "1" });
  await degraded.close();
  await rm(f.root);
  await rename(f.root + ".old", f.root);
  const restored = await f.open();
  expect(restored.mode).toBe("sqlite");
  const records = (await snapshot(restored)).records;
  expect(records.map((r) => r.title).sort()).toEqual(["offline", "offline title", "retained"]);
  await restored.close();
  expect((await snapshot(await f.open())).records).toEqual(records);
});

test("two data roots sharing one desktop profile keep separate migration, intent and fallback mirrors", async () => {
  const f = await fixture();
  await writeFile(
    join(f.dir, "v1.json"),
    JSON.stringify({ schemaVersion: 1, version: 2, errors: [], records: [task("original")] }),
  );
  const a = await f.open();
  expect((await snapshot(a)).records.map((r) => r.sessionId)).toEqual(["original"]);
  await intent(a, { type: "hide", taskKey: "session:original", expectedRevision: "1" });
  const b = await f.open(join(f.d, "other", "sessions"));
  expect((await snapshot(b, "all")).records).toEqual([]);
  await ingest(b, [task("original")]);
  expect((await snapshot(b)).records.map((r) => r.sessionId)).toEqual(["original"]);
  expect((await snapshot(a, "hidden")).records.map((r) => r.sessionId)).toEqual(["original"]);
});

test("full and per-key input converge, timestamp-only streaming does not rewrite, and cold resumable tasks survive the terminal cap", async () => {
  const fullFixture = await fixture(),
    deltaFixture = await fixture();
  const a = await fullFixture.open(),
    b = await deltaFixture.open();
  const seed = Array.from({ length: 32 }, (_, i) =>
    task(String(i), { status: "running", runId: "run-" + i }),
  );
  await ingest(a, seed, true);
  for (const r of seed) await ingest(b, [r]);
  const changed = seed.map((r, i) =>
    i % 3 === 0 ? { ...r, status: "done" as const, updatedAt: 10, sourceRevision: "2" } : r,
  );
  await ingest(a, changed, true);
  for (const r of changed.filter((_, i) => i % 3 === 0).reverse()) await ingest(b, [r]);
  const ordered = async (s: StateStorage) =>
    (await snapshot(s)).records.sort((l, r) => l.taskKey.localeCompare(r.taskKey));
  expect(await ordered(a)).toEqual(await ordered(b));
  const stable = (await snapshot(b)).version;
  await ingest(b, [{ ...seed[1], updatedAt: 250 }]);
  expect((await snapshot(b)).version).toBe(stable);
  await ingest(a, [
    ...Array.from({ length: 2020 }, (_, i) => task("ended-" + i, { updatedAt: 100 + i })),
    task("paused", { status: "paused" }),
    task("interrupted", { status: "interrupted" }),
  ]);
  expect(
    await a.query("sql", { sql: "SELECT count(*) AS n FROM tasks WHERE status='done'" }),
  ).toEqual([{ n: 2000 }]);
  await intent(a, { type: "clear", before: 130 });
  const left = await ordered(a);
  expect(left.filter((r) => r.status === "done").every((r) => r.updatedAt >= 130)).toBe(true);
  expect(left.map((r) => r.status)).toContain("paused");
  expect(left.map((r) => r.status)).toContain("interrupted");
});

test("the Main facade reads each dirty source ID once, serves repeat lists from cache, and checks a caller again before intent or execution", async () => {
  const f = await fixture(),
    s = await f.open();
  const { createHostedTaskInboxService } = await import("./host-task-inbox-service.js");
  let record = task("one", { status: "running", capabilities: ["cancel"] });
  let completeReads = 0,
    keyReads = 0,
    controls = 0;
  let pause: Promise<void> | undefined;
  let enter: (() => void) | undefined;
  const service = createHostedTaskInboxService({
    command: (name, payload) => s.request(name, payload),
    readers: [
      {
        source: "session",
        read: () => {
          completeReads++;
          return [record];
        },
        readOne: async (id) => {
          keyReads++;
          enter?.();
          await pause;
          return id === record.sourceId ? [record] : [];
        },
      },
    ],
    adapters: [
      {
        source: "session",
        reread: async () => {
          enter?.();
          await pause;
          return record;
        },
        act: () => {
          controls++;
          return { status: "ok" };
        },
      },
    ],
  });
  try {
    await service.reconcile();
    await service.reconcile();
    expect(completeReads).toBe(1);
    expect(keyReads).toBe(0);
    record = { ...record, title: "renamed", updatedAt: 20, sourceRevision: "2" };
    service.markDirty("session", "one");
    service.markDirty("session", "one");
    let release!: () => void;
    pause = new Promise((done) => {
      release = done;
    });
    const arrived = new Promise<void>((done) => {
      enter = done;
    });
    const refresh = service.reconcile();
    await arrived;
    let valid = true;
    const hide = service.applyIntent(
      { type: "hide", taskKey: record.taskKey, expectedRevision: "2" },
      () => {
        if (!valid) throw new Error("Revoked");
      },
    );
    valid = false;
    release();
    await refresh;
    await expect(hide).rejects.toThrow("Revoked");
    expect(keyReads).toBe(1);
    expect(completeReads).toBe(1);
    expect(service.snapshot().records).toMatchObject([{ title: "renamed", updatedAt: 2 }]);
    await service.reconcile();
    expect(completeReads).toBe(1);

    valid = true;
    pause = new Promise((done) => {
      release = done;
    });
    const reread = new Promise<void>((done) => {
      enter = done;
    });
    const act = service.act(
      { taskKey: record.taskKey, action: "cancel", expectedRevision: "2" },
      {
        webContentsId: 5,
        assertCurrent: () => {
          if (!valid) throw new Error("Revoked");
        },
      },
    );
    await reread;
    valid = false;
    release();
    await act;
    expect(controls).toBe(0);
  } finally {
    await service.dispose();
  }
});

test("the writer checks a document permit at commit and consumes it once", async () => {
  const f = await fixture(),
    db = await f.open();
  await ingest(db, [task("scoped")]);
  const permit = new Int32Array(new SharedArrayBuffer(4));
  const payload = {
    permit,
    intent: { type: "hide", taskKey: "session:scoped", expectedRevision: "1" },
  };
  Atomics.store(permit, 0, -1);
  await rejects(db.request("tasks/commitIntent", payload), /revoked/);
  expect((await snapshot(db)).records).toHaveLength(1);
  Atomics.store(permit, 0, 0);
  await db.request("tasks/commitIntent", payload);
  expect((await snapshot(db)).records).toHaveLength(0);
  await rejects(db.request("tasks/commitIntent", payload), /revoked/);
});

test("a complete disk scan reconciles offline archival and verifies directory deletion before removing owned tasks", async () => {
  const f = await fixture();
  const s = await f.open();
  await mkdir(join(f.root, "one"));
  const observe = (sessions: { id: string; archivedAt?: number }[]) =>
    s.request("tasks/observeSessions", { sessions });
  await ingest(s, [task("one"), task("unrelated")]);
  await observe([{ id: "one", archivedAt: 4 }]);
  expect((await snapshot(s, "hidden")).records.map((r) => r.sessionId)).toEqual(["one"]);
  await observe([{ id: "one" }]);
  expect((await snapshot(s)).records).toHaveLength(2);
  await intent(s, { type: "hide", taskKey: "session:one", expectedRevision: "1" });
  await observe([{ id: "one", archivedAt: 8 }]);
  await observe([{ id: "one" }]);
  await observe([]);
  expect((await snapshot(s, "hidden")).records).toHaveLength(1);
  await s.close();
  await rm(join(f.root, "one"), { recursive: true });
  const restarted = await f.open();
  await restarted.request("tasks/observeSessions", { sessions: [] });
  await ingest(restarted, [task("one", { updatedAt: 20 })]);
  expect((await snapshot(restarted, "all")).records.map((r) => r.sessionId)).toEqual(["unrelated"]);
});

test("completed session lifecycle commands record while the inbox is disabled and do not block source actions on outage", async () => {
  const f = await fixture(),
    s = await f.open();
  const { createHostedTaskInboxService } = await import("./host-task-inbox-service.js");
  let reads = 0,
    changes = 0,
    failures = 0,
    online = true;
  const service = createHostedTaskInboxService({
    command: (c, p) => (online ? s.request(c, p) : Promise.resolve(null)),
    enabled: () => false,
    readers: [
      {
        source: "session",
        read: () => {
          reads++;
          return [];
        },
      },
    ],
    adapters: [],
    onError: () => {
      failures++;
    },
  });
  service.subscribe(() => {
    changes++;
  });
  try {
    await ingest(s, [task("one")]);
    await service.sessionIntent({ type: "sessionArchived", sessionId: "one" });
    expect((await snapshot(s, "hidden")).records).toHaveLength(1);
    online = false;
    await service.sessionIntent({ type: "sessionDeleted", sessionId: "one" });
    expect({ reads, changes, failures }).toEqual({ reads: 0, changes: 0, failures: 1 });
  } finally {
    await service.dispose();
  }
});

test("task reads run on the read thread and an unchanged header copies nothing back", async () => {
  const f = await fixture(),
    s = await f.open(f.root, f.reader);
  expect(s.mode).toBe("sqlite");
  await ingest(s, [task("one"), task("two", { status: "running" })], true);
  const first = await s.query<TaskSnapshotRead>("tasks/snapshot", { visibility: "visible" });
  expect(first?.snapshot).toEqual(await snapshot(s));
  expect(await s.query("tasks/snapshot", { visibility: "visible", known: first!.key })).toEqual({
    key: first!.key,
  });
  expect(await s.query("tasks/get", { taskKey: "session:two" })).toEqual({
    record: await s.request("tasks/get", { taskKey: "session:two" }),
  });
  expect(await s.query("tasks/get", { taskKey: "session:none" })).toEqual({ record: null });
  await ingest(s, [task("three")]);
  const next = await s.query<TaskSnapshotRead>("tasks/snapshot", {
    visibility: "visible",
    known: first!.key,
  });
  expect(next?.key).not.toBe(first!.key);
  expect(next?.snapshot?.records.map((r) => r.sessionId).sort()).toEqual(["one", "three", "two"]);
});

test("the writer schedules dirty keys during a stalled Main, retries intervening edits and fences old batches", async () => {
  const f = await fixture();
  const { port1, port2 } = new MessageChannel();
  const s = await f.open(f.root, undefined, port2);
  const cmd = <T>(payload: unknown) => s.request<T>("tasks/refresh", payload);
  try {
    const initial = (await cmd<TaskRefreshClaim>({ type: "claim", sources: ["session"] }))!;
    await cmd({
      type: "commit",
      token: initial.token,
      sources: [{ source: "session", complete: true, records: [task("one")] }],
    });
    const due = new Promise<number>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error("Missing Host refresh notification")), 5000);
      port1.once("message", (at: number) => {
        clearTimeout(deadline);
        resolve(at);
      });
    });
    await cmd({ type: "dirty", source: "session", id: "one" });
    const start = Date.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1900);
    const end = Date.now();
    const fired = await due;
    expect(fired).toBeGreaterThan(start);
    expect(fired).toBeLessThan(end);
    const first = (await cmd<TaskRefreshClaim>({ type: "claim", sources: ["session"] }))!;
    expect(first.sources).toEqual([{ source: "session", keys: [["one", ["session:one"]]] }]);
    await cmd({ type: "dirty", source: "session", id: "two" });
    expect(await cmd({ type: "claim", sources: ["session"] })).toBe(false);
    await cmd({ type: "retry", token: first.token });
    const next = (await cmd<TaskRefreshClaim>({ type: "claim", sources: ["session"] }))!;
    expect(next.sources[0].keys?.map(([id]) => id).sort()).toEqual(["one", "two"]);
    await s.close();
    const replacement = await f.open();
    await rejects(
      replacement.request("tasks/refresh", { type: "commit", token: next.token, sources: [] }),
      /expired Host/,
    );
    const restored = await replacement.request<TaskRefreshClaim>("tasks/refresh", {
      type: "claim",
      sources: ["session"],
    });
    expect(restored?.sources).toEqual([{ source: "session", keys: null }]);
  } finally {
    port1.close();
  }
});

test("a storage thread that got its database back watches the same sources again", async () => {
  const f = await fixture();
  const reader = join(f.d, "stopping-reader.mjs");
  await writeFile(
    reader,
    `import {serveStorageReader} from ${JSON.stringify(import.meta.resolve("@cjhyy/code-shell-core/internal/storage"))};
    await serveStorageReader({ stop() { process.exit(1); } });`,
  );
  const { port1, port2 } = new MessageChannel();
  const s = await f.open(f.root, pathToFileURL(reader), port2);
  const cmd = <T>(payload: unknown) => s.request<T>("tasks/refresh", payload);
  const claim = () => cmd<TaskRefreshClaim>({ type: "claim", sources: ["session"] });
  try {
    const initial = (await claim())!;
    await cmd({
      type: "commit",
      token: initial.token,
      sources: [{ source: "session", complete: true, records: [task("one")] }],
    });
    const due = new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error("Missing refresh notification")), 20_000);
      port1.once("message", () => {
        clearTimeout(deadline);
        resolve();
      });
    });
    expect(await s.query("stop")).toBeNull();
    await due;
    expect((await claim())?.sources).toEqual([{ source: "session", keys: null }]);
  } finally {
    port1.close();
  }
});
