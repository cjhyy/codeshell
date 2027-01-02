import { describe, expect, test } from "bun:test";
import type { Engine, EngineResult, ToolContext } from "@cjhyy/code-shell-core";
import { AgentClient } from "@cjhyy/code-shell-core";
import { ChatSessionManager } from "@cjhyy/code-shell-core";
import { AgentServer } from "@cjhyy/code-shell-core";
import { createInProcessTransport, compileComposition } from "@cjhyy/code-shell-core";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import {
  GET_PET_PROJECTION_SNAPSHOT_METHOD,
  PET_PROJECTION_DELTA_METHOD,
  type PetProjectionDelta,
  type PetProjectionSnapshotResult,
} from "./protocol.js";
import { createPetModule } from "./capability.js";

function makeEngine(sessionId: string, kind: "work" | "pet" = "work"): Engine {
  let runs = 0;
  return {
    setPlanMode() {},
    setAskUser() {},
    setBrowserBridge() {},
    setInjectCredential() {},
    setSessionMessageRouter() {},
    isHeadless: () => false,
    getSessionManager: () => ({ readSessionKind: () => kind }),
    async run(_task: string, options?: any): Promise<EngineResult> {
      const previousRunId = runs > 0 ? `user-${runs}` : undefined;
      options?.onStream?.({
        type: "session_started",
        sessionId,
        promptTokens: 0,
        runId: `user-${++runs}`,
        previousRunId,
        clientMessageId: options.clientMessageId,
      });
      options?.onStream?.({ type: "stream_request_start", turnNumber: 1 });
      options?.onStream?.({
        type: "tool_use_start",
        toolCall: {
          id: "tool-1",
          toolName: "Bash",
          args: { command: "echo sk-secret-must-not-leak" },
        },
      });
      options?.onStream?.({ type: "turn_complete", reason: "completed" });
      return {
        text: "done",
        reason: "completed",
        sessionId,
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  } as unknown as Engine;
}

function makePair(sessionIds = ["session-a", "session-b"], kind: "work" | "pet" = "work") {
  const engines = sessionIds.map((sessionId) => makeEngine(sessionId, kind));
  const manager = new ChatSessionManager({
    runtime: {} as never,
    engineFactory: () => engines.shift() ?? makeEngine("fallback"),
  });
  const [clientTransport, serverTransport] = createInProcessTransport();
  const server = new AgentServer({
    transport: serverTransport,
    chatManager: manager,
    composition: compileComposition({ modules: [createPetModule()] }),
  });
  const client = new AgentClient({ transport: clientTransport });
  return { client, manager, server };
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("Pet projection protocol", () => {
  test("projects an automatic background wake with its fresh run identity", async () => {
    const { client, manager, server } = makePair(["session-a"]);
    try {
      await client.run({ sessionId: "session-a", task: "first", clientMessageId: "submit" });
      (server as any).notificationMailbox.enqueue(
        {
          agentId: "child",
          name: "child",
          description: "background result",
          finalText: "finished",
          status: "completed",
          enqueuedAt: 1,
        },
        "session-a",
      );
      // enqueue notifies the owning server synchronously. A second manual
      // wake races the automatic consumer and cannot claim the same result.
      await manager.get("session-a")!.settled;
      const snapshot = (await client.requestExtension(
        GET_PET_PROJECTION_SNAPSHOT_METHOD,
      )) as PetProjectionSnapshotResult;
      expect(snapshot.sessions[0]).toMatchObject({
        runId: "user-2",
        terminal: { status: "completed", runId: "user-2" },
      });
      expect(snapshot.sessions[0]?.clientMessageId).toBeUndefined();
    } finally {
      server.close();
      client.close();
    }
  });

  test("returns a bounded snapshot and monotonic session-isolated deltas", async () => {
    const { client, server } = makePair();
    const deltas: PetProjectionDelta[] = [];
    client.onExtensionNotification(PET_PROJECTION_DELTA_METHOD, (raw) => {
      deltas.push(raw as unknown as PetProjectionDelta);
    });

    const initial = (await client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    expect(initial).toMatchObject({
      workerGeneration: 1,
      snapshotVersion: 0,
      sessions: [],
      pending: [],
    });

    await Promise.all([
      client.run({ sessionId: "session-a", task: "run a" }),
      client.run({ sessionId: "session-b", task: "run b" }),
    ]);
    await tick();

    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.map((delta) => delta.version)).toEqual(
      [...deltas.map((delta) => delta.version)].sort((a, b) => a - b),
    );
    expect(new Set(deltas.map((delta) => delta.version)).size).toBe(deltas.length);
    expect(deltas.every((delta) => delta.workerGeneration === 1)).toBe(true);
    const sessionDeltas = deltas.filter((delta) => delta.kind === "session-upsert");
    expect(sessionDeltas.some((delta) => delta.session.agentSessionId === "session-a")).toBe(true);
    expect(sessionDeltas.some((delta) => delta.session.agentSessionId === "session-b")).toBe(true);

    const snapshot = (await client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    expect(snapshot.sessions.map((session) => session.agentSessionId).sort()).toEqual([
      "session-a",
      "session-b",
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("sk-secret");
    expect(JSON.stringify(snapshot)).not.toContain("command");
    expect(JSON.stringify(snapshot)).not.toContain("resolver");

    const legacy = await client.query("sessions");
    expect((legacy as any).data).toHaveLength(2);
    server.close();
    client.close();
  });

  test("snapshot cursor handshake applies only later deltas without duplication", async () => {
    const { client, server } = makePair(["session-a"]);
    const received: PetProjectionDelta[] = [];
    client.onExtensionNotification(PET_PROJECTION_DELTA_METHOD, (raw) => {
      received.push(raw as unknown as PetProjectionDelta);
    });
    await client.run({ sessionId: "session-a", task: "first" });
    const snapshot = (await client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    const beforeSecondRun = received.length;

    await client.run({ sessionId: "session-a", task: "second" });
    await tick();
    const applicable = received.filter(
      (delta) =>
        delta.workerGeneration === snapshot.workerGeneration &&
        delta.version > snapshot.snapshotVersion,
    );
    expect(applicable).toEqual(received.slice(beforeSecondRun));
    expect(applicable[0]?.version).toBe(snapshot.snapshotVersion + 1);
    server.close();
    client.close();
  });

  test("stdio-equivalent managers expose their real process-local generation and metadata shape", async () => {
    const old = makePair(["session-a"]);
    await old.client.run({ sessionId: "session-a", task: "old" });
    const oldSnapshot = (await old.client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    expect(oldSnapshot.sessions).toHaveLength(1);
    expect(oldSnapshot.workerGeneration).toBe(1);
    expect(oldSnapshot.sessions[0]?.title).toBeUndefined();
    expect(oldSnapshot.sessions[0]?.workspaceDisplayName).toBeUndefined();

    const fresh = makePair([]);
    const freshSnapshot = (await fresh.client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    expect(freshSnapshot).toMatchObject({ workerGeneration: 1, sessions: [], pending: [] });

    old.server.close();
    old.client.close();
    fresh.server.close();
    fresh.client.close();
  });

  test("disconnect delta makes live state unknown and removes pending", async () => {
    const { client, manager, server } = makePair(["session-a"]);
    await manager.getOrCreate("session-a", {} as never);
    const session = manager.get("session-a")!;
    void (server as any).requestAskUserForSession(session, "session-a", "choose");
    const deltas: PetProjectionDelta[] = [];
    client.onExtensionNotification(PET_PROJECTION_DELTA_METHOD, (raw) => {
      deltas.push(raw as unknown as PetProjectionDelta);
    });
    const before = (await client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    expect(before.pending).toHaveLength(1);

    server.close();
    await tick();
    expect(deltas).toContainEqual(
      expect.objectContaining({ kind: "worker-state", state: "disconnected" }),
    );
    expect(deltas).toContainEqual(
      expect.objectContaining({ kind: "pending-remove", requestId: before.pending[0]!.requestId }),
    );
    client.close();
  });

  test("real AskUser registration never exposes multiline question text in the Pet snapshot", async () => {
    const { client, manager, server } = makePair(["session-sensitive"]);
    const session = await manager.getOrCreate("session-sensitive", {} as never);
    const question = [
      "普通密码 hunter2",
      "middle token-middle-123456789",
      "末尾 secret-tail-987654321",
    ].join("\n");

    void (server as any).requestAskUserForSession(session, "session-sensitive", question);
    const snapshot = (await client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    const serialized = JSON.stringify(snapshot);

    expect(snapshot.pending[0]?.title).toBe("需要用户回答");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("token-middle-123456789");
    expect(serialized).not.toContain("secret-tail-987654321");

    server.close();
    client.close();
  });

  test("real AskUser lifecycle pushes matching waiting phase and count transitions", async () => {
    const { client, manager, server } = makePair(["session-waiting"]);
    const session = await manager.getOrCreate("session-waiting", {} as never);
    const deltas: PetProjectionDelta[] = [];
    client.onExtensionNotification(PET_PROJECTION_DELTA_METHOD, (raw) => {
      deltas.push(raw as unknown as PetProjectionDelta);
    });
    (server as any).observeSessionStream("session-waiting", {
      type: "tool_use_start",
      toolCall: { id: "tool-before-wait", toolName: "Bash", args: {} },
    });

    const answer = (server as any).requestAskUserForSession(
      session,
      "session-waiting",
      "choose",
    ) as Promise<string>;
    await tick();
    const created = deltas.find((delta) => delta.kind === "pending-upsert");
    if (!created || created.kind !== "pending-upsert") throw new Error("missing pending delta");
    const waiting = deltas.find(
      (delta) => delta.kind === "session-upsert" && delta.version > created.version,
    );
    expect(waiting).toMatchObject({
      kind: "session-upsert",
      session: { phase: "waiting-decision", pendingDecisionCount: 1 },
    });

    await client.approve("session-waiting", created.pending.requestId, {
      approved: true,
      answer: "done",
    });
    await expect(answer).resolves.toBe("done");
    await tick();
    const removed = deltas.find((delta) => delta.kind === "pending-remove");
    if (!removed || removed.kind !== "pending-remove") throw new Error("missing remove delta");
    const cleared = deltas.find(
      (delta) => delta.kind === "session-upsert" && delta.version > removed.version,
    );
    expect(cleared).toMatchObject({
      kind: "session-upsert",
      session: {
        phase: "tool",
        summary: "正在运行 Bash",
        pendingDecisionCount: 0,
      },
    });
    expect(
      cleared && cleared.kind === "session-upsert" ? cleared.session.phase : undefined,
    ).not.toBe("waiting-decision");

    server.close();
    client.close();
  });

  test("cancelling a nested tool withdraws its pending question and waiting count", async () => {
    const sessionId = "session-cancelled-question";
    const { client, manager, server } = makePair([sessionId]);
    try {
      const session = await manager.getOrCreate(sessionId, {} as never);
      await client.requestExtension(GET_PET_PROJECTION_SNAPSHOT_METHOD);
      const deltas: PetProjectionDelta[] = [];
      client.onExtensionNotification(PET_PROJECTION_DELTA_METHOD, (raw) => {
        deltas.push(raw as unknown as PetProjectionDelta);
      });
      const registry = new ToolRegistry({ builtinTools: [] });
      const controller = new AbortController();
      let protectedOperationRan = false;
      registry.registerTool(
        {
          name: "QuestionGate",
          description: "An operation requiring a user decision",
          inputSchema: { type: "object", properties: {} },
          source: "builtin",
          permissionDefault: "allow",
        },
        async (_args, ctx) => {
          await ctx!.askUser!("Allow this operation?", { throwOnFailure: true });
          protectedOperationRan = true;
          return "done";
        },
      );
      const execution = registry.executeTool(
        "QuestionGate",
        {},
        {
          signal: controller.signal,
          ctx: {
            askUser: (question, opts) =>
              (server as any).requestAskUserForSession(session, sessionId, question, opts),
          } as ToolContext,
        },
      );
      const waiting = (await client.requestExtension(
        GET_PET_PROJECTION_SNAPSHOT_METHOD,
      )) as PetProjectionSnapshotResult;
      expect(waiting.pending).toHaveLength(1);
      expect(waiting.sessions[0]?.pendingDecisionCount).toBe(1);
      controller.abort();
      expect(await execution).toMatchObject({ isError: true });
      expect(protectedOperationRan).toBe(false);
      const created = deltas.find((delta) => delta.kind === "pending-upsert");
      if (!created || created.kind !== "pending-upsert") throw new Error("missing pending delta");
      expect(deltas).toContainEqual(
        expect.objectContaining({
          kind: "pending-remove",
          sessionId,
          requestId: created.pending.requestId,
          status: "cancelled",
        }),
      );
      const snapshot = (await client.requestExtension(
        GET_PET_PROJECTION_SNAPSHOT_METHOD,
      )) as PetProjectionSnapshotResult;
      expect(snapshot.pending).toEqual([]);
      expect(snapshot.sessions[0]?.pendingDecisionCount).toBe(0);
      expect(snapshot.sessions[0]?.phase).not.toBe("waiting-decision");
    } finally {
      await server.close();
      client.close();
    }
  });

  test("never exposes the durable pet session as a work session or work pending", async () => {
    const { client, manager, server } = makePair(["local-pet"], "pet");
    const session = await manager.getOrCreate("local-pet", {} as never);
    void (server as any).requestAskUserForSession(session, "local-pet", "pet-only question");

    const snapshot = (await client.requestExtension(
      GET_PET_PROJECTION_SNAPSHOT_METHOD,
    )) as PetProjectionSnapshotResult;
    expect(snapshot.sessions).toEqual([]);
    expect(snapshot.pending).toEqual([]);

    server.close();
    client.close();
  });
});
