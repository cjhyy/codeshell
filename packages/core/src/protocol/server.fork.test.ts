import { createFakeEngine } from "../testing/create-fake-engine.js";
import { describe, expect, it } from "bun:test";

import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { ErrorCodes, Methods } from "./types.js";

function makeTransport() {
  const sent: any[] = [];
  let onMsg: (msg: unknown) => void = () => {};
  return {
    sent,
    deliver: (msg: unknown) => onMsg(msg),
    transport: {
      send: (message: unknown) => sent.push(message),
      onMessage: (callback: (msg: unknown) => void) => {
        onMsg = callback;
      },
      close: () => {},
    } as any,
  };
}

function fakeEngine() {
  const calls: unknown[] = [];
  const engine = createFakeEngine({
    isHeadless: () => true,
    getConfig: () => ({ cwd: "/project/from-source-state" }),
    getSessionManager: () => ({
      readSessionMainRoot: (id: string) =>
        id === "source" ? "/project/from-source-state" : undefined,
      registerSessionGeneration: () => 1,
      incrementSessionGeneration: () => 2,
    }),
    restoreSessionModel: (sourceSessionId: string) => {
      calls.push({ sourceSessionId, operation: "restore-model" });
    },
    sessionExistsOnDisk: (id: string) => id === "source" || id === "existing",
    forkSession: (sourceSessionId: string, options: unknown) => {
      calls.push({ sourceSessionId, options });
      return {
        bundle: {
          state: {
            sessionId: "target",
            cwd: "/project",
            workspace: { root: "/project/worktree", kind: "worktree" },
          },
        },
        lineage: {
          sessionId: "source",
          mode: "full",
          fromEventId: "a",
          throughEventId: "z",
          sourceEventCount: 4,
          createdAt: 1,
        },
        copiedEventCount: 4,
      };
    },
    createSelectionFork: (sourceSessionId: string, options: unknown) => {
      calls.push({ sourceSessionId, options, operation: "selection" });
      return {
        bundle: { state: { sessionId: "picked", cwd: "/project" } },
        lineage: { sessionId: "source", mode: "selection", sourceEventCount: 3, createdAt: 3 },
        copiedEventCount: 3,
      };
    },
    createProvidedSummaryFork: (sourceSessionId: string, options: unknown) => {
      calls.push({ sourceSessionId, options, operation: "provided" });
      return {
        result: {
          bundle: { state: { sessionId: "handoff", cwd: "/project" } },
          lineage: { sessionId: "source", mode: "summary", sourceEventCount: 9, createdAt: 4 },
        },
        sourceRange: { fromEventId: "a", toEventId: "z" },
        estimatedTokens: 7,
      };
    },
  });
  return { engine, calls };
}

