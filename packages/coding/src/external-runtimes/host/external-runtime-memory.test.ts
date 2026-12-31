import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryManager,
  SessionManager,
  UsageLedger,
  type SettingsManager,
  type TranscriptEvent,
} from "@cjhyy/code-shell-core";
import {
  EXTERNAL_MEMORY_CACHE_PURPOSE_PREFIX,
  resolveExternalMemoryModel,
} from "@cjhyy/code-shell-core/extension/host";
import { setTimeout as wait } from "node:timers/promises";
import { ExternalRuntimeMemory, type ExternalMemorySnapshot } from "./external-runtime-memory.js";

type Settings = ReturnType<SettingsManager["get"]>;
let directory: string;
let storage: string;
const jobs: ExternalRuntimeMemory[] = [];
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "external-memory-"));
  storage = join(directory, "sessions");
});
afterEach(async () => {
  await Promise.all(jobs.splice(0).map((job) => job.dispose()));
  rmSync(directory, { recursive: true, force: true });
});
function settings(): Settings {
  return {
    memories: {},
    defaults: { text: "primary" },
    modelConnections: ["primary", "aux", "extract"].map((id) => ({
      id,
      catalogId: "openai",
      tag: "text",
      model: `fixture-${id}`,
      credentialId: "fixture",
    })),
    credentials: [{ id: "fixture", catalogId: "openai", apiKey: "fixture-key" }],
  } as Settings;
}
function snapshot(fields: Partial<ExternalMemorySnapshot> = {}): ExternalMemorySnapshot {
  const sessionId = fields.sessionId ?? "memory-session";
  const sessions = new SessionManager(storage);
  if (!sessions.exists(sessionId))
    sessions.create(directory, "fixture-chat", "claude-code", sessionId, null, "desktop");
  const ledger = new UsageLedger({ sessionsRoot: storage });
  sessions.updateSessionState(sessionId, { costState: ledger.sessionState(sessionId, storage) });
  return {
    sessionId,
    runId: "completed-run",
    cwd: directory,
    kind: "claude-code",
    model: "claude-actual-model",
    events: turns(8),
    assertCurrent() {},
    ...fields,
  };
}
/** `count` alternating turns as transcript events; ids and times follow the index. */
function turns(count: number, userData: Record<string, unknown> = {}, from = 0): TranscriptEvent[] {
  return Array.from({ length: count }, (_, offset) => {
    const index = from + offset;
    const role = index % 2 ? "assistant" : "user";
    return {
      id: `turn-${index}`,
      type: "message" as const,
      timestamp: 1_000 + index,
      turnNumber: 0,
      data: { role, content: `turn ${index}`, ...(role === "user" ? userData : {}) },
    };
  });
}
/** Names of the memories that maintenance persisted for the fixture project. */
function savedMemories() {
  return new MemoryManager({ baseDir: directory, projectDir: directory, scope: "dream" })
    .loadAll()
    .map((memory) => memory.name);
}
const answer = JSON.stringify([
  {
    type: "project",
    scope: "project",
    name: "latest verified outcome",
    description: "keep source scope",
    content: "the outcome this maintenance run extracted",
  },
]);

test("follow current never resolves the unrelated default API; explicit extraction overrides aux", () => {
  const config = settings();
  expect(resolveExternalMemoryModel(config)).toEqual({ kind: "none" });
  config.defaults!.auxText = "aux";
  expect(resolveExternalMemoryModel(config)).toMatchObject({
    kind: "api",
    config: { model: "fixture-aux" },
  });
  config.memories!.extractionModel = "extract";
  expect(resolveExternalMemoryModel(config)).toMatchObject({
    kind: "api",
    config: { model: "fixture-extract" },
  });
  config.memories!.extractionModel = "missing";
  expect(() => resolveExternalMemoryModel(config)).toThrow("unavailable");
});

test("Codex can use an explicit API auxiliary connection with tools disabled", async () => {
  const config = settings();
  config.defaults!.auxText = "aux";
  const received: unknown[] = [];
  const errors: unknown[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    storageDir: storage,
    readSettings: () => config,
    createClient: (async (selected) => {
      expect(selected.model).toBe("fixture-aux");
      return {
        createMessage: async (request: unknown) => {
          received.push(request);
          return { text: answer, toolCalls: [] };
        },
      };
    }) as any,
    onError: (_snapshot, error) => errors.push(error),
  });
  jobs.push(memory);
  memory.schedule(snapshot({ kind: "codex" }));
  await memory.idle("memory-session");
  expect(errors).toEqual([]);
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ tools: [], maxTokens: 3072 });
  expect(savedMemories()).toEqual(["latest verified outcome"]);
});

