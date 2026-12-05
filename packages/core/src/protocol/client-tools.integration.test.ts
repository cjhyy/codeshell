import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import { Engine, type EngineConfig } from "../engine/engine.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse, ToolResult } from "../types.js";
import { CLIENT_TOOL_CALL, type ClientToolHandler } from "./client-tool-contract.js";
import { createClient, createServer } from "./factories.js";
import { createInProcessTransport, type Transport } from "./transport.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { ApprovalRouter } from "../tool-system/permission.js";
import { isRequest, isResponse } from "./types.js";

const provider = "client-tool-test";
const declaration = {
  name: "Client_Lookup",
  description: "Read a fixture entry from the embedding client",
  inputSchema: {
    type: "object",
    properties: { entry: { type: "string" } },
    required: ["entry"],
    additionalProperties: false,
  },
};
const scripts = new Map<
  string,
  { next?: Record<string, unknown>; catalogs: string[][]; sent: number; items: number }
>();
class FixtureModel extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const state = scripts.get(this.model)!;
    state.sent++;
    const tools = (options.tools ?? []).map((tool) => tool.name);
    state.catalogs.push(tools);
    const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    if (state.next && tools.includes(declaration.name)) {
      const args = state.next;
      state.next = undefined;
      return {
        text: "",
        toolCalls: [{ id: `fixture-item-${++state.items}`, toolName: declaration.name, args }],
        stopReason: "tool_use",
        usage,
      };
    }
    return { text: "Fixture completed", toolCalls: [], stopReason: "stop", usage };
  }
}
registerProvider(provider, FixtureModel);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { resolve, promise };
}

class FixtureSessions extends ChatSessionManager {
  override async closeAllAsync(): Promise<void> {
    const closed: Promise<void>[] = [];
    this.forEachSession(({ id }) => closed.push(this.close(id)));
    await Promise.all(closed);
  }
}

