import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ChildHostBindings,
  ChildHostBindingsFactory,
  EngineRunOptions,
} from "../engine/types.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { notificationQueue } from "../tool-system/builtin/agent-notifications.js";
import type { AskUserOptions } from "../tool-system/context.js";
import { ApprovalRouter, type ApprovalRequestOptions } from "../tool-system/permission.js";
import type { ApprovalRequest } from "../types.js";
import type { ChatSession, TurnOpts } from "./chat-session.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { Methods } from "./types.js";

// Synthetic placeholder data only.
const member = "member";
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
  notificationQueue.reset();
});

type Ask = (question: string, opts?: AskUserOptions) => Promise<string>;
type Turn = { runId: string; prompt(): Promise<unknown>; ask: Ask; askAsync: Ask; child(): Child };
type Child = ChildHostBindings;

/** A member's Session. `turn` is what its model does in every run. */
async function open(turn: (at: Turn) => Promise<unknown> | void) {
  const cwd = mkdtempSync(join(tmpdir(), "request-assignment-"));
  const hooks = {} as { ask: Ask; askAsync: Ask; child: ChildHostBindingsFactory };
  const request = (sessionId: string): ApprovalRequest => ({
    ...{ sessionId, toolName: "Bash", args: {}, description: "placeholder", riskLevel: "high" },
  });
  const sent: any[] = [];
  const router = new ApprovalRouter();
  let runs = 0;
  const engine = createFakeEngine({
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,
    resolveSessionRunWorkspace: undefined,
    isGoalContinuationBlocked: undefined,
    dispose() {},
    isHeadless: () => false,
    setAskUser: (ask: Ask) => void (hooks.ask = ask),
    setAskUserAsync: (ask: Ask) => void (hooks.askAsync = ask),
    setChildHostBindings: (bind: ChildHostBindingsFactory) => void (hooks.child = bind),
    async run(_task: string, options: EngineRunOptions) {
      const runId = `run-${++runs}`;
      options.onStream?.({
        ...{ type: "session_started", sessionId: member, promptTokens: 0, runId },
      });
      await turn({
        ...{ runId, ask: hooks.ask, askAsync: hooks.askAsync },
        prompt,
        child() {
          const child = hooks.child({ parentSessionId: member, sessionId: "sub", agentId: "a" });
          child.activate?.();
          cleanup.push(() => child.dispose());
          return child;
        },
      });
      const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
      return { text: "ok", reason: "completed", sessionId: member, turnCount: 1, usage };
    },
  });
  const manager = new ChatSessionManager({
    ...{ runtime: {} as never, dataRoot: cwd, engineFactory: () => engine },
  });
  const server = new AgentServer({
    ...{ chatManager: manager, connectionId: "owner", approvalRouter: router },
    sessionDiskRoot: join(cwd, "sessions"),
    transport: { send: (frame) => sent.push(frame), onMessage() {}, close() {} },
  });
  const session: ChatSession = await manager.getOrCreate(member, {});
  router.register(member, "owner");
  (server as any).wireInteractiveSession(session, member);
  cleanup.push(async () => {
    (server as any).cancelSessionApprovals(session);
    await server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const prompt = (options?: ApprovalRequestOptions): Promise<unknown> =>
    (server as any).requestApprovalFromClient(
      ...[request(member), router.current(member), undefined, options],
    );
  const run = (opts: Partial<TurnOpts> = {}) =>
    session.enqueueTurn("work", { approvalRouter: router, ...opts });
  return {
    ...{ session, prompt, run },
    assigned: () =>
      run({
        trigger: "host_message",
        teamAssignment: { teamId: "team.a", answered: 0, unanswered: 0, approved: 0, denied: 0 },
      }),
    requests: () =>
      sent
        .filter((frame) => frame.method === Methods.ApprovalRequest && !frame.params.childHost)
        .map((frame) => frame.params),
    answer: (params: any) =>
      (server as any).handleApprove({
        ...{ jsonrpc: "2.0", id: params.requestId },
        params: { ...params, request: undefined, decision: { approved: true, answer: "yes" } },
      }),
  };
}

async function until(done: () => boolean) {
  for (const end = Date.now() + 2_000; !done(); ) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const everyKind = async (at: Turn) => {
  const child = at.child();
  await at.askAsync("later?");
  await Promise.all([
    at.prompt(),
    at.ask("which?", { toolCallId: "call" }),
    child.approvalBackend!.requestApproval({
      ...{ sessionId: "sub", toolName: "Bash", args: {} },
      ...{ description: "placeholder", riskLevel: "high" },
    }),
    child.askUser!("sub?"),
  ]);
};

test("every request of an assignment run names the team, with the run the Host checks", async () => {
  const f = await open(everyKind);
  const turn = f.assigned();
  await until(() => f.requests().length === 5);
  for (const request of f.requests())
    expect(request).toMatchObject({ runId: "run-1", assignment: { teamId: "team.a" } });
  expect(f.requests().filter((request) => request.sourceSessionId === "sub")).toHaveLength(2);
  for (const request of f.requests()) await f.answer(request);
  await turn;
});

test("a private turn of the same member names no team", async () => {
  const f = await open(everyKind);
  const turn = f.run();
  await until(() => f.requests().length === 5);
  for (const request of f.requests()) {
    expect(request.runId).toBe("run-1");
    expect(request).not.toHaveProperty("assignment");
  }
  for (const request of f.requests()) await f.answer(request);
  await turn;
});

test("a question kept open is announced again with its assignment", async () => {
  const f = await open((at) => at.ask("which?", { toolCallId: "call", autoResolveMs: 60_000 }));
  const turn = f.assigned();
  await until(() => f.requests().length === 1);
  f.session.pendingApprovals.get(f.requests()[0].requestId)!.keepWaiting!();
  const [dated, open_] = f.requests();
  expect(open_.expiresAt).toBeUndefined();
  expect(open_).toMatchObject({
    ...{ requestId: dated.requestId, runId: "run-1", assignment: { teamId: "team.a" } },
  });
  await f.answer(dated);
  await turn;
});

test("a turn that a background result starts is not the assignment", async () => {
  const f = await open((at) => at.prompt());
  const turn = f.assigned();
  await until(() => f.requests().length === 1);
  await f.answer(f.requests()[0]);
  await turn;
  notificationQueue.enqueue(
    {
      ...{ agentId: "bg", name: "background shell", description: "done" },
      ...{ status: "completed", enqueuedAt: 1 },
    },
    member,
  );
  await until(() => f.requests().length === 2);
  expect(f.requests()[0]).toMatchObject({ runId: "run-1", assignment: { teamId: "team.a" } });
  expect(f.requests()[1].runId).toBe("run-2");
  expect(f.requests()[1]).not.toHaveProperty("assignment");
  await f.answer(f.requests()[1]);
});

test("work that outlived the assignment does not borrow the marker of a later one", async () => {
  const f = await open((at) => at.prompt());
  const turn = f.assigned();
  await until(() => f.requests().length === 1);
  const late = f.prompt({ origin: { runId: "run-0", detached: true } });
  expect(f.requests()[1]).toMatchObject({ runId: "run-0" });
  expect(f.requests()[1]).not.toHaveProperty("assignment");
  for (const request of f.requests()) await f.answer(request);
  await Promise.all([turn, late]);
});
