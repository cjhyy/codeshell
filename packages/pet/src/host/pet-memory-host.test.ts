import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { petRuntimeWorld } from "./__fixtures__/pet-run-world.js";
import type { PetWorldContextInput } from "./pet-dispatch-helpers.js";
import { PetDispatchService } from "./pet-dispatch-service.js";
import { createPetMemoryWorldContext, memoryRecallInput } from "./pet-memory-host.js";
import { PetMemoryStore } from "./pet-memory-store.js";

function settings() {
  const shared = { catalogId: "openrouter", credentialId: "fixture", tag: "text" };
  return {
    credentials: [{ id: "fixture", catalogId: "openrouter", apiKey: "fixture-only" }],
    modelConnections: [
      { ...shared, id: "selected", model: "openai/gpt-6.2-sol" },
      { ...shared, id: "fallback", model: "openai/gpt-5.5" },
    ],
    defaults: { text: "fallback" },
  };
}

test("resolve the selected route locally, without handing settings to memory storage", () => {
  const input: PetWorldContextInput = {
    memoryMode: "index",
    memoryIndexScope: "scope",
    message: "hello",
    eventKind: "chat",
    originRef: { id: "owner", kind: "desktop", channel: "desktop" },
    associationState: "disabled",
    groundedTasks: [],
    clientMessageId: "m1",
  };
  const selected = { ...input, memoryIndexModel: "selected" };
  const config = settings();
  const recall = memoryRecallInput(selected, config);
  expect(recall.memoryIndexIdleMs).toBe(1_800_000);
  expect(JSON.stringify(recall)).not.toMatch(/fixture|openrouter|gpt-|selected/);
  expect(memoryRecallInput(input, config).memoryIndexIdleMs).toBe(300_000);
  expect(memoryRecallInput(selected, null).memoryIndexIdleMs).toBeUndefined();
  expect(
    memoryRecallInput({ ...selected, memoryMode: "omit" }, config).memoryIndexIdleMs,
  ).toBeUndefined();
  config.modelConnections[0]!.model = "openai/gpt-6.1";
  expect(memoryRecallInput(selected, config).memoryIndexScope).not.toBe(recall.memoryIndexScope);
  config.defaults.text = "selected";
  expect(
    memoryRecallInput({ ...input, memoryIndexModel: "missing" }, config).memoryIndexIdleMs,
  ).toBeUndefined();
});

test("phone and desktop share a snapshot until the manager changes history or route", async () => {
  const root = await mkdtemp(join(tmpdir(), "mimi-snapshot-"));
  try {
    let now = 1;
    const store = new PetMemoryStore(join(root, "memories.json"), { now: () => now });
    await store.remember("用简体中文", "user");
    const config = settings();
    let outbound:
      | ((line: string, entry?: { sessionId: string; event: unknown }) => void)
      | undefined;
    let events: unknown[] = [];
    const worlds: Record<string, unknown>[] = [];
    const service = new PetDispatchService({
      metadata: { ensure: async () => ({ petSessionId: "mimi" }) },
      managerModel: async () => "selected",
      hostCwd: root,
      aggregator: {
        getSnapshot: () => ({
          version: 1,
          generation: 1,
          observedAt: now,
          workerState: "active",
          sessions: [],
          pending: [],
        }),
        resolveNavigation: async () => ({ status: "not-found" }),
      },
      worker: {
        subscribeOutbound: (listener) => {
          outbound = listener;
          return () => undefined;
        },
        requestWorker: async (method, params) => {
          if (method !== "agent/run") throw new Error("unexpected worker request");
          worlds.push(petRuntimeWorld(params as Record<string, unknown>));
          for (const event of events) outbound?.("", { sessionId: "mimi", event });
          return { ok: true, result: { text: "ok", reason: "completed" } };
        },
      },
      worldContext: createPetMemoryWorldContext(
        store,
        () => ({
          running: false,
          tunnelRunning: false,
          tunnelConnected: false,
          passcodeSet: false,
          onlineDeviceCount: 0,
        }),
        () => config,
      ),
    });
    const turn = async (...stream: unknown[]) => {
      events = stream;
      const n = worlds.length;
      const result = await service.dispatch({
        type: "chat",
        message: "你好",
        clientMessageId: "m" + n,
        ...(n % 2 && { entrance: "mobile-app" as const }),
      });
      expect(result.ok).toBe(true);
      expect(worlds).toHaveLength(n + 1);
      expect(JSON.stringify(worlds[n])).not.toMatch(
        /memoryIndexScope|memoryIndexIdleMs|fixture-only/,
      );
      return worlds[n]!.memoryIndex;
    };
    const first = await turn();
    expect(first).toEqual({ total: 1, entries: ["用简体中文"] });
    await store.remember("图书馆三点集合", "auto");
    now += 310_000;
    const compact = { type: "context_compact", strategy: "notes", before: 500, after: 100 };
    expect(
      await turn(
        { ...compact, agentId: "nested" },
        { ...compact, sessionId: "other" },
        { ...compact, strategy: "micro" },
        { ...compact, after: 500 },
        { type: "tool_result", result: { toolName: "NewContext", isError: true } },
      ),
    ).toEqual(first);
    expect(await turn(compact)).toEqual(first);
    expect(await turn()).toMatchObject({ total: 2 });
    await store.remember("请叫我松果", "user");
    expect(await turn({ type: "tool_result", result: { toolName: "NewContext" } })).toMatchObject({
      total: 2,
    });
    expect(worlds.at(-1)?.matchedMemories).toEqual(["请叫我松果"]);
    expect(await turn()).toMatchObject({ total: 3 });
    await store.remember("笔记用墨绿纸", "auto");
    config.modelConnections[0]!.model = "openai/gpt-6.1";
    expect(await turn()).toMatchObject({ total: 4 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
