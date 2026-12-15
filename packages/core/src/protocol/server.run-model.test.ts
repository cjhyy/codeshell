import { createFakeEngine } from "../testing/create-fake-engine.js";
import { runAcceptance } from "./server-run-controls.js";
import { resolveConfiguredTextModel } from "../engine/configured-text-model.js";
import { describe, expect, it } from "bun:test";
import { AgentServer } from "./server.js";
import { AgentClient } from "./client.js";
import { createInProcessTransport } from "./transport.js";
import type { ChatSession } from "./chat-session.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import type { EngineConfigSlice } from "./chat-session-manager.js";
import { ErrorCodes } from "./types.js";
import type { EngineResult } from "../engine/engine.js";
import { Engine as ActualEngine } from "../engine/engine.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import type { CreateMessageOptions } from "../llm/types.js";
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function makeTransport() {
  const sent: any[] = [];
  let onMsg: (msg: unknown) => void = () => {};
  return {
    sent,
    deliver: (msg: unknown) => onMsg(msg),
    transport: {
      send: (m: unknown) => sent.push(m),
      onMessage: (cb: (msg: unknown) => void) => {
        onMsg = cb;
      },
      close: () => {},
    } as any,
  };
}

function makeEngine(opts: { failSwitch?: boolean } = {}) {
  const calls: string[] = [];
  const engine = createFakeEngine({
    // Preserve the optional-capability fallbacks exercised by this fixture.
    dispose: undefined,
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,

    isHeadless: () => true,
    switchModel(key: string) {
      calls.push(`switch:${key}`);
      if (opts.failSwitch) throw new Error(`Model not found: ${key}`);
      return { key, model: key } as never;
    },
    resetSessionUsage(sessionId: string) {
      calls.push(`reset:${sessionId}`);
    },
    async run(): Promise<EngineResult> {
      calls.push("run");
      return {
        text: "ok",
        reason: "completed",
        sessionId: "sess-1",
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  });
  return { engine, calls };
}

describe("agent/run model", () => {
  it("binds configured claim ACKs to the original RPC, Session, root producer and input", () => {
    const sent: unknown[] = [];
    const gate = runAcceptance(
      {
        sessionId: "owned-session",
        task: "owned",
        clientMessageId: "input",
        configuredModel: { id: "owned", expectedFingerprint: "a".repeat(64) },
      },
      "rpc-owned",
      (frame) => sent.push(frame),
    );
    gate.queued();
    const event = {
      type: "session_started" as const,
      sessionId: "owned-session",
      clientMessageId: "input",
      runId: "run-owned",
    };
    for (const changed of [
      { sessionId: "other" },
      { clientMessageId: "old" },
      { agentId: "child" },
      { runId: undefined },
    ])
      gate.observe({ ...event, ...changed });
    expect(sent).toEqual([]);
    gate.observe(event);
    gate.observe(event);
    expect(sent).toEqual([{ requestId: "rpc-owned", sessionId: "owned-session" }]);
    const closed = runAcceptance(
      {
        sessionId: "owned-session",
        task: "owned",
        clientMessageId: "input",
        configuredModel: { id: "owned", expectedFingerprint: "a".repeat(64) },
      },
      "late",
      (frame) => sent.push(frame),
    );
    closed.close();
    closed.observe(event);
    expect(sent).toHaveLength(1);
  });

  it("acknowledges a configured intent only after its actual claim and returns duplicate receipts without replay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "configured-ack-"));
    mkdirSync(join(dir, ".code-shell"));
    writeFileSync(
      join(dir, ".code-shell", "settings.json"),
      JSON.stringify({
        modelConnections: [
          {
            id: "owned-ack",
            catalogId: "ollama",
            tag: "text",
            model: "owned-custom",
            baseUrl: "http://owned-ack.invalid/v1",
          },
        ],
      }),
    );
    let calls = 0,
      providerFails = false;
    const engine = new ActualEngine({
      llm: { provider: "openai", model: "seed" },
      cwd: dir,
      sessionStorageDir: join(dir, "sessions"),
      settingsScope: "isolated",
      headless: true,
      enabledBuiltinTools: [],
      maxTurns: 2,
      clientDefaults: {
        retryMaxAttempts: 1,
        fetch: async (input) => {
          expect(String(input)).toBe("http://owned-ack.invalid/v1/chat/completions");
          calls++;
          if (providerFails) throw new Error("owned provider failure");
          return new Response(
            'data: {"choices":[{"index":0,"delta":{"content":"owned answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        },
      },
    });
    (engine as any).hooks.clear();
    const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
    const t = makeTransport(),
      acceptedStates: any[] = [];
    t.transport.send = (frame: any) => {
      t.sent.push(frame);
      if (frame.method === "agent/runAccepted") {
        const file = join(dir, "sessions", "configured-ack", "state.json");
        acceptedStates.push(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
      }
    };
    new AgentServer({ transport: t.transport, chatManager: manager });
    const send = async (
      id: number,
      clientMessageId: string,
      expectedFingerprint: string,
      connectionId = "owned-ack",
    ) => {
      t.deliver({
        jsonrpc: "2.0",
        id,
        method: "agent/run",
        params: {
          sessionId: "configured-ack",
          task: "owned request",
          clientMessageId,
          configuredModel: { id: connectionId, expectedFingerprint },
        },
      });
      for (let i = 0; i < 1000 && !t.sent.some((frame) => frame.id === id); i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      const frame = t.sent.find((frame) => frame.id === id);
      expect(frame).toBeDefined();
      return frame;
    };
    try {
      expect((await send(800, "stale", "0".repeat(64))).error?.message).toContain("changed");
      expect(acceptedStates).toEqual([]);
      expect(calls).toBe(0);
      expect(existsSync(join(dir, "sessions", "configured-ack", "state.json"))).toBe(false);
      const fingerprint = resolveConfiguredTextModel(dir, "owned-ack").fingerprint;
      expect((await send(801, "accepted", fingerprint)).result?.reason).toBe("completed");
      expect(acceptedStates).toHaveLength(1);
      expect(acceptedStates[0]).toMatchObject({
        clientMessageId: "accepted",
        model: "owned-custom",
        provider: "openai",
        modelConnectionId: "owned-ack",
      });
      const count = calls;
      expect((await send(802, "accepted", "0".repeat(64), "deleted")).result?.reason).toBe(
        "completed",
      );
      expect(calls).toBe(count);
      expect(acceptedStates).toHaveLength(1);
      providerFails = true;
      expect((await send(803, "provider-failed-after-claim", fingerprint)).result?.reason).toBe(
        "model_error",
      );
      expect(acceptedStates).toHaveLength(2);
      expect(acceptedStates[1]?.clientMessageId).toBe("provider-failed-after-claim");
      expect(calls).toBeGreaterThan(count);
    } finally {
      await manager.closeAllAsync();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists the actual per-run model on first use and after a later native switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "native-model-metadata-"));
    const provider = "owned-native-model-metadata";
    const calls: string[] = [];
    class OwnedClient extends LLMClientBase {
      protected initClient() {}
      async createMessage(options: CreateMessageOptions) {
        if (options.requestVisible !== false) calls.push(this.model);
        const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
        this.recordUsage(usage, options);
        return { text: "owned response", toolCalls: [], stopReason: "stop" as const, usage };
      }
    }
    registerProvider(provider, OwnedClient);
    const engine = new ActualEngine({
      llm: { provider, model: "initial" },
      cwd: dir,
      sessionStorageDir: join(dir, "sessions"),
      settingsScope: "isolated",
      headless: true,
      enabledBuiltinTools: [],
      maxTurns: 2,
    });
    (engine as any).hooks.clear();
    for (const model of ["custom-alpha", "custom-beta"])
      engine.getModelPool().register({ key: model, provider, model });
    const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager: manager });
    try {
      for (const [index, model] of ["custom-alpha", "custom-beta"].entries()) {
        const id = 700 + index;
        t.deliver({
          jsonrpc: "2.0",
          id,
          method: "agent/run",
          params: {
            sessionId: "native-metadata",
            cwd: dir,
            task: "owned input",
            clientMessageId: `input-${index}`,
            model,
            permissionMode: "default",
          },
        });
        const deadline = Date.now() + 5000;
        while (!t.sent.some((item) => item.id === id) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(t.sent.find((item) => item.id === id)?.result?.reason).toBe("completed");
        expect(calls.at(-1)).toBe(model);
        const state = JSON.parse(
          readFileSync(join(dir, "sessions", "native-metadata", "state.json"), "utf8"),
        );
        expect(state).toMatchObject({ sessionId: "native-metadata", model, provider });
      }
      expect(calls).toEqual(["custom-alpha", "custom-beta"]);
      for (const [id, model, clientMessageId] of [
        [702, "missing", "rejected"],
        [703, "custom-alpha", "input-0"],
      ] as const) {
        t.deliver({
          jsonrpc: "2.0",
          id,
          method: "agent/run",
          params: {
            sessionId: "native-metadata",
            cwd: dir,
            task: "owned input",
            clientMessageId,
            model,
          },
        });
        const deadline = Date.now() + 5000;
        while (!t.sent.some((item) => item.id === id) && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(t.sent.find((item) => item.id === id)).toBeDefined();
        if (model === "missing") expect(t.sent.find((item) => item.id === id)?.error).toBeDefined();
        else expect(t.sent.find((item) => item.id === id)?.result?.reason).toBe("completed");
        const state = JSON.parse(
          readFileSync(join(dir, "sessions", "native-metadata", "state.json"), "utf8"),
        );
        expect(state.model).toBe("custom-beta");
        expect(state.provider).toBe(provider);
        expect(calls).toEqual(["custom-alpha", "custom-beta"]);
      }
    } finally {
      await manager.closeAllAsync();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("rejects mixed or busy configured intents and passes each admitted immutable proof to its run", async () => {
    const { engine, calls } = makeEngine();
    const seen: unknown[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.run = async (_task, opts) => {
      seen.push(opts?.configuredModel);
      await held;
      return {
        text: "owned",
        reason: "completed",
        sessionId: "configured-protocol",
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    };
    const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager: manager });
    const configuredModel = { id: "owned", expectedFingerprint: "a".repeat(64) };
    const params = { sessionId: "configured-protocol", task: "owned", configuredModel };
    const wait = async (predicate: () => boolean) => {
      for (let i = 0; i < 100 && !predicate(); i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(predicate()).toBe(true);
    };
    try {
      t.deliver({
        jsonrpc: "2.0",
        id: 1,
        method: "agent/run",
        params: { ...params, model: "pool-key" },
      });
      await wait(() => t.sent.some((item) => item.id === 1));
      expect(t.sent.find((item) => item.id === 1)?.error?.message).toContain("exclusive");
      expect(calls).toEqual([]);
      t.deliver({ jsonrpc: "2.0", id: 2, method: "agent/run", params });
      await wait(() => seen.length === 1);
      configuredModel.id = "mutated-after-queue";
      t.deliver({
        jsonrpc: "2.0",
        id: 3,
        method: "agent/run",
        params: {
          ...params,
          configuredModel: { id: "other", expectedFingerprint: "b".repeat(64) },
        },
      });
      await wait(() => t.sent.some((item) => item.id === 3));
      expect(t.sent.find((item) => item.id === 3)?.error?.message).toContain("cannot be queued");
      expect(seen).toEqual([{ id: "owned", expectedFingerprint: "a".repeat(64) }]);
      release();
      await wait(() => t.sent.some((item) => item.id === 2));
      expect(t.sent.find((item) => item.id === 2)?.result?.reason).toBe("completed");
      expect(calls).toEqual([]);
    } finally {
      release();
      await manager.closeAllAsync();
    }
  });
  it("uses the general preset for a fresh isolated Task instead of inheriting coding", async () => {
    const { engine } = makeEngine();
    let createdWith: EngineConfigSlice | undefined;
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: (slice) => {
        createdWith = slice;
        return engine;
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 0,
      method: "agent/run",
      params: {
        sessionId: "panel-task-1",
        task: "initialize",
        behaviorMode: "isolatedTask",
        ephemeral: true,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(createdWith?.preset).toBe("general");
    expect(t.sent.find((message) => message.id === 0)?.result?.text).toBe("ok");
  });

  it("applies the requested model before the first turn starts", async () => {
    const { engine, calls } = makeEngine();
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: "agent/run",
      params: { sessionId: "sess-1", task: "hello", model: "openrouter" },
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(calls).toEqual(["switch:openrouter", "reset:sess-1", "run"]);
    expect(t.sent.find((m) => m.id === 1)?.result?.text).toBe("ok");
  });

  it("rejects an unknown model without starting the turn", async () => {
    const { engine, calls } = makeEngine({ failSwitch: true });
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 2,
      method: "agent/run",
      params: { sessionId: "sess-1", task: "hello", model: "missing" },
    });
    await new Promise((r) => setTimeout(r, 10));

    const err = t.sent.find((m) => m.id === 2)?.error;
    expect(err?.code).toBe(ErrorCodes.InvalidParams);
    expect(err?.message).toBe("Model not found: missing");
    expect(calls).toEqual(["switch:missing"]);
  });

  it("forwards host-injected completion turns without rendering a user bubble", async () => {
    let injected: boolean | undefined;
    const engine = createFakeEngine({
      // Preserve the optional-capability fallbacks exercised by this fixture.
      getSessionManager: undefined,

      isHeadless: () => true,
      async run(_task: string, options: { injected?: boolean }): Promise<EngineResult> {
        injected = options.injected;
        return {
          text: "completion delivered",
          reason: "completed",
          sessionId: "pet-one",
          turnCount: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    });
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 3,
      method: "agent/run",
      params: {
        sessionId: "pet-one",
        task: "<system-reminder>report completion</system-reminder>",
        injected: true,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(injected).toBe(true);
    expect(t.sent.find((message) => message.id === 3)?.result?.text).toBe("completion delivered");
  });

  it("shows displayText in the session while keeping the full task for the model", async () => {
    let receivedTask: string | undefined;
    let receivedDisplayText: string | undefined;
    const engine = createFakeEngine({
      // Preserve the optional-capability fallbacks exercised by this fixture.
      getSessionManager: undefined,

      isHeadless: () => true,
      async run(task, options): Promise<EngineResult> {
        receivedTask = task;
        receivedDisplayText = options?.displayText;
        options?.onStream?.({
          type: "session_started",
          sessionId: "panel-session",
          runId: "fixture-run",
          clientMessageId: options.clientMessageId,
        });
        return {
          text: "design updated",
          reason: "completed",
          sessionId: "panel-session",
          turnCount: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    });
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 4,
      method: "agent/run",
      params: {
        sessionId: "panel-session",
        task: 'INTERNAL PANEL CONTEXT\n{"selection":["hero-title"]}',
        displayText: "【Design Studio】 把标题改得更醒目",
        clientMessageId: "panel:design-studio:1",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(receivedTask).toBe('INTERNAL PANEL CONTEXT\n{"selection":["hero-title"]}');
    expect(receivedDisplayText).toBe("【Design Studio】 把标题改得更醒目");
    expect(
      t.sent.find(
        (message) =>
          message.method === "agent/streamEvent" &&
          message.params?.event?.type === "session_user_message",
      )?.params,
    ).toEqual({
      sessionId: "panel-session",
      requestId: 4,
      event: {
        type: "session_user_message",
        text: "【Design Studio】 把标题改得更醒目",
        clientMessageId: "panel:design-studio:1",
      },
    });
    expect(t.sent.find((message) => message.id === 4)?.result?.text).toBe("design updated");
  });

  it("rejects an empty displayText before starting a turn", async () => {
    const { engine, calls } = makeEngine();
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 5,
      method: "agent/run",
      params: {
        sessionId: "panel-session",
        task: "valid internal prompt",
        displayText: "   ",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(t.sent.find((message) => message.id === 5)?.error).toMatchObject({
      code: ErrorCodes.InvalidParams,
      message: "displayText must be a non-empty string up to 20000 characters",
    });
    expect(calls).toEqual([]);
  });
});

for (const source of ["user", "injected", "automation", "forged"] as const)
  it(`agent/run ${source} preserves the correct Stop boundary`, async () => {
    const { engine, calls } = makeEngine();
    const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
    const t = makeTransport();
    const server = new AgentServer({ transport: t.transport, chatManager: manager });
    try {
      const session = await manager.getOrCreate("sess-1", {});
      session.cancel();
      t.deliver({
        jsonrpc: "2.0",
        id: 900,
        method: "agent/run",
        params: {
          sessionId: "sess-1",
          task: "input",
          ...(source === "injected" ? { injected: true } : {}),
          ...(source === "automation" ? { trigger: "host_message" } : {}),
          ...(source === "forged" ? { trigger: "user" } : {}),
        },
      });
      const deadline = Date.now() + 5000;
      while (!t.sent.some((frame) => frame.id === 900) && Date.now() < deadline) await Bun.sleep(5);
      if (source === "forged") {
        expect(t.sent.find((frame) => frame.id === 900)?.error?.code).toBe(
          ErrorCodes.InvalidParams,
        );
        expect(calls).toEqual([]);
      } else expect(t.sent.find((frame) => frame.id === 900)?.result?.reason).toBe("completed");
      expect(session.wasCancelledSinceLastTurn()).toBe(source !== "user");
    } finally {
      await server.close();
      await manager.closeAllAsync();
    }
  });

/**
 * Per-run model and effort are bound to each queued agent/run. The real
 * Engine.switchModel/effort validator runs against a synthetic catalog; the
 * client, server, ChatSessionManager and ChatSession are product code.
 * Ordering uses latches only: a held run, and an admission count observed at
 * ChatSession.enqueueTurn.
 */
describe("agent/run queued per-run model selection", () => {
  type Outcome = string | { code?: number; message: string };
  function harness() {
    const catalog: Record<string, string> = { before: "gpt-5", gpt5: "gpt-5", gpt4o: "gpt-4o" };
    const context: any = {
      resolveModelEntry: (key: string) => (catalog[key] ? { key, model: catalog[key] } : undefined),
      configuredModels: { clear() {} },
      modelPool: {
        list: () => Object.keys(catalog).map((key) => ({ key })),
        toLLMConfig: (entry: { key: string; model: string }) => ({
          modelKey: entry.key,
          model: entry.model,
          provider: "openai",
          providerKind: "openai",
        }),
      },
      config: { llm: { modelKey: "before", model: "gpt-5", provider: "openai" } },
    };
    const calls: Array<[string, string, string | null]> = [];
    const refused: string[] = [];
    const holds = new Map<string, PromiseWithResolvers<void>>();
    const started = new Map<string, PromiseWithResolvers<void>>();
    const latch = (map: Map<string, PromiseWithResolvers<void>>, task: string) => {
      if (!map.has(task)) map.set(task, Promise.withResolvers<void>());
      return map.get(task)!;
    };
    const engine = createFakeEngine({
      dispose: undefined,
      getSessionManager: undefined,
      prepareSessionCloseFinalization: undefined,
      getComposition: undefined,
      isHeadless: () => false,
      resolveModelEntry: context.resolveModelEntry,
      resetSessionUsage() {},
      switchModel(key: string, opts?: { persist?: boolean; effort?: string }) {
        if (opts?.persist !== false) throw new Error("a session switch must not persist");
        try {
          return ActualEngine.prototype.switchModel.call(context, key, opts);
        } catch (error) {
          refused.push(`${key}/${opts?.effort ?? "-"}`);
          throw error;
        }
      },
      async run(task: string, opts?: { signal?: AbortSignal }): Promise<EngineResult> {
        calls.push([
          task,
          context.config.llm.modelKey,
          context.config.llm.reasoning?.effort ?? null,
        ]);
        latch(started, task).resolve();
        if (task.startsWith("hold")) {
          const aborted = new Promise<never>((_, reject) =>
            opts?.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            ),
          );
          await Promise.race([latch(holds, task).promise, aborted]);
        }
        return {
          text: "simulated",
          reason: "completed",
          sessionId: "work",
          turnCount: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    });
    const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
    const [clientSide, serverSide] = createInProcessTransport();
    const server = new AgentServer({ transport: serverSide, chatManager: manager });
    const client = new AgentClient({ transport: clientSide });
    let admitted = 0;
    const admissionWaiters: Array<{ count: number; resolve: () => void }> = [];
    const observeAdmissions = (session: ChatSession) => {
      const enqueue = session.enqueueTurn.bind(session);
      session.enqueueTurn = (...args) => {
        const turn = enqueue(...args);
        admitted++;
        for (const waiter of admissionWaiters.filter((item) => item.count <= admitted))
          waiter.resolve();
        return turn;
      };
    };
    return {
      context,
      calls,
      refused,
      manager,
      client,
      session: () => manager.get("work")!,
      started: (task: string) => latch(started, task).promise,
      release: (task: string) => latch(holds, task).resolve(),
      /** Start a held run on an idle session, then observe later admissions. */
      async hold(task: string, extra: Record<string, unknown> = {}) {
        const outcome = this.run(task, extra);
        await this.started(task);
        observeAdmissions(manager.get("work")!);
        // Wrapped: returning the promise itself would await the held run.
        return { outcome };
      },
      admitted: (count: number) =>
        count <= admitted
          ? Promise.resolve()
          : new Promise<void>((resolve) => admissionWaiters.push({ count, resolve })),
      run: (task: string, extra: Record<string, unknown> = {}): Promise<Outcome> =>
        client.run({ sessionId: "work", task, ...extra }).then(
          (result) => result.reason,
          (error) => ({ code: error.code, message: String(error.message) }),
        ),
      async close() {
        for (const gate of holds.values()) gate.resolve();
        client.close();
        await server.close();
        await manager.closeAllAsync();
      },
    };
  }

  it("keeps each queued explicit effort for the same model", async () => {
    const h = harness();
    try {
      const { outcome: active } = await h.hold("hold");
      const follow = h.run("follow", { model: "gpt5", effort: "high" });
      const last = h.run("last", { model: "gpt5", effort: "low" });
      await h.admitted(2);
      expect(h.session().queueDepth()).toBe(2);
      expect(h.context.config.llm.modelKey).toBe("before");
      h.release("hold");
      expect(await Promise.all([active, follow, last])).toEqual([
        "completed",
        "completed",
        "completed",
      ]);
      expect(h.calls).toEqual([
        ["hold", "before", null],
        ["follow", "gpt5", "high"],
        ["last", "gpt5", "low"],
      ]);
    } finally {
      await h.close();
    }
  });

  it("binds different models per item and a model-only item does not inherit an earlier effort", async () => {
    const h = harness();
    try {
      const { outcome: active } = await h.hold("hold");
      const a = h.run("a", { model: "gpt5", effort: "high" });
      const b = h.run("b", { model: "gpt5" });
      const c = h.run("c", { model: "gpt4o" });
      await h.admitted(3);
      h.release("hold");
      expect(await Promise.all([active, a, b, c])).toEqual([
        "completed",
        "completed",
        "completed",
        "completed",
      ]);
      expect(h.calls).toEqual([
        ["hold", "before", null],
        ["a", "gpt5", "high"],
        ["b", "gpt5", null],
        ["c", "gpt4o", null],
      ]);
    } finally {
      await h.close();
    }
  });

  it("refuses an unsupported queued selection with -32602 and runs only the valid items in FIFO order", async () => {
    const h = harness();
    try {
      const { outcome: active } = await h.hold("hold");
      const bad = h.run("bad", { model: "gpt4o", effort: "high" });
      const plain1 = h.run("plain1");
      const good = h.run("good", { model: "gpt5", effort: "low" });
      const bad2 = h.run("bad2", { model: "gpt5", effort: "turbo" });
      const plain2 = h.run("plain2");
      await h.admitted(5);
      h.release("hold");
      const outcomes = await Promise.all([active, bad, plain1, good, bad2, plain2]);
      expect(outcomes[0]).toBe("completed");
      expect(outcomes[1]).toMatchObject({ code: ErrorCodes.InvalidParams });
      expect((outcomes[1] as { message: string }).message).toContain('"high"');
      expect((outcomes[1] as { message: string }).message).toContain("effort");
      expect(outcomes[4]).toMatchObject({ code: ErrorCodes.InvalidParams });
      expect((outcomes[4] as { message: string }).message).toContain('"turbo"');
      expect([outcomes[2], outcomes[3], outcomes[5]]).toEqual([
        "completed",
        "completed",
        "completed",
      ]);
      expect(h.refused).toEqual(["gpt4o/high", "gpt5/turbo"]);
      expect(h.calls).toEqual([
        ["hold", "before", null],
        ["plain1", "before", null],
        ["good", "gpt5", "low"],
        ["plain2", "gpt5", "low"],
      ]);
      expect(h.session().isBusy()).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("a withdrawn or session-cancelled selection never reaches a later run", async () => {
    const h = harness();
    try {
      const { outcome: active } = await h.hold("hold");
      const withdrawn = h.run("withdrawn", {
        model: "gpt4o",
        clientMessageId: "withdrawn-input",
        editableQueuedInput: { start: 0, end: "withdrawn".length },
      });
      const plain = h.run("plain");
      await h.admitted(2);
      const revision = h.session().queuedInputRevision("withdrawn-input")!;
      expect(h.session().changeQueuedInput("withdrawn-input", revision)).toBe(1);
      h.release("hold");
      expect(await Promise.all([active, plain])).toEqual(["completed", "completed"]);
      expect(await withdrawn).not.toBe("completed");

      const active2 = h.run("hold2");
      await h.started("hold2");
      const cancelled = h.run("cancelled", { model: "gpt5", effort: "high" });
      await h.admitted(3);
      await h.client.cancel("work");
      expect(await active2).toBe("aborted_streaming");
      expect(await cancelled).not.toBe("completed");
      expect(await h.run("after")).toBe("completed");
      expect(h.calls).toEqual([
        ["hold", "before", null],
        ["plain", "before", null],
        ["hold2", "before", null],
        ["after", "before", null],
      ]);
    } finally {
      await h.close();
    }
  });

  it("stopping only the active turn keeps the queued item's own selection", async () => {
    const h = harness();
    try {
      const { outcome: active } = await h.hold("hold", { clientMessageId: "held-input" });
      const next = h.run("next", { model: "gpt5", effort: "low" });
      await h.admitted(1);
      expect(h.session().cancelActiveTurn("held-input")).toBe(true);
      expect(await Promise.all([active, next])).toEqual(["aborted_streaming", "completed"]);
      expect(h.calls).toEqual([
        ["hold", "before", null],
        ["next", "gpt5", "low"],
      ]);
    } finally {
      await h.close();
    }
  });

  it("keeps idle validation immediate and a standalone switch deferred to the run boundary", async () => {
    const h = harness();
    try {
      expect(await h.run("idle-bad", { model: "gpt4o", effort: "high" })).toMatchObject({
        code: ErrorCodes.InvalidParams,
        message: expect.stringContaining("effort"),
      });
      expect(h.calls).toEqual([]);
      expect(await h.run("idle-good", { model: "gpt5", effort: "low" })).toBe("completed");

      const { outcome: active } = await h.hold("hold");
      await h.client.configure({ sessionId: "work", model: "gpt4o" });
      expect(h.context.config.llm.modelKey).toBe("gpt5");
      expect(await h.run("missing", { model: "missing" })).toMatchObject({
        code: ErrorCodes.InvalidParams,
        message: expect.stringContaining("Model not found: missing"),
      });
      const plain = h.run("plain");
      const explicit = h.run("explicit", { model: "gpt5", effort: "high" });
      await h.admitted(2);
      h.release("hold");
      expect(await Promise.all([active, plain, explicit])).toEqual([
        "completed",
        "completed",
        "completed",
      ]);
      expect(h.calls).toEqual([
        ["idle-good", "gpt5", "low"],
        ["hold", "gpt5", "low"],
        ["plain", "gpt4o", null],
        ["explicit", "gpt5", "high"],
      ]);
    } finally {
      await h.close();
    }
  });

  it("still refuses a configured model selection while the session is busy", async () => {
    const h = harness();
    try {
      const { outcome: active } = await h.hold("hold");
      expect(
        await h.run("configured", {
          configuredModel: { id: "owned", expectedFingerprint: "a".repeat(64) },
        }),
      ).toMatchObject({
        code: ErrorCodes.InvalidParams,
        message: expect.stringContaining("cannot be queued"),
      });
      h.release("hold");
      expect(await active).toBe("completed");
      expect(h.calls).toEqual([["hold", "before", null]]);
    } finally {
      await h.close();
    }
  });
});
