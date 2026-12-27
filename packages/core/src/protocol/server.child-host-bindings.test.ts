import { createFakeEngine } from "../testing/create-fake-engine.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import type { ChildHostBindings, ChildHostBindingsFactory } from "../engine/types.js";
import type { ApprovalRequest } from "../types.js";
import { ApprovalRouter } from "../tool-system/permission.js";
import { AgentServer } from "./server.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { Methods, USER_DECISION_TIMEOUT_MS } from "./types.js";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function setup() {
  const sent: any[] = [];
  let factory!: ChildHostBindingsFactory;
  let receive!: (message: any) => void;
  const engine = createFakeEngine({
    // Preserve the optional-capability fallbacks exercised by this fixture.
    getHookRegistry: undefined,
    getSessionManager: undefined,
    prepareSessionCloseFinalization: undefined,

    isHeadless: () => false,
    dispose() {},
    setChildHostBindings(fn: ChildHostBindingsFactory) {
      factory = fn;
    },
  });
  const manager = new ChatSessionManager({ runtime: {} as never, engineFactory: () => engine });
  const router = new ApprovalRouter();
  const server = new AgentServer({
    chatManager: manager,
    approvalRouter: router,
    connectionId: "host-a",
    transport: {
      send(message) {
        sent.push(message);
      },
      onMessage(fn) {
        receive = fn;
      },
      close() {},
    } as any,
  });
  cleanup.push(async () => {
    // disconnect only releases approval ownership; close also unsubscribes the
    // process-wide background mailbox and closes the resident parent session.
    server.close();
    await manager.closeAllAsync();
    expect(manager.sessionCount()).toBe(0);
  });
  const session = await manager.getOrCreate("child-host-parent", {});
  router.register("child-host-parent", "host-a");
  (server as any).wireInteractiveSession(session, "child-host-parent");
  function child(id: string, signal?: AbortSignal) {
    const binding = factory({ parentSessionId: "child-host-parent", sessionId: id, signal });
    binding.activate?.();
    cleanup.push(() => binding.dispose());
    return binding;
  }
  function approve(message: any, decision: any = { approved: true }, overrides = {}) {
    receive({
      jsonrpc: "2.0",
      id: `approve-${sent.length}`,
      method: Methods.Approve,
      params: {
        connectionId: message.params.connectionId,
        sessionId: message.params.sessionId,
        generation: message.params.generation,
        requestId: message.params.requestId,
        decision,
        ...overrides,
      },
    });
  }
  function requests(toolName: string) {
    return sent.filter(
      (m) =>
        m.method === Methods.ApprovalRequest &&
        m.params.request.toolName === toolName &&
        !m.params.childHost?.activate,
    );
  }
  return { child, factory, receive, manager, router, session, server, sent, approve, requests };
}
function permission(child: ChildHostBindings, sessionId: string, toolName = "Bash") {
  return child.approvalBackend!.requestApproval({
    sessionId,
    toolName,
    args: { command: "rm protected.txt" },
    description: "child request",
    riskLevel: "high",
  } satisfies ApprovalRequest);
}