test("API memory calls send core's segmented, cacheable request in an external scope", async () => {
  const config = settings();
  config.defaults!.auxText = "aux";
  config.memories = { autoExtract: true };
  type Request = {
    messages: Array<{ role: string; content: string }>;
    promptCache?: { scopeId: string; stablePrefixMessageCount?: number };
  };
  const received: Request[] = [];
  const errors: unknown[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    storageDir: storage,
    readSettings: () => config,
    createClient: (async () => ({
      getPromptCacheConfigIdentity: () => ({ cacheStrategy: "anthropic-explicit" }),
      createMessage: async (request: Request) => {
        received.push(request);
        return { text: "[]", toolCalls: [] };
      },
    })) as any,
    onError: (_snapshot, error) => errors.push(error),
  });
  jobs.push(memory);
  memory.schedule(snapshot({ kind: "codex" }));
  await memory.idle("memory-session");
  expect(errors).toEqual([]);
  const scopes = received.map((request) => request.promptCache?.scopeId);
  // One request per maintenance run: extraction, under the transcript-first scope.
  expect(scopes).toEqual([
    `memory-session:aux:${EXTERNAL_MEMORY_CACHE_PURPOSE_PREFIX}session-transcript`,
  ]);
  // Never the main conversation's scope, nor core's own memory scopes.
  expect(scopes).not.toContain("memory-session");
  expect(scopes).not.toContain("memory-session:aux:session-transcript");
  const extraction = received[0]!;
  expect(extraction.messages.length).toBeGreaterThan(1);
  expect(extraction.messages.every((message) => message.role === "user")).toBe(true);
  expect(extraction.promptCache!.stablePrefixMessageCount).toBe(extraction.messages.length - 1);
  // The cacheable segments retain both ends of the selected conversation.
  const joined = extraction.messages.map((message) => message.content).join("");
  expect(joined).toContain("turn 0");
  expect(joined).toContain("turn 7");
});

test("without explicit cache markers the API call keeps one complete user message", async () => {
  const config = settings();
  config.defaults!.auxText = "aux";
  const received: Array<{ messages: unknown[]; promptCache?: { scopeId: string } }> = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    storageDir: storage,
    readSettings: () => config,
    createClient: (async () => ({
      createMessage: async (request: (typeof received)[number]) => {
        received.push(request);
        return { text: answer, toolCalls: [] };
      },
    })) as any,
    onError() {},
  });
  jobs.push(memory);
  memory.schedule(snapshot({ kind: "codex" }));
  await memory.idle("memory-session");
  expect(received).toHaveLength(1);
  expect(received[0]!.messages).toHaveLength(1);
  expect(received[0]!.promptCache?.scopeId).toBe(
    `memory-session:aux:${EXTERNAL_MEMORY_CACHE_PURPOSE_PREFIX}session-transcript`,
  );
});

test.each(["length", "max_tokens"])(
  "incomplete API output (%s) leaves the cursor and store unchanged",
  async (stopReason) => {
    const config = settings();
    config.defaults!.auxText = "aux";
    const memory = new ExternalRuntimeMemory({
      closureIdleMs: 0,
      storageDir: storage,
      readSettings: () => config,
      createClient: (async () => ({
        createMessage: async () => ({ text: answer, toolCalls: [], stopReason }),
      })) as any,
      onError() {},
    });
    jobs.push(memory);
    memory.schedule(snapshot());
    await memory.idle("memory-session");
    expect(savedMemories()).toEqual([]);
    expect(
      new SessionManager(storage).readSessionState("memory-session")?.memoryCursor,
    ).toBeUndefined();
  },
);

test("a model-setting change during inference prevents a late memory write", async () => {
  const config = settings();
  config.defaults!.auxText = "aux";
  let calls = 0;
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    storageDir: storage,
    readSettings: () => config,
    createClient: (async () => ({
      createMessage: async () => {
        calls++;
        config.defaults!.auxText = "extract";
        return { text: answer, toolCalls: [] };
      },
    })) as any,
    onError() {},
  });
  jobs.push(memory);
  memory.schedule(snapshot());
  await memory.idle("memory-session");
  expect(calls).toBe(1);
  expect(savedMemories()).toEqual([]);
});

