import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PetLongTaskStore } from "./pet-long-task-store.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function store() {
  const root = await mkdtemp(join(tmpdir(), "pet-long-task-"));
  roots.push(root);
  return { root, value: new PetLongTaskStore(join(root, "tasks.json"), () => 1_000) };
}

describe("PetLongTaskStore", () => {
  test("persists before publishing and reloads the event journal", async () => {
    const { root, value } = await store();
    const snapshots: number[] = [];
    value.subscribe((snapshot) => snapshots.push(snapshot.revision));
    const task = await value.create({
      id: "task-1",
      originClientMessageId: "message-1",
      objective: "Finish the durable task",
      workspacePath: "/work/app",
      sessionId: "session-1",
      at: 100,
    });
    await value.transition(task.id, { kind: "started", at: 200 });
    await value.transition(task.id, {
      kind: "completed",
      at: 300,
      summary: "Verified complete",
    });

    expect(snapshots).toEqual([1, 2, 3]);
    expect(JSON.parse(await readFile(join(root, "tasks.json"), "utf8"))).toMatchObject({
      version: 1,
      revision: 3,
    });
    if (process.platform !== "win32") {
      expect((await stat(join(root, "tasks.json"))).mode & 0o777).toBe(0o600);
    }
    expect((await readdir(root)).some((name) => name.endsWith(".tmp"))).toBe(false);

    const reloaded = new PetLongTaskStore(join(root, "tasks.json"));
    await reloaded.load();
    expect(reloaded.get("task-1")).toMatchObject({
      status: "completed",
      summary: "Verified complete",
    });
    expect(reloaded.get("task-1")?.events.map((event) => event.kind)).toEqual([
      "created",
      "started",
      "completed",
    ]);
  });

  test("finds older results after reload and keeps delegations in a reused session distinct", async () => {
    const { root, value } = await store();
    for (let i = 0; i < 12; i++) {
      const id = `build-${i}`;
      await value.create({
        id,
        originClientMessageId: id,
        objective: "Nightly build",
        workspacePath: null,
        sessionId: "shared",
        at: 100 + i,
      });
      await value.transition(id, { kind: "completed", at: 200 + i, summary: `result ${i}` });
    }
    const restored = new PetLongTaskStore(join(root, "tasks.json"));
    await restored.load();
    const first = restored.query({ taskId: "build-0", limit: 1 });
    expect(first.tasks).toHaveLength(1);
    expect(first.tasks[0]).toMatchObject({
      taskId: "build-0",
      status: "completed",
      summary: "result 0",
      sessionId: "shared",
    });
    expect(first.tasks[0]?.events?.map((row) => row.kind)).toEqual(["created", "completed"]);
    const found = restored.query({
      sessionId: "shared",
      query: "NIGHTLY",
      since: 202,
      until: 205,
      status: "completed",
      limit: 2,
    });
    expect(found.more).toBe(true);
    expect(found.tasks.map((row) => row.taskId)).toEqual(["build-5", "build-4"]);
    expect(found.tasks[0]).not.toHaveProperty("events");
    expect(restored.query({ taskId: "build-0", sessionId: "other", limit: 1 }).tasks).toEqual([]);
  });

  test("deduplicates launch intents by the originating message", async () => {
    const { value } = await store();
    const input = {
      id: "task-1",
      originClientMessageId: "message-1",
      objective: "Do work",
      workspacePath: null,
      sessionId: "session-1",
      at: 100,
    } as const;
    const first = await value.create(input);
    const second = await value.create({ ...input, id: "task-2", sessionId: "session-2" });
    expect(second.id).toBe(first.id);
    expect(value.getSnapshot().tasks).toHaveLength(1);
  });

  test("returns only an active task for report routing", async () => {
    const { value } = await store();
    const ended = await value.create({
      id: "task-ended",
      originClientMessageId: "message-ended",
      objective: "Old route",
      workspacePath: null,
      sessionId: "shared-session",
      at: 100,
    });
    await value.transition(ended.id, { kind: "completed", at: 200 });
    const active = await value.create({
      id: "task-active",
      originClientMessageId: "message-active",
      objective: "Current route",
      workspacePath: null,
      sessionId: "shared-session",
      at: 300,
    });

    expect(value.activeForSession("shared-session")?.id).toBe(active.id);
    await value.transition(active.id, { kind: "cancelled", at: 400 });
    expect(value.activeForSession("shared-session")).toBeUndefined();
    expect(value.latestForSession("shared-session")?.id).toBe(active.id);
  });

  test("ignores corrupt rows while preserving valid tasks", async () => {
    const { root, value } = await store();
    const task = await value.create({
      id: "task-1",
      originClientMessageId: "message-1",
      objective: "Do work",
      workspacePath: null,
      sessionId: "session-1",
      at: 100,
    });
    const raw = JSON.parse(await readFile(join(root, "tasks.json"), "utf8"));
    raw.tasks.push({ invalid: true });
    await writeFile(join(root, "tasks.json"), JSON.stringify(raw), "utf8");
    const reloaded = new PetLongTaskStore(join(root, "tasks.json"));
    await reloaded.load();
    expect(reloaded.getSnapshot().tasks.map((entry) => entry.id)).toEqual([task.id]);
  });

  test("atomically clears all ended tasks after their closure is recorded", async () => {
    const { root, value } = await store();
    const completed = await value.create({
      id: "task-completed",
      originClientMessageId: "message-completed",
      objective: "Complete this",
      workspacePath: "/work/app",
      sessionId: "session-completed",
      at: 100,
    });
    const finalizing = await value.create({
      id: "task-finalizing",
      originClientMessageId: "message-finalizing",
      objective: "Still finalizing",
      workspacePath: "/work/app",
      sessionId: "session-finalizing",
      at: 110,
    });
    const failed = await value.create({
      id: "task-failed",
      originClientMessageId: "message-failed",
      objective: "Keep failed task",
      workspacePath: "/work/app",
      sessionId: "session-failed",
      at: 120,
    });
    await value.transition(completed.id, { kind: "completed", at: 200, summary: "Done" });
    await value.transition(completed.id, { kind: "closure-recorded", at: 210 });
    await value.transition(finalizing.id, { kind: "completed", at: 220, summary: "Closing" });
    await value.transition(failed.id, { kind: "failed", at: 230, error: "Keep me" });
    await value.transition(failed.id, { kind: "closure-recorded", at: 240 });

    const snapshot = await value.clearTerminal();

    expect(snapshot.tasks.map((task) => task.id)).toEqual(["task-finalizing"]);
    const persisted = JSON.parse(await readFile(join(root, "tasks.json"), "utf8"));
    expect(persisted.tasks.map((task: { id: string }) => task.id)).toEqual(["task-finalizing"]);
  });

  test("removes one ended task without touching another", async () => {
    const { value } = await store();
    const first = await value.create({
      id: "task-first",
      originClientMessageId: "message-first",
      objective: "First task",
      workspacePath: null,
      sessionId: "session-first",
      at: 100,
    });
    const second = await value.create({
      id: "task-second",
      originClientMessageId: "message-second",
      objective: "Second task",
      workspacePath: null,
      sessionId: "session-second",
      at: 110,
    });
    await value.transition(first.id, { kind: "cancelled", at: 200 });
    await value.transition(first.id, { kind: "closure-recorded", at: 210 });
    await value.transition(second.id, { kind: "completed", at: 220 });
    await value.transition(second.id, { kind: "closure-recorded", at: 230 });

    const snapshot = await value.removeTerminal(first.id);

    expect(snapshot.tasks.map((task) => task.id)).toEqual([second.id]);
  });
});
