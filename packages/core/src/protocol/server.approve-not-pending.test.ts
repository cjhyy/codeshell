import { createFakeEngine } from "../testing/create-fake-engine.js";
import { afterEach, describe, expect, it } from "bun:test";
import { AgentServer } from "./server.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { Methods } from "./types.js";
import type { EngineResult } from "../engine/engine.js";

const cleanup: AgentServer[] = [];
afterEach(async () => {
  for (const server of cleanup.splice(0)) await server.close();
});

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

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function askingEngine(sessionId: string) {
  let askUser: ((question: string) => Promise<string>) | undefined;
  return createFakeEngine({
    dispose: undefined,
    getComposition: undefined,
    getHookRegistry: undefined,
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,
    setAskUser(fn: (question: string) => Promise<string>) {
      askUser = fn;
    },
    isHeadless: () => false,
    async run(): Promise<EngineResult> {
      const text = await askUser!("continue?");
      return {
        text,
        reason: "completed",
        sessionId,
        turnCount: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
  });
}

const NOT_PENDING = { failure: "not_pending" };

function approve(id: number, params: Record<string, unknown>) {
  return {
    jsonrpc: "2.0",
    id,
    method: Methods.Approve,
    params: { decision: { approved: true }, ...params },
  };
}

describe("approve replies for a request the worker no longer holds", () => {
  it("marks a missing request or session so a host can drop its stale copy", async () => {
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => askingEngine("s1"),
    });
    const t = makeTransport();
    const server = new AgentServer({ transport: t.transport, chatManager });
    cleanup.push(server);
    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.Run,
      params: { sessionId: "s1", task: "ask" },
    });
    await tick();
    const question = t.sent.find((message) => message.method === Methods.ApprovalRequest);
    expect(question).toBeDefined();

    t.deliver(approve(2, { sessionId: "s1", requestId: "finished-long-ago" }));
    t.deliver(approve(3, { sessionId: "no-such-session", requestId: "anything" }));
    await tick();
    expect(t.sent.find((message) => message.id === 2)!.error.data).toEqual(NOT_PENDING);
    expect(t.sent.find((message) => message.id === 3)!.error.data).toEqual(NOT_PENDING);

    // The live question was untouched and still takes its answer.
    t.deliver(
      approve(4, {
        sessionId: "s1",
        requestId: question.params.requestId,
        decision: { approved: true, answer: "yes" },
      }),
    );
    await tick();
    expect(t.sent.find((message) => message.id === 4)).toMatchObject({ result: { ok: true } });
  });

  it("marks a missing request on a server without sessions", async () => {
    const t = makeTransport();
    const server = new AgentServer({ transport: t.transport, engine: askingEngine("legacy") });
    cleanup.push(server);
    t.deliver(approve(1, { requestId: "missing" }));
    await tick();
    expect(t.sent.find((message) => message.id === 1)!.error.data).toEqual(NOT_PENDING);
  });
});