test("superseded jobs release the queue even when old transport ignores abort", async () => {
  let release!: () => void;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => (started = resolve));
  let oldGuard!: () => void;
  const runs: string[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    run: async (input, _signal, guard) => {
      runs.push(input.runId);
      if (input.runId === "old") {
        oldGuard = guard;
        started();
        await new Promise<void>((resolve) => (release = resolve));
      }
      guard();
    },
  });
  jobs.push(memory);
  const input = snapshot({ runId: "old" });
  memory.schedule(input);
  await firstStarted;
  memory.schedule({ ...input, runId: "discarded" });
  memory.schedule({ ...input, runId: "latest" });
  await memory.idle(input.sessionId);
  expect(runs).toEqual(["old", "latest"]);
  expect(() => oldGuard()).toThrow();
  release();
  await Promise.resolve();
});

test("dispose cancels pending maintenance without waiting for a wedged provider", async () => {
  let started!: () => void;
  const pending = new Promise<void>((resolve) => (started = resolve));
  let release!: () => void;
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    run: async () => {
      started();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    },
  });
  jobs.push(memory);
  memory.schedule(snapshot());
  await pending;
  await memory.dispose();
  release();
});

test("dispose waits for abort-driven child cleanup before the host exits", async () => {
  let started!: () => void;
  const pending = new Promise<void>((resolve) => (started = resolve));
  let cleaned = false;
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    run: async (_snapshot, signal) => {
      started();
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            setTimeout(() => {
              cleaned = true;
              resolve();
            }, 10);
          },
          { once: true },
        ),
      );
    },
  });
  jobs.push(memory);
  memory.schedule(snapshot());
  await pending;
  await memory.dispose();
  expect(cleaned).toBe(true);
});

test("consecutive turns collapse into one run after the session goes quiet", async () => {
  const runs: string[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 30,
    run: async (input) => {
      runs.push(input.runId);
    },
  });
  jobs.push(memory);
  memory.schedule(snapshot({ runId: "turn-1" }));
  await wait(5);
  memory.schedule(snapshot({ runId: "turn-2" }));
  await wait(5);
  memory.schedule(snapshot({ runId: "turn-3" }));
  expect(runs).toEqual([]);
  await wait(60);
  await memory.idle("memory-session");
  expect(runs).toEqual(["turn-3"]);
});

test("a new turn starting cancels the waiting snapshot", async () => {
  const runs: string[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 20,
    run: async (input) => {
      runs.push(input.runId);
    },
  });
  jobs.push(memory);
  memory.schedule(snapshot({ runId: "stale" }));
  memory.cancel("memory-session");
  await wait(40);
  expect(runs).toEqual([]);
});

test("dispose drops waiting snapshots", async () => {
  const runs: string[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 20,
    run: async (input) => {
      runs.push(input.runId);
    },
  });
  memory.schedule(snapshot({ runId: "never" }));
  await memory.dispose();
  await wait(40);
  expect(runs).toEqual([]);
});

function closureFixture(respond: () => string = () => "[]") {
  const config = settings();
  config.defaults!.auxText = "aux";
  const requests: string[] = [];
  const errors: unknown[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    storageDir: storage,
    readSettings: () => config,
    createClient: (async () => ({
      createMessage: async (request: { messages: Array<{ content: string }> }) => {
        requests.push(request.messages.map((message) => message.content).join(""));
        return { text: respond(), toolCalls: [] };
      },
    })) as any,
    onError: (_snapshot, error) => errors.push(error),
  });
  jobs.push(memory);
  const cursor = () => new SessionManager(storage).readSessionState("memory-session")?.memoryCursor;
  return { memory, requests, errors, cursor };
}

test.each(["claude-code", "codex"] as const)(
  "segment closure never borrows a %s session's own model: without a selected model nothing runs",
  async (kind) => {
    let calls = 0;
    const errors: unknown[] = [];
    const memory = new ExternalRuntimeMemory({
      closureIdleMs: 0,
      storageDir: storage,
      readSettings: settings,
      createClient: async () => {
        calls++;
        throw new Error("unexpected API");
      },
      onError: (_snapshot, error) => errors.push(error),
    });
    jobs.push(memory);
    memory.schedule(snapshot({ kind }));
    await memory.idle("memory-session");
    expect(calls).toBe(0);
    // Not a failure: there is nothing to retry until a model is selected.
    expect(errors).toEqual([]);
    expect(savedMemories()).toEqual([]);
    expect(
      new SessionManager(storage).readSessionState("memory-session")!.memoryCursor,
    ).toBeUndefined();
  },
);