describe("AgentServer agent/forkSession", () => {
  it("forks a cold persisted source and returns lineage/workspace", async () => {
    const fake = fakeEngine();
    const slices: unknown[] = [];
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionMetadata: {
        exists: (id) => fake.engine.sessionExistsOnDisk(id),
        readSessionMainRoot: (id) => fake.engine.getSessionManager().readSessionMainRoot(id),
      },
      engineFactory: (slice) => {
        slices.push(slice);
        return fake.engine;
      },
    });
    const transport = makeTransport();
    new AgentServer({ transport: transport.transport, chatManager: manager });

    transport.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.ForkSession,
      params: {
        sourceSessionId: "source",
        targetSessionId: "target",
        mode: "full",
        throughEventId: "z",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport.sent.at(-1)?.result).toEqual({
      sessionId: "target",
      mode: "full",
      forkedFrom: {
        sessionId: "source",
        mode: "full",
        fromEventId: "a",
        throughEventId: "z",
        sourceEventCount: 4,
        createdAt: 1,
      },
      workspace: { root: "/project/worktree", kind: "worktree" },
      copiedEventCount: 4,
    });
    expect(fake.calls).toEqual([
      {
        sourceSessionId: "source",
        options: { targetSessionId: "target", throughEventId: "z" },
      },
    ]);
    expect(slices).toEqual([{ cwd: "/project/from-source-state", projectTrusted: false }]);
    expect(manager.get("source")?.engine).toBe(fake.engine);
    expect(transport.sent.some((message) => message.method === Methods.StreamEvent)).toBe(false);
  });

  it("rejects missing sources, target conflicts and unsupported modes", async () => {
    const fake = fakeEngine();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionMetadata: {
        exists: (id) => fake.engine.sessionExistsOnDisk(id),
        readSessionMainRoot: (id) => fake.engine.getSessionManager().readSessionMainRoot(id),
      },
      engineFactory: () => fake.engine,
    });
    const transport = makeTransport();
    new AgentServer({ transport: transport.transport, chatManager: manager });

    for (const [id, params] of [
      [1, { sourceSessionId: "missing", mode: "full" }],
      [2, { sourceSessionId: "source", targetSessionId: "existing", mode: "full" }],
      [3, { sourceSessionId: "source", mode: "summary" }],
      [4, { sourceSessionId: "source", mode: "full", forkKind: "other" }],
      [
        5,
        {
          sourceSessionId: "source",
          mode: "full",
          forkKind: "side",
          throughEventId: "z",
        },
      ],
    ] as const) {
      transport.deliver({ jsonrpc: "2.0", id, method: Methods.ForkSession, params });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(
      transport.sent.filter((message) => message.error).map((message) => message.error.code),
    ).toEqual([
      ErrorCodes.SessionNotFound,
      ErrorCodes.InvalidParams,
      ErrorCodes.InvalidParams,
      ErrorCodes.InvalidParams,
      ErrorCodes.InvalidParams,
    ]);
  });

  it("copies picked turns from a cold source without restoring its model", async () => {
    const fake = fakeEngine();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionMetadata: {
        exists: (id) => fake.engine.sessionExistsOnDisk(id),
        readSessionMainRoot: (id) => fake.engine.getSessionManager().readSessionMainRoot(id),
      },
      engineFactory: () => fake.engine,
    });
    const transport = makeTransport();
    new AgentServer({ transport: transport.transport, chatManager: manager });
    const selection = { turnIds: ["first", "third"], incarnation: "stream", watermark: 27 };
    transport.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.ForkSession,
      params: { sourceSessionId: "source", mode: "selection", ...selection },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport.sent.at(-1)?.result).toEqual({
      sessionId: "picked",
      mode: "selection",
      forkedFrom: { sessionId: "source", mode: "selection", sourceEventCount: 3, createdAt: 3 },
      workspace: { root: "/project", kind: "main" },
      copiedEventCount: 3,
    });
    // No model is needed to copy messages, so an unresolvable source model cannot fail this.
    expect(fake.calls).toEqual([
      {
        sourceSessionId: "source",
        options: { targetSessionId: undefined, ...selection },
        operation: "selection",
      },
    ]);

    transport.deliver({
      jsonrpc: "2.0",
      id: 2,
      method: Methods.ForkSession,
      params: {
        sourceSessionId: "source",
        mode: "selection",
        ...selection,
        includeToolHistory: false,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transport.sent.at(-1)?.error).toBeUndefined();
    expect(fake.calls.at(-1)).toEqual({
      sourceSessionId: "source",
      options: { targetSessionId: undefined, ...selection, includeToolHistory: false },
      operation: "selection",
    });

    for (const params of [
      { ...selection, turnIds: [] },
      { ...selection, turnIds: ["a", "a"] },
      { ...selection, turnIds: [3] },
      { ...selection, turnIds: [" "] },
      { ...selection, incarnation: "" },
      { ...selection, ranges: [{ fromEventId: "a", toEventId: "z" }] },
      { ranges: [{ fromEventId: "a" }] },
      { ...selection, throughEventId: "z" },
      { ...selection, fromEventId: "a", toEventId: "b" },
      { ...selection, includeToolHistory: "false" },
    ]) {
      transport.deliver({
        jsonrpc: "2.0",
        id: 3,
        method: Methods.ForkSession,
        params: { sourceSessionId: "source", mode: "selection", ...params },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(transport.sent.at(-1)?.error?.code).toBe(ErrorCodes.InvalidParams);
    }
  });

  it("publishes a summary the source already wrote without restoring its model", async () => {
    const fake = fakeEngine();
    const restored: boolean[] = [];
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionMetadata: {
        exists: (id) => fake.engine.sessionExistsOnDisk(id),
        readSessionMainRoot: (id) => fake.engine.getSessionManager().readSessionMainRoot(id),
      },
      engineFactory: () => fake.engine,
    });
    const getOrCreatePersisted = manager.getOrCreatePersisted.bind(manager);
    manager.getOrCreatePersisted = ((id, slice, restorePersistedModel) => {
      restored.push(restorePersistedModel === true);
      return getOrCreatePersisted(id, slice, restorePersistedModel);
    }) as typeof manager.getOrCreatePersisted;
    const transport = makeTransport();
    new AgentServer({ transport: transport.transport, chatManager: manager });

    transport.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.ForkSession,
      params: { sourceSessionId: "source", mode: "summary", summary: "written by the source" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport.sent.at(-1)?.result).toEqual({
      sessionId: "handoff",
      mode: "summary",
      summary: "written by the source",
      sourceRange: { fromEventId: "a", toEventId: "z" },
      estimatedTokens: 7,
      forkedFrom: { sessionId: "source", mode: "summary", sourceEventCount: 9, createdAt: 4 },
      workspace: { root: "/project", kind: "main" },
    });
    expect(restored).toEqual([false]);
    // Neither the aux summarizer nor the range selector runs.
    expect(fake.calls).toEqual([
      {
        sourceSessionId: "source",
        options: { targetSessionId: undefined, summary: "written by the source" },
        operation: "provided",
      },
    ]);

    for (const params of [
      { summary: "   " },
      { summary: 3 },
      { summary: "text", fromEventId: "a", toEventId: "b" },
    ]) {
      transport.deliver({
        jsonrpc: "2.0",
        id: 2,
        method: Methods.ForkSession,
        params: { sourceSessionId: "source", mode: "summary", ...params },
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(transport.sent.at(-1)?.error?.code).toBe(ErrorCodes.InvalidParams);
    }
  });

  it("rejects full-only quickChatClaimId on a summary fork", async () => {
    const fake = fakeEngine();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionMetadata: {
        exists: (id) => fake.engine.sessionExistsOnDisk(id),
        readSessionMainRoot: (id) => fake.engine.getSessionManager().readSessionMainRoot(id),
      },
      engineFactory: () => fake.engine,
    });
    const transport = makeTransport();
    new AgentServer({ transport: transport.transport, chatManager: manager });

    transport.deliver({
      jsonrpc: "2.0",
      id: 11,
      method: Methods.ForkSession,
      params: {
        sourceSessionId: "source",
        targetSessionId: "summary-target",
        mode: "summary",
        summary: "written by the source",
        quickChatClaimId: "qchat-generation",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport.sent.at(-1)?.error).toMatchObject({ code: ErrorCodes.InvalidParams });
    expect(fake.calls).toHaveLength(0);
  });

  it("rejects an empty targetSessionId before any Engine operation", async () => {
    const fake = fakeEngine();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionMetadata: {
        exists: (id) => fake.engine.sessionExistsOnDisk(id),
        readSessionMainRoot: (id) => fake.engine.getSessionManager().readSessionMainRoot(id),
      },
      engineFactory: () => fake.engine,
    });
    const transport = makeTransport();
    new AgentServer({ transport: transport.transport, chatManager: manager });

    transport.deliver({
      jsonrpc: "2.0",
      id: 12,
      method: Methods.ForkSession,
      params: {
        sourceSessionId: "source",
        targetSessionId: "",
        mode: "summary",
        fromEventId: "b",
        toEventId: "c",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport.sent.at(-1)?.error).toMatchObject({ code: ErrorCodes.InvalidParams });
    expect(fake.calls).toHaveLength(0);
  });

  it("forks a busy source as a completed side snapshot without weakening normal fork guard", async () => {
    const fake = fakeEngine();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      sessionMetadata: {
        exists: (id) => fake.engine.sessionExistsOnDisk(id),
        readSessionMainRoot: (id) => fake.engine.getSessionManager().readSessionMainRoot(id),
      },
      engineFactory: () => fake.engine,
    });
    const live = await manager.getOrCreate("source", {} as never);
    live.isBusy = () => true;
    live.queueDepth = () => 0;
    const transport = makeTransport();
    new AgentServer({ transport: transport.transport, chatManager: manager });

    transport.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.ForkSession,
      params: {
        sourceSessionId: "source",
        targetSessionId: "target",
        mode: "full",
        forkKind: "side",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport.sent.at(-1)?.error).toBeUndefined();
    expect(fake.calls).toEqual([
      {
        sourceSessionId: "source",
        options: { targetSessionId: "target", snapshotMode: "completed", ephemeral: true },
      },
    ]);
  });
});