describe("child host bindings", () => {
  test("routes child approvals through the parent owner, keeps caches isolated, rejects stale replies", async () => {
    const p = await setup();
    const a = p.child("child-a");
    const b = p.child("child-b");
    const first = permission(a, "child-a");
    await tick();
    const req = p.requests("Bash")[0];
    expect(req.params).toMatchObject({ sessionId: "child-host-parent", connectionId: "host-a" });
    expect(req.params.request.sessionId).toBe("child-a");
    expect(p.session.pendingApprovals.get(req.params.requestId)?.metadata.sourceSessionId).toBe(
      "child-a",
    );
    expect(p.manager.get("child-a")).toBeUndefined();
    p.approve(req, { approved: true }, { generation: req.params.generation + 1 });
    await tick();
    expect(p.session.pendingApprovals.size).toBe(1);
    p.approve(req, { approved: true, always: true, scope: "session" });
    expect((await first).approved).toBe(true);
    expect((await permission(a, "child-a")).approved).toBe(true);
    expect(p.requests("Bash")).toHaveLength(1);
    const sibling = permission(b, "child-b");
    await tick();
    expect(p.requests("Bash")).toHaveLength(2);
    p.approve(p.requests("Bash")[1], { approved: false });
    expect((await sibling).approved).toBe(false);
    p.router.release("child-host-parent", "host-a");
    p.router.register("child-host-parent", "host-a");
    expect(await permission(a, "child-a")).toMatchObject({
      approved: false,
      failure: "owner_lost",
    });
    expect(p.requests("Bash")).toHaveLength(2);
  });

  test("provides a child browser target and cancels only that child's pending host requests", async () => {
    const p = await setup();
    const controller = new AbortController();
    const a = p.child("child-a", controller.signal);
    const b = p.child("child-b");
    const page = a.browserBridge!.navigate("https://example.com");
    const siblingQuestion = b.askUser!("continue?");
    const action = p.requests("__browser_action__")[0];
    expect(action.params.childHost).toMatchObject({ sourceSessionId: "child-a" });
    expect(action.params.childHost.bindingId).toBeTruthy();
    expect(action.params.request.args).toEqual({
      action: "navigate",
      url: "https://example.com",
      expiresAt: expect.any(Number),
    });
    expect(p.session.pendingApprovals.size).toBe(2);
    controller.abort();
    expect(await page).toMatchObject({ ok: false, failure: "cancelled" });
    expect(p.session.pendingApprovals.size).toBe(1);
    const release = p.requests("__browser_action__")[1];
    expect(release.params.childHost).toEqual({ ...action.params.childHost, release: true });
    p.approve(p.requests("__ask_user__")[0], { approved: true, answer: "yes" });
    expect(await siblingQuestion).toBe("yes");
    expect(await a.browserBridge!.navigate("https://example.com/late")).toMatchObject({
      ok: false,
      failure: "cancelled",
    });
    const resumed = p.child("child-a");
    const resumedPage = resumed.browserBridge!.navigate("https://example.com/resumed");
    const resumedAction = p.requests("__browser_action__")[2];
    expect(resumedAction.params.childHost.bindingId).not.toBe(action.params.childHost.bindingId);
    p.approve(resumedAction, { approved: true, answer: JSON.stringify({ ok: true }) });
    expect(await resumedPage).toMatchObject({ ok: true });
  });

  test("routes explicit browser tab requests under the same child binding", async () => {
    const p = await setup();
    const stop = new AbortController();
    const browser = p.child("child-tab", stop.signal).browserBridge!;
    const listing = browser.listTabs();
    const [list] = p.requests("__browser_action__");
    expect(list.params).toMatchObject({
      sessionId: "child-host-parent",
      connectionId: "host-a",
      childHost: { sourceSessionId: "child-tab" },
      request: { args: { action: "listTabs" } },
    });
    const tab = { tabId: "own", url: "about:blank", title: "Synthetic", active: true };
    p.approve(list, { approved: true, answer: JSON.stringify([tab]) });
    expect(await listing).toEqual([tab]);

    const selecting = browser.switchTab("unavailable");
    const select = p.requests("__browser_action__")[1];
    expect(select.params.childHost).toEqual(list.params.childHost);
    expect(select.params.request.args).toEqual({
      action: "switchTab",
      tabId: "unavailable",
      expiresAt: expect.any(Number),
    });
    const refusal = { ok: false, code: "FAILED", detail: "tab not found" };
    p.approve(select, { approved: true, answer: JSON.stringify(refusal) });
    expect(await selecting).toEqual(refusal);

    const pending = browser.switchTab(tab.tabId);
    stop.abort();
    expect(await pending).toMatchObject({ ok: false, failure: "cancelled" });
  });

  test("a legacy child owner cannot hijack restored approvals and activation precedes browser actions", async () => {
    const p = await setup();
    p.router.register("restored-child", "host-a");
    const child = p.child("restored-child");
    const activation = p.sent.find((m) => m.params?.childHost?.activate);
    expect(activation.params.childHost.sourceSessionId).toBe("restored-child");
    const pending = permission(child, "restored-child");
    await tick();
    const req = p.requests("Bash")[0];
    expect(req.params.sessionId).toBe("child-host-parent");
    p.approve(req);
    expect((await pending).approved).toBe(true);
    expect(p.manager.get("restored-child")).toBeUndefined();
  });

  test("aborts queued approvals without another prompt and reports host loss truthfully", async () => {
    const p = await setup();
    const child = p.child("child-a");
    const first = permission(child, "child-a");
    const second = permission(child, "child-a", "mcp__browser__list_pages");
    await tick();
    p.router.release("child-host-parent", "host-a", "connection disconnected");
    expect(await first).toMatchObject({ approved: false, failure: "owner_lost" });
    expect(await second).toMatchObject({ approved: false, failure: "owner_lost" });
    expect(p.requests("mcp__browser__list_pages")).toHaveLength(0);
    expect(p.session.pendingApprovals.size).toBe(0);
  });

  test("closing the parent refuses what its children ask for and marks only those that asked", async () => {
    const p = await setup();
    const reason = "the parent session was closed, so nobody can approve or answer this";
    const ask = (child: ChildHostBindings, id: string) =>
      Promise.all([
        permission(child, id),
        child.askUser!("Which one?"),
        child.browserBridge!.navigate("https://example.com"),
        child.injectCredentialToBrowser!("example"),
      ]);
    const refused = [
      { approved: false, failure: "session_closed", reason },
      expect.stringContaining(reason),
      { ok: false, failure: "session_closed", detail: expect.any(String) },
      { ok: false, error: expect.any(String) },
    ];
    const waiting = p.child("child-waiting");
    const later = p.child("child-later");
    const stop = new AbortController();
    const stopped = p.child("child-stopped", stop.signal);
    const open = ask(waiting, "child-waiting");
    void permission(stopped, "child-stopped");
    await tick();
    stop.abort();

    p.receive({
      jsonrpc: "2.0",
      id: "close",
      method: Methods.CloseSession,
      params: { sessionId: "child-host-parent" },
    });
    expect(await open).toMatchObject(refused);
    expect(waiting.unanswered!()).toBe(reason);
    expect(later.unanswered!()).toBeUndefined();
    expect(await ask(later, "child-later")).toMatchObject(refused);
    expect(later.unanswered!()).toBe(reason);
    expect(stopped.unanswered!()).toBeUndefined();
  });

  test("cleans up expired child tool approvals and preserves the timeout reason", async () => {
    const p = await setup();
    const setTimeoutOriginal = globalThis.setTimeout;
    const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...args: any[]) => void,
      timeout?: number,
      ...args: any[]
    ) =>
      setTimeoutOriginal(
        handler,
        timeout === USER_DECISION_TIMEOUT_MS ? 5 : timeout,
        ...args,
      )) as typeof setTimeout);
    try {
      expect(await permission(p.child("child-a"), "child-a")).toMatchObject({
        approved: false,
        failure: "timed_out",
      });
      expect(p.session.pendingApprovals.size).toBe(0);
      expect((p.server as any).approvalTimers.size).toBe(0);
    } finally {
      timerSpy.mockRestore();
    }
  });
});

