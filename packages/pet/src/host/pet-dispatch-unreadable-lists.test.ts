import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPetLongTaskContext } from "../index.js";
import { petProfileParams, petRuntimeWorld } from "./__fixtures__/pet-run-world.js";
import { PetDispatchService } from "./pet-dispatch-service.js";
import { PetLongTaskStore } from "./pet-long-task-store.js";
import { PetRuleStore } from "./pet-rule-store.js";
import { PetSegmentController } from "./pet-segment-controller.js";
import { PetWorkMemoryStore } from "./pet-work-memory-store.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mimi-unreadable-lists-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the owner still gets an answer when Mimi's lists cannot be read, and she is told which", async () => {
  const path = (name: string) => join(dir, `${name}.json`);
  const tasks = new PetLongTaskStore(path("long-tasks"));
  const rules = new PetRuleStore({ path: path("rules") });
  const memory = new PetWorkMemoryStore(path("work-memory"));
  await tasks.create({
    id: "task-1",
    sessionId: "work-1",
    objective: "Check the invoices",
    originClientMessageId: "m-0",
    at: 1,
    workspacePath: null,
  });
  let readable = true;
  let segmentReadable = true;
  /** A new process over the same files; a directory in a file's place cannot be read as one. */
  const reopen = async () => {
    const store = new PetLongTaskStore(readable ? path("long-tasks") : dir);
    await store.load();
    return store;
  };
  const sent: Record<string, unknown>[] = [];
  const segments = new PetSegmentController({
    store: memory,
    petSessionId: "pet-one",
    archiveRange: async () => ({ before: 0, after: 0, persisted: false }),
    now: Date.now,
    idleMs: 60_000,
  });
  const service = new PetDispatchService({
    metadata: { ensure: async () => ({ petSessionId: "pet-one" }) },
    aggregator: {
      getSnapshot: () => ({
        version: 1,
        generation: 1,
        workerState: "active",
        observedAt: 1,
        sessions: [],
        pending: [],
      }),
      resolveNavigation: async () => ({ status: "not-found" }),
    },
    worker: {
      requestWorker: async (_method, params) => {
        sent.push(params);
        return { ok: true as const, result: { text: "在的。", reason: "completed" } };
      },
    },
    hostCwd: dir,
    listWorkspaces: async () => [],
    longTasks: {
      context: async () => buildPetLongTaskContext((await reopen()).getSnapshot().tasks),
    },
    listFollowUps: async () => {
      await (readable ? rules : new PetRuleStore({ path: dir })).load();
      return [];
    },
    segmentController: {
      beginTurn: async (id) => {
        await (segmentReadable ? memory : new PetWorkMemoryStore(dir)).load();
        return segments.beginTurn(id);
      },
      requestContextClear: async () => undefined,
      completeSegmentClosure: async () => undefined,
      onDelegationClosed: async () => undefined,
    },
  });
  const ask = async (id: string) => {
    const answer = await service.dispatch({ type: "chat", message: "还在吗", clientMessageId: id });
    expect(answer).toMatchObject({ ok: true, result: { text: "在的。" } });
    const params = sent.at(-1)!;
    return {
      world: petRuntimeWorld(params),
      ledger: petProfileParams(params).ledgerContext as Record<string, unknown>,
    };
  };

  const before = await ask("m-1");
  expect(before.world.unreadableLists).toBeUndefined();
  expect(JSON.stringify(before.ledger.longTasks)).toContain("Check the invoices");

  readable = false;
  segmentReadable = false;
  const during = await ask("m-2");
  expect(sent.at(-1)?.archiveBeforeCurrentTurn).toEqual({
    summary: expect.stringContaining("cleared"),
  });
  segmentReadable = true;
  expect(during.world.unreadableLists).toMatchObject({ names: ["longTasks", "followUps"] });
  // What she knew stands: a list left out reads as "gone", an empty one as "none".
  expect(during.ledger.longTasks).toEqual(before.ledger.longTasks);
  expect(during.ledger.followUps).toEqual(before.ledger.followUps);

  readable = true;
  expect((await ask("m-3")).world.unreadableLists).toBeUndefined();
});
