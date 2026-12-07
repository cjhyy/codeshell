import { createFakeEngine } from "../testing/create-fake-engine.js";
import { afterEach, describe, it, expect, spyOn } from "bun:test";
import { AgentServer } from "./server.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { Methods, USER_DECISION_TIMEOUT_MS } from "./types.js";
import type { EngineResult } from "../engine/engine.js";
import type { ApprovalRequest, ApprovalResult } from "../types.js";
import type { AskUserOptions } from "../tool-system/context.js";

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

function result(text: string, sessionId: string): EngineResult {
  return {
    text,
    reason: "completed",
    sessionId,
    turnCount: 1,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function makeAskingEngine(sessionId: string, goal?: { objective: string }) {
  const state = {
    askUser: undefined as ((q: string) => Promise<string>) | undefined,
    answer: undefined as string | undefined,
  };
  const engine = createFakeEngine({
    // Preserve the optional-capability fallbacks exercised by this fixture.
    dispose: undefined,
    getComposition: undefined,
    getHookRegistry: undefined,
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,

    setAskUser(fn: (q: string) => Promise<string>) {
      state.askUser = fn;
    },
    isHeadless: () => false,
    getGoal: () => goal,
    async run(): Promise<EngineResult> {
      state.answer = await state.askUser!("continue?");
      return result(state.answer, sessionId);
    },
  });
  return { engine, state };
}

describe("AgentServer AskUserQuestion timeout behavior", () => {
  it("shares the user deadline with legacy interactive askUser", async () => {
    const { engine, state } = makeAskingEngine("legacy-sess");
    const t = makeTransport();
    const server = new AgentServer({ transport: t.transport, engine });
    cleanup.push(server);

    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.Run,
      params: { sessionId: "legacy-sess", task: "ask" },
    });
    await tick();

    expect((server as any).pendingApprovals.size).toBe(1);
    expect((server as any).approvalTimers.size).toBe(1);
    expect(state.answer).toBeUndefined();
    expect(
      t.sent.some(
        (m) =>
          m.method === Methods.ApprovalRequest && m.params?.request?.toolName === "__ask_user__",
      ),
    ).toBe(true);

    t.deliver({
      jsonrpc: "2.0",
      id: 2,
      method: Methods.Cancel,
      params: { sessionId: "legacy-sess" },
    });
    await tick();

    expect((server as any).pendingApprovals.size).toBe(0);
    expect(state.answer).toBe("cancelled");
  });

  it("shares the user deadline with chatManager interactive askUser", async () => {
    const { engine, state } = makeAskingEngine("sess-1");
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
    });
    const t = makeTransport();
    const server = new AgentServer({ transport: t.transport, chatManager });
    cleanup.push(server);

    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.Run,
      params: { sessionId: "sess-1", task: "ask" },
    });
    await tick();

    const session = chatManager.get("sess-1")!;
    expect(session.pendingApprovals.size).toBe(1);
    expect((server as any).approvalTimers.size).toBe(1);
    expect(state.answer).toBeUndefined();
    expect(
      t.sent.some(
        (m) =>
          m.method === Methods.ApprovalRequest &&
          m.params?.sessionId === "sess-1" &&
          m.params?.request?.toolName === "__ask_user__",
      ),
    ).toBe(true);

    t.deliver({ jsonrpc: "2.0", id: 2, method: Methods.Cancel, params: { sessionId: "sess-1" } });
    await tick();

    expect(session.pendingApprovals.size).toBe(0);
    expect(state.answer).toBe("cancelled");
  });

  it("expires goal questions without granting permission", async () => {
    const startedAt = Date.now();
    const clockSpy = spyOn(Date, "now").mockReturnValue(startedAt);
    const scheduled: Array<{ timeout: number | undefined; run: () => void }> = [];
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...args: any[]) => void,
      timeout?: number,
      ...args: any[]
    ) => {
      scheduled.push({ timeout, run: () => handler(...args) });
      return 1 as any;
    }) as unknown as typeof setTimeout);

    try {
      const { engine, state } = makeAskingEngine("goal-sess", { objective: "ship it" });
      const chatManager = new ChatSessionManager({
        runtime: {} as never,
        engineFactory: () => engine,
      });
      const t = makeTransport();
      const server = new AgentServer({ transport: t.transport, chatManager });
      cleanup.push(server);

      t.deliver({
        jsonrpc: "2.0",
        id: 1,
        method: Methods.Run,
        params: { sessionId: "goal-sess", task: "ask" },
      });
      await tick();

      const session = chatManager.get("goal-sess")!;
      expect(session.pendingApprovals.size).toBe(1);
      const pending = [...session.pendingApprovals.values()][0]!;
      const deadline = startedAt + USER_DECISION_TIMEOUT_MS;
      expect(pending.metadata.createdAt).toBe(startedAt);
      expect(pending.metadata.expiresAt).toBe(deadline);
      // Every user-facing decision has the same server-owned deadline.
      const askTimer = scheduled.find((s) => s.timeout === USER_DECISION_TIMEOUT_MS);
      expect(askTimer).toBeDefined();
      expect((server as any).approvalTimers.size).toBe(1);
      expect(state.answer).toBeUndefined();

      // Expiration retires the pending request without manufacturing consent.
      clockSpy.mockReturnValue(deadline);
      askTimer!.run();
      await tick();

      expect(session.pendingApprovals.size).toBe(0);
      expect((server as any).approvalTimers.size).toBe(0);
      expect(state.answer).toContain("No permission was granted");
      // The server also notifies clients so the stale ask card is dismissed.
      expect(
        t.sent.some(
          (m) =>
            m.method === Methods.ApprovalResolved &&
            m.params?.sessionId === "goal-sess" &&
            typeof m.params?.requestId === "string",
        ),
      ).toBe(true);
    } finally {
      timeoutSpy.mockRestore();
      clockSpy.mockRestore();
    }
  });

  it("names the asking tool call and reports how the question ended", async () => {
    const outcomes: unknown[] = [];
    let answer: string | undefined;
    let ask: ((q: string, opts?: AskUserOptions) => Promise<string>) | undefined;
    const engine = createFakeEngine({
      dispose: undefined,
      getComposition: undefined,
      getHookRegistry: undefined,
      getSessionManager: undefined,
      prepareSessionCloseFinalization: undefined,
      setAskUser(fn: (q: string, opts?: AskUserOptions) => Promise<string>) {
        ask = fn;
      },
      isHeadless: () => false,
      getGoal: () => undefined,
      async run(): Promise<EngineResult> {
        answer = await ask!("看到卡片了吗？", {
          toolCallId: "call-9",
          onOutcome: (outcome) => outcomes.push(outcome),
        });
        return result(answer, "outcome-sess");
      },
    });
    const chatManager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => engine,
    });
    const t = makeTransport();
    const server = new AgentServer({ transport: t.transport, chatManager });
    cleanup.push(server);

    t.deliver({
      jsonrpc: "2.0",
      id: 1,
      method: Methods.Run,
      params: { sessionId: "outcome-sess", task: "ask" },
    });
    await tick();

    const request = t.sent.find(
      (m) => m.method === Methods.ApprovalRequest && m.params?.request?.toolName === "__ask_user__",
    );
    expect(request?.params.request.args.toolCallId).toBe("call-9");
    // The runtime-only receiver never reaches clients.
    expect(JSON.stringify(request)).not.toContain("onOutcome");

    t.deliver({
      jsonrpc: "2.0",
      id: 2,
      method: Methods.Approve,
      params: {
        sessionId: "outcome-sess",
        requestId: request.params.requestId,
        decision: { approved: true, answer: "看到了" },
      },
    });
    for (let i = 0; i < 20 && answer === undefined; i++) await tick();

    expect(answer).toBe("看到了");
    expect(outcomes).toEqual([{ status: "answered", answer: "看到了" }]);
  });

  it("keeps the approval timeout for real tool approvals", async () => {
    const scheduled: Array<{ timeout: number | undefined; run: () => void }> = [];
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...args: any[]) => void,
      timeout?: number,
      ...args: any[]
    ) => {
      scheduled.push({ timeout, run: () => handler(...args) });
      return 1 as any;
    }) as unknown as typeof setTimeout);

    try {
      const t = makeTransport();
      const server = new AgentServer({
        transport: t.transport,
        engine: createFakeEngine({
          // Preserve the optional-capability fallbacks exercised by this fixture.
          dispose: undefined,
          getComposition: undefined,
          isHeadless: () => true,
        }),
      });
      cleanup.push(server);
      const request: ApprovalRequest = {
        toolName: "Bash",
        args: { command: "echo ok" },
        description: "echo ok",
        riskLevel: "medium",
      };

      const approval = (server as any).requestApprovalFromClient(
        request,
      ) as Promise<ApprovalResult>;

      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]!.timeout).toBe(USER_DECISION_TIMEOUT_MS);
      expect((server as any).approvalTimers.size).toBe(1);

      scheduled[0]!.run();
      await expect(approval).resolves.toEqual({
        approved: false,
        failure: "timed_out",
        reason: "approval timed out",
      });
      expect((server as any).approvalTimers.size).toBe(0);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
