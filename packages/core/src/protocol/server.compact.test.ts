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
      send: (m: unknown) => sent.push(m),
      onMessage: (cb: (msg: unknown) => void) => {
        onMsg = cb;
      },
      close: () => {},
    } as any,
  };
}

function last(sent: any[]): any {
  return sent[sent.length - 1];
}

function streamEvents(sent: any[]): any[] {
  return sent.filter((m) => m?.method === Methods.StreamEvent);
}

describe("AgentServer compact query", () => {
  it("materializes a persisted non-live chatManager session before compacting", async () => {
    const slices: any[] = [];
    const forceCompactCalls: Array<string | undefined> = [];
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: (slice) => {
        slices.push(slice);
        return createFakeEngine({
          isHeadless: () => true,
          sessionExistsOnDisk: (sessionId: string) => sessionId === "s-compact",
          getSessionManager: () => ({
            readSessionMainRoot: (sessionId: string) =>
              sessionId === "s-compact" ? "/project/from/disk" : undefined,
          }),
          forceCompact: (sessionId?: string) => {
            forceCompactCalls.push(sessionId);
            return { before: 100, after: 40, strategy: "compacted" };
          },
        });
      },
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: "agent/query",
      params: { type: "compact", sessionId: "s-compact" },
    });

    // handleQuery awaits forceCompact (now async), so the response is sent on a
    // later microtask — flush before asserting.
    await new Promise((r) => setTimeout(r, 0));

    expect(last(t.sent).result).toEqual({
      type: "compact",
      data: { before: 100, after: 40, strategy: "compacted" },
    });
    expect(streamEvents(t.sent)).toEqual([
      {
        jsonrpc: "2.0",
        method: Methods.StreamEvent,
        params: {
          sessionId: "s-compact",
          event: {
            type: "context_compact",
            strategy: "compacted",
            before: 100,
            after: 40,
            outputCursor: undefined,
            outputRecovery: "incomplete",
          },
        },
      },
    ]);
    expect(forceCompactCalls).toEqual(["s-compact"]);
    expect(slices.at(-1)?.cwd).toBe("/project/from/disk");
    expect(chatManager.get("s-compact")).toBeDefined();
  });

  it("does not emit a context boundary stream event when compact is a no-op", async () => {
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          isHeadless: () => true,
          sessionExistsOnDisk: (sessionId: string) => sessionId === "s-noop",
          getSessionManager: () => ({ readSessionMainRoot: () => "/project/from/disk" }),
          forceCompact: () => ({ before: 40, after: 40, strategy: "no compaction needed" }),
        }),
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 3,
      method: "agent/query",
      params: { type: "compact", sessionId: "s-noop" },
    });

    await new Promise((r) => setTimeout(r, 0));

    expect(last(t.sent).result).toEqual({
      type: "compact",
      data: { before: 40, after: 40, strategy: "no compaction needed" },
    });
    expect(streamEvents(t.sent)).toEqual([]);
  });

  it("emits a context boundary stream event for concrete shrink strategies", async () => {
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          isHeadless: () => true,
          sessionExistsOnDisk: (sessionId: string) => sessionId === "s-summary",
          getSessionManager: () => ({ readSessionMainRoot: () => "/project/from/disk" }),
          forceCompact: () => ({ before: 128_000, after: 46_000, strategy: "summary" }),
        }),
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 4,
      method: "agent/query",
      params: { type: "compact", sessionId: "s-summary" },
    });

    await new Promise((r) => setTimeout(r, 0));

    expect(last(t.sent).result).toEqual({
      type: "compact",
      data: { before: 128_000, after: 46_000, strategy: "summary" },
    });
    expect(streamEvents(t.sent)).toEqual([
      {
        jsonrpc: "2.0",
        method: Methods.StreamEvent,
        params: {
          sessionId: "s-summary",
          event: {
            type: "context_compact",
            strategy: "summary",
            before: 128_000,
            after: 46_000,
            outputCursor: undefined,
            outputRecovery: "incomplete",
          },
        },
      },
    ]);
  });

  it("answers a failed compaction with an error and draws no boundary", async () => {
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          isHeadless: () => true,
          sessionExistsOnDisk: (sessionId: string) => sessionId === "s-failed",
          getSessionManager: () => ({ readSessionMainRoot: () => "/project/from/disk" }),
          forceCompact: () => Promise.reject(new Error("the summary was cut off")),
        }),
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 5,
      method: "agent/query",
      params: { type: "compact", sessionId: "s-failed" },
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(last(t.sent).error).toMatchObject({
      code: ErrorCodes.InternalError,
      message: "the summary was cut off",
    });
    expect(streamEvents(t.sent)).toEqual([]);
  });

  it("refuses to compact without a sessionId instead of reporting an empty conversation", async () => {
    let compactions = 0;
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          getSessionManager: undefined,
          isHeadless: () => true,
          forceCompact: () => {
            compactions++;
            return { before: 0, after: 0, strategy: "none (no active session)" };
          },
        }),
    });
    await chatManager.getOrCreate("s-live", {});
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({ jsonrpc: "2.0", id: 5, method: "agent/query", params: { type: "compact" } });
    await new Promise((r) => setTimeout(r, 0));

    expect(last(t.sent)).toMatchObject({
      id: 5,
      error: { code: ErrorCodes.InvalidParams, message: "sessionId required for compact" },
    });
    expect(compactions).toBe(0);
  });

  it("finds nothing to compact in a loaded session that has not run yet", async () => {
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          getSessionManager: undefined,
          isHeadless: () => true,
          sessionExistsOnDisk: () => false,
          forceCompact: () => {
            throw new Error("Session not found: s-new");
          },
        }),
    });
    await chatManager.getOrCreate("s-new", {});
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 7,
      method: "agent/query",
      params: { type: "compact", sessionId: "s-new" },
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(last(t.sent).result?.data).toEqual({
      before: 0,
      after: 0,
      strategy: "none (no active session)",
    });
  });

  it("still compacts a single Engine's own session without a sessionId", async () => {
    const engine = createFakeEngine({
      getComposition: undefined,
      getHookRegistry: undefined,
      getSessionManager: undefined,
      isHeadless: () => true,
      forceCompact: () => ({ before: 90, after: 30, strategy: "summary" }),
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, engine });

    t.deliver({ jsonrpc: "2.0", id: 6, method: "agent/query", params: { type: "compact" } });
    await new Promise((r) => setTimeout(r, 0));

    expect(last(t.sent).result?.data).toEqual({ before: 90, after: 30, strategy: "summary" });
  });

  it("returns SessionNotFound instead of creating a blank session for an unknown id", () => {
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        createFakeEngine({
          isHeadless: () => true,
          sessionExistsOnDisk: () => false,
          getSessionManager: () => ({ readSessionMainRoot: () => undefined }),
        }),
    });
    const t = makeTransport();
    new AgentServer({ transport: t.transport, chatManager });

    t.deliver({
      jsonrpc: "2.0",
      id: 2,
      method: "agent/query",
      params: { type: "compact", sessionId: "missing-session" },
    });

    expect(last(t.sent).error?.code).toBe(ErrorCodes.SessionNotFound);
    expect(chatManager.get("missing-session")).toBeUndefined();
  });
});
