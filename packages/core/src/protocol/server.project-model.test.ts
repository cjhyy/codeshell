import { test, expect, afterAll } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const originalFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = originalFetch;
});
globalThis.fetch = async () => {
  throw Error("network forbidden in review");
};
const { Engine } = await import("../engine/engine.js");
const { EngineRuntime } = await import("../engine/runtime.js");
const { SettingsManager } = await import("../settings/manager.js");
const { ModelPool } = await import("../llm/model-pool.js");
const { ToolRegistry } = await import("../tool-system/registry.js");
const { MCPManager } = await import("../tool-system/mcp-manager.js");
const { ChatSessionManager } = await import("./chat-session-manager.js");
const { AgentServer } = await import("./server.js");
const { resolveConfiguredTextModel } = await import("../engine/configured-text-model.js");
test("model keys resolve the current project connection without changing the shared pool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "project-model-review-"));
  const a = join(dir, "a"),
    b = join(dir, "b");
  for (const [cwd, suffix] of [
    [a, "a"],
    [b, "b"],
  ]) {
    mkdirSync(join(cwd, ".code-shell"), { recursive: true });
    writeFileSync(
      join(cwd, ".code-shell/settings.json"),
      JSON.stringify({
        credentials: [{ id: "shared-key", catalogId: "openai", apiKey: "synthetic-" + suffix }],
        modelConnections: (cwd === a ? [suffix] : [suffix, "alternate"]).map((endpoint, index) => ({
          id: index ? "alternate" : "openai-1",
          catalogId: "openai",
          tag: "text",
          model: "gpt-4o-mini",
          baseUrl: "https://review-" + endpoint + ".invalid/v1",
          credentialId: "shared-key",
        })),
        defaults: { text: "openai-1" },
      }),
    );
  }
  const registry = new ToolRegistry({ builtinTools: [] });
  const runtime = new EngineRuntime({
    modelPool: new ModelPool(),
    toolRegistry: registry,
    settings: new SettingsManager(a, "full"),
    mcpPool: new MCPManager(registry),
    costTracker: {} as any,
    usageSessionsRoot: join(dir, "usage"),
  });
  runtime.reloadModelsFromSettings();
  const requests: any[] = [];
  const sessionId = "desktop-b";
  const desktopTask = "Respond to the desktop fixture";
  const state = () =>
    JSON.parse(readFileSync(join(dir, "sessions", sessionId, "state.json"), "utf8"));
  const claims: { clientMessageId: string; modelConnectionId: string; url: string }[] = [];
  const fetchFn = async (input: any, init: any) => {
    const url = String(input);
    if (
      ![
        "https://review-a.invalid/v1/chat/completions",
        "https://review-b.invalid/v1/chat/completions",
        "https://review-alternate.invalid/v1/chat/completions",
      ].includes(url)
    )
      throw Error("Unexpected network " + url);
    // A title or memory request can finish after the next turn has started.
    const { messages } = JSON.parse(init.body);
    if (messages.some((message: { content: unknown }) => message.content === desktopTask)) {
      const { clientMessageId, modelConnectionId } = state();
      claims.push({ clientMessageId, modelConnectionId, url });
    }
    requests.push({ url, key: new Headers(init?.headers).get("authorization") });
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"fixture ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const manager = new ChatSessionManager({
    runtime,
    engineFactory: (slice: any) =>
      new Engine({
        runtime,
        llm: runtime.modelPool.resolveLLMConfig()!,
        cwd: slice.cwd,
        headless: true,
        enabledBuiltinTools: [],
        sessionStorageDir: join(dir, "sessions"),
        clientDefaults: { fetch: fetchFn, retryMaxAttempts: 1 },
      }),
  });
  let receive: any;
  const sent: any[] = [];
  new AgentServer({
    transport: {
      send: (v: any) => sent.push(v),
      onMessage: (fn: any) => {
        receive = fn;
      },
      close() {},
    } as any,
    chatManager: manager,
  });
  const request = async (id: number, params: any, method = "agent/run") => {
    const task = params.sessionId === sessionId ? desktopTask : "Respond fixture ok";
    receive({
      jsonrpc: "2.0",
      id,
      method,
      params: method === "agent/run" ? { task, cwd: b, ...params } : params,
    });
    const end = Date.now() + 8000;
    while (!sent.some((v) => v.id === id)) {
      if (Date.now() > end) throw Error("timeout");
      await new Promise((r) => setTimeout(r, 5));
    }
    const response = sent.find((v) => v.id === id);
    if (response.error) throw Error(JSON.stringify(response.error));
    if (method === "agent/run") expect(response.result.reason).toBe("completed");
    return response.result;
  };
  try {
    await request(1, { sessionId, model: "openai-1", clientMessageId: "first" });
    expect(requests[0]).toEqual({
      url: "https://review-b.invalid/v1/chat/completions",
      key: "Bearer synthetic-b",
    });
    expect(state().modelConnectionId).toBe("openai-1");
    await request(2, {
      sessionId: "mobile-b",
      configuredModel: {
        id: "openai-1",
        expectedFingerprint: resolveConfiguredTextModel(b, "openai-1").fingerprint,
      },
    });
    expect(runtime.modelPool.get("openai-1")?.apiKey).toBe("synthetic-a");
    expect(requests.at(-1)).toEqual({
      url: "https://review-b.invalid/v1/chat/completions",
      key: "Bearer synthetic-b",
    });
    const ack = await request(3, { sessionId, model: "alternate" }, "agent/configure");
    expect(ack).toMatchObject({ ok: true, key: "alternate" });
    const alternate = "https://review-alternate.invalid/v1/chat/completions";
    for (const [id, clientMessageId] of [
      [4, "switched"],
      [5, "follow"],
    ] as const) {
      await request(id, { sessionId, clientMessageId });
      expect(state()).toMatchObject({ clientMessageId, modelConnectionId: "alternate" });
    }
    const count = claims.length;
    await request(6, { sessionId, model: "openai-1", clientMessageId: "first" });
    expect(claims).toHaveLength(count);
    expect(state()).toMatchObject({ clientMessageId: "follow", modelConnectionId: "alternate" });
    await manager.close(sessionId);
    await request(7, { sessionId, clientMessageId: "cold" });
    expect(state()).toMatchObject({ clientMessageId: "cold", modelConnectionId: "alternate" });
    // The queue ACK can precede admission. Inspect the claim at each actual request.
    expect(claims).toEqual([
      {
        clientMessageId: "first",
        modelConnectionId: "openai-1",
        url: "https://review-b.invalid/v1/chat/completions",
      },
      ...["switched", "follow", "cold"].map((clientMessageId) => ({
        clientMessageId,
        modelConnectionId: "alternate",
        url: alternate,
      })),
    ]);
    expect(runtime.modelPool.get()?.key).toBe("openai-1");
    expect(new SettingsManager(b).get().defaults?.text).toBe("openai-1");
  } finally {
    await manager.close("desktop-b");
    await manager.close("mobile-b");
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