test("segment closure reads only what follows the cursor and records how far it read", async () => {
  const fixture = closureFixture();
  fixture.memory.schedule(snapshot({ kind: "codex" }));
  await fixture.memory.idle("memory-session");
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests).toHaveLength(1);
  expect(fixture.requests[0]).toContain("[user]: turn 0");
  expect(fixture.cursor()).toMatchObject({ v: 1, eventId: "turn-7", at: 1_007 });

  fixture.memory.schedule(
    snapshot({ kind: "codex", runId: "next-run", events: [...turns(8), ...turns(2, {}, 8)] }),
  );
  await fixture.memory.idle("memory-session");
  expect(fixture.requests).toHaveLength(2);
  const later = fixture.requests[1]!;
  expect(later).toContain("[user]: turn 8");
  expect(later).toContain("[assistant]: turn 9");
  expect(later).toContain("[context]: Earlier messages, already covered by a previous pass.");
  expect(later).not.toContain("[user]: turn 0");
  expect(later).not.toContain("[user]: turn 6");
  expect(fixture.cursor()!.eventId).toBe("turn-9");
});

test("segment closure skips a stretch that only holds injected turns", async () => {
  const fixture = closureFixture();
  fixture.memory.schedule(snapshot({ kind: "codex", events: turns(12, { injected: true }) }));
  await fixture.memory.idle("memory-session");
  expect(fixture.errors).toEqual([]);
  expect(fixture.requests).toHaveLength(0);
  expect(fixture.cursor()).toBeUndefined();
});

test("segment closure keeps the cursor when the request fails", async () => {
  const fixture = closureFixture(() => {
    throw new Error("model unavailable");
  });
  fixture.memory.schedule(snapshot({ kind: "codex" }));
  await fixture.memory.idle("memory-session");
  expect(fixture.requests).toHaveLength(1);
  expect(fixture.cursor()).toBeUndefined();
});

test("segment closure waits for the session to go quiet, whatever the transcript length", async () => {
  const runs: string[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 30,
    run: async (input) => {
      runs.push(input.runId);
    },
  });
  jobs.push(memory);
  // Two turns: far below the old eight-message floor, which a closure checks itself.
  memory.schedule(snapshot({ runId: "first", events: turns(2) }));
  await wait(10);
  memory.schedule(snapshot({ runId: "second", events: turns(4) }));
  await wait(10);
  expect(runs).toEqual([]);
  await wait(60);
  await memory.idle("memory-session");
  expect(runs).toEqual(["second"]);
});

test("an external session consolidates when due, after its transcript is settled", async () => {
  const config = settings();
  config.defaults!.auxText = "aux";
  writeFileSync(
    join(directory, "auto-dream-state.json"),
    JSON.stringify({ lastDreamAt: null, sessionsSinceLastDream: 5 }),
  );
  const store = new MemoryManager({ baseDir: directory, projectDir: directory, scope: "dream" });
  store.save({
    type: "project",
    name: "old",
    description: "old",
    content: "old",
    origin: "auto",
    createdAt: "2020-01-01T00:00:00Z",
    useCount: 1,
  });
  const cursors: unknown[] = [];
  const errors: unknown[] = [];
  const memory = new ExternalRuntimeMemory({
    closureIdleMs: 0,
    storageDir: storage,
    readSettings: () => config,
    createClient: (async () => ({
      createMessage: async (request: { tools: unknown[] }) => {
        if (!request.tools.length) return { text: "[]", toolCalls: [], stopReason: "stop" };
        cursors.push(new SessionManager(storage).readSessionState("memory-session")?.memoryCursor);
        return cursors.length === 1
          ? {
              text: "",
              stopReason: "tool_calls",
              toolCalls: [
                {
                  id: "1",
                  toolName: "MemoryDelete",
                  args: { scope: "dream", location: "project", name: "old" },
                },
              ],
            }
          : { text: "Removed one stale entry.", toolCalls: [], stopReason: "stop" };
      },
    })) as any,
    onError: (_snapshot, error) => errors.push(error),
  });
  jobs.push(memory);
  memory.schedule(snapshot({ kind: "codex" }));
  await memory.idle("memory-session");
  expect(errors).toEqual([]);
  expect(cursors).toHaveLength(2);
  expect(cursors[0]).toMatchObject({ eventId: "turn-7" });
  expect(savedMemories()).toEqual([]);
  expect(JSON.parse(readFileSync(join(directory, "auto-dream-state.json"), "utf8"))).toMatchObject({
    sessionsSinceLastDream: 0,
    lastDreamAt: expect.any(String),
  });
});