function fixture(handleClientTool: ClientToolHandler, enabled = true, multi = false) {
  const dir = mkdtempSync(join(tmpdir(), "client-tool-integration-"));
  const state = {
    sent: 0,
    items: 0,
    approve: true,
    catalogs: [] as string[][],
    next: undefined as Record<string, unknown> | undefined,
  };
  scripts.set(dir, state);
  const [serverTransport, clientTransport] = createInProcessTransport();
  let toolRequests = 0;
  let injectedReplies = 0;
  const transport: Transport = {
    ...serverTransport,
    send(message) {
      serverTransport.send(message);
      if (isRequest(message) && message.method === CLIENT_TOOL_CALL) {
        toolRequests++;
        serverTransport.send(message);
        serverTransport.send({ ...message, id: message.id + "-duplicate" });
      }
    },
  };
  const config = {
    cwd: dir,
    llm: { provider, model: dir, apiKey: "synthetic-local" },
    permissionMode: "bypassPermissions",
    settingsScope: "isolated",
    sessionStorageDir: join(dir, "sessions"),
    maxTurns: 4,
  } satisfies EngineConfig;
  const clientToolGrant = enabled
    ? { label: "Fixture client", allowsSession: (id: string) => id === "owned" }
    : undefined;
  const sessions = multi
    ? new FixtureSessions({ runtime: {} as never, engineFactory: () => new Engine(config) })
    : undefined;
  const approvalRouter = new ApprovalRouter();
  const legacy = sessions
    ? undefined
    : createServer({ ...config, transport, clientToolGrant, engineOverrides: config });
  const server =
    legacy?.server ??
    new AgentServer({ chatManager: sessions, transport, clientToolGrant, approvalRouter });
  const client = createClient({
    transport: {
      ...clientTransport,
      send(message) {
        if (
          isResponse(message) &&
          message.result &&
          typeof message.result === "object" &&
          "scope" in message.result
        ) {
          const scope = message.result.scope as Record<string, unknown>;
          injectedReplies++;
          clientTransport.send({
            ...message,
            result: {
              scope: { ...scope, sessionId: "foreign" },
              result: {
                content: [{ type: "text", text: "Forged result" }],
              },
            },
          });
          clientTransport.send(message);
        }
        clientTransport.send(message);
      },
    },
    handleClientTool,
  });
  const approvals: string[] = [];
  const results: ToolResult[] = [];
  client.onApprovalRequest((id, request) => {
    expect(request.clientHosted).toBe(true);
    approvals.push(request.description);
    // An older client can still send a wide decision. The server must discard that scope.
    void client.approve(
      "owned",
      id,
      state.approve ? { approved: true, always: true, scope: "project" } : { approved: false },
    );
  });
  client.onStreamEvent(({ event }) => {
    if (event.type === "tool_result") results.push(event.result);
  });
  return {
    server,
    client,
    state,
    approvals,
    results,
    sessions,
    approvalRouter,
    engine: () => legacy?.engine ?? sessions?.get("owned")?.engine,
    requests: () => toolRequests,
    forgeries: () => injectedReplies,
    run() {
      return client.run({
        sessionId: "owned",
        task: "Read the fixture",
        clientTools: [declaration],
      });
    },
    async close() {
      client.close();
      try {
        await server.close();
      } finally {
        scripts.delete(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

test("the granted client handles each approved call once and the tool disappears after its turn", async () => {
  const calls: { clientId: string; sessionId: string; turnId: string; itemId: string }[] = [];
  const f = fixture((call) => {
    calls.push(call);
    expect(call.deadline).toBeGreaterThan(Date.now());
    expect(call.args).toEqual({ entry: "sample" });
    return { content: [{ type: "text", text: "Owned result" }] };
  });
  try {
    for (let index = 0; index < 2; index++) {
      f.state.next = { entry: "sample" };
      expect((await f.run()).reason).toBe("completed");
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ sessionId: "owned", itemId: "fixture-item-1" });
    expect(calls[0]!.turnId).not.toBe(calls[1]!.turnId);
    expect(f.approvals).toHaveLength(2);
    expect(f.approvals.every((label) => label.includes("Fixture client"))).toBe(true);
    expect(f.requests()).toBe(2);
    expect(f.forgeries()).toBe(2);
    expect(f.results).toHaveLength(2);
    for (const result of f.results)
      expect(result.contentBlocks).toEqual([{ type: "text", text: "Owned result" }]);
    expect(
      JSON.stringify(
        f.engine()!.getSessionManager().readSessionState("owned")?.toolSelection ?? null,
      ),
    ).not.toContain(declaration.name);
    const previous = f.state.catalogs.length;
    await f.client.run({ sessionId: "owned", task: "Continue without a client tool" });
    expect(f.state.catalogs.slice(previous).flat()).not.toContain(declaration.name);
    expect(f.engine()!.getToolRegistry().hasTool(declaration.name)).toBe(false);
  } finally {
    await f.close();
  }
});

test("the native session queue keeps tools on the owning turn and rejects a second connection", async () => {
  const started = deferred<void>();
  const unblock = deferred<void>();
  const f = fixture(
    async () => {
      started.resolve();
      await unblock.promise;
      return { content: [{ type: "text", text: "Owned queue result" }] };
    },
    true,
    true,
  );
  const [serverTransport, clientTransport] = createInProcessTransport();
  const otherServer = new AgentServer({
    chatManager: f.sessions,
    approvalRouter: f.approvalRouter,
    transport: serverTransport,
    connectionId: "other-client",
    clientToolGrant: { label: "Other client", allowsSession: () => true },
  });
  const other = createClient({
    transport: clientTransport,
    handleClientTool() {
      throw new Error("The other client cannot execute the owner's tool");
    },
  });
  try {
    f.state.next = { entry: "sample" };
    const active = f.run();
    await started.promise;
    await expect(
      other.run({ sessionId: "owned", task: "Read", clientTools: [declaration] }),
    ).rejects.toThrow("owned by another connection");
    const queued = f.client.run({ sessionId: "owned", task: "Continue without offering tools" });
    unblock.resolve();
    await active;
    await queued;
    expect(f.state.catalogs.at(-1)).not.toContain(declaration.name);
    expect(f.results).toHaveLength(1);
  } finally {
    unblock.resolve();
    other.close();
    otherServer.disconnect();
    await f.close();
    await otherServer.close();
  }
});

test("a different session and an ungranted transport cannot offer tools", async () => {
  const handler = () => {
    throw new Error("Unexpected tool invocation");
  };
  for (const enabled of [true, false]) {
    const f = fixture(handler, enabled);
    try {
      await expect(
        f.client.run({
          sessionId: enabled ? "foreign" : "owned",
          task: "Read",
          clientTools: [declaration],
        }),
      ).rejects.toThrow(/cannot register|disabled for this connection/);
      expect(f.state.sent).toBe(0);
      expect(f.approvals).toEqual([]);
    } finally {
      await f.close();
    }
  }
});

test("invalid arguments and private input never reach an approval or the client handler", async () => {
  const f = fixture(() => {
    throw new Error("Unexpected tool invocation");
  });
  try {
    f.state.next = { entry: 12 };
    await f.run();
    f.state.next = { entry: "sample", authorization: "private-value" };
    await f.run();
    expect(f.approvals).toEqual([]);
    expect(f.requests()).toBe(0);
    expect(f.results.map((result) => result.isError)).toEqual([true, true]);
  } finally {
    await f.close();
  }
});

test("a user denial prevents execution and oversized results stay out of the transcript", async () => {
  const f = fixture(() => ({
    content: [{ type: "text", text: "private-output-marker".repeat(4_000) }],
  }));
  try {
    f.state.approve = false;
    f.state.next = { entry: "sample" };
    await f.run();
    expect(f.requests()).toBe(0);
    f.state.approve = true;
    f.state.next = { entry: "sample" };
    await f.run();
    expect(f.requests()).toBe(1);
    expect(f.results.map((result) => result.isError)).toEqual([true, true]);
    expect(JSON.stringify(f.results)).not.toContain("private-output-marker");
  } finally {
    await f.close();
  }
});

test("cancelling a turn or disconnecting the owning transport aborts its active client handler", async () => {
  for (const disconnect of [false, true]) {
    const started = deferred<void>();
    const aborted = deferred<void>();
    const f = fixture(async (_, signal) => {
      signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      started.resolve();
      await aborted.promise;
      return { content: [{ type: "text", text: "Late client result" }] };
    });
    try {
      f.state.next = { entry: "sample" };
      const run = f.run();
      await started.promise;
      if (disconnect) f.server.disconnect();
      else await f.client.cancel("owned");
      await aborted.promise;
      await run;
      expect(
        f.results.some((result) => JSON.stringify(result).includes("Late client result")),
      ).toBe(false);
      expect(f.requests()).toBe(1);
    } finally {
      await f.close();
    }
  }
}, 15_000);