test("resumed child question carries the actual agent owner through keepWaiting", async () => {
  const p = await setup();
  let run = "parent-run";
  Object.defineProperty(p.session, "activeRunId", { configurable: true, get: () => run });
  const child = p.factory({
    parentSessionId: "child-host-parent",
    sessionId: "resumed",
    agentId: "current-agent",
  });
  child.activate?.();
  try {
    const answer = child.askUser!("?", { toolCallId: "ask", autoResolveMs: 10000 });
    await tick();
    const message = p.requests("__ask_user__")[0];
    expect(message.params).toMatchObject({
      runId: "parent-run",
      sourceSessionId: "resumed",
      agentId: "current-agent",
    });
    const { connectionId, sessionId, generation, requestId } = message.params;
    expect(message.params.expiresAt).toBeNumber();
    run = "later";
    p.receive({
      jsonrpc: "2.0",
      id: "keep",
      method: Methods.ApprovalKeepWaiting,
      params: { connectionId, sessionId, generation, requestId },
    });
    await tick();
    const next = p.requests("__ask_user__")[1];
    expect(next.params).toMatchObject({
      requestId,
      runId: "parent-run",
      sourceSessionId: "resumed",
      agentId: "current-agent",
    });
    expect(next.params.expiresAt).toBeUndefined();
    p.approve(next, { approved: true, answer: "demo" });
    expect(await answer).toBe("demo");
  } finally {
    Reflect.deleteProperty(p.session, "activeRunId");
    child.dispose();
  }
});

test("a child host question without a tool invocation publishes its own start and ending", async () => {
  const p = await setup();
  Object.defineProperty(p.session, "activeRunId", { configurable: true, get: () => "child-run" });
  const child = p.factory({
    parentSessionId: "child-host-parent",
    sessionId: "resumed",
    agentId: "agent",
  });
  child.activate?.();
  try {
    const answer = child.askUser!("choose", { header: "choice" });
    await tick();
    const req = p.requests("__ask_user__")[0];
    p.approve(req, { approved: true, answer: "ok" });
    expect(await answer).toBe("ok");
    const id = req.params.request.args.toolCallId;
    expect(id).toBeString();
    const events = p.sent
      .filter((m) => m.method === Methods.StreamEvent)
      .map((m) => m.params.event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_use_start",
        runId: "child-run",
        agentId: "agent",
        toolCall: expect.objectContaining({ id, presentation: "question" }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_result",
        runId: "child-run",
        agentId: "agent",
        result: expect.objectContaining({
          id,
          presentation: "question",
          question: { status: "answered", answer: "ok" },
        }),
      }),
    );
  } finally {
    Reflect.deleteProperty(p.session, "activeRunId");
    child.dispose();
  }
});
