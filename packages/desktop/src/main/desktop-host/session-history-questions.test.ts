import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { type StreamEvent } from "@cjhyy/code-shell-core";
import { createWorkspaceContext, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  sessionV3,
  sessionV3Notifications,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import { createSessionToolHost } from "@cjhyy/code-shell-core/extension";
import {
  externalRuntimeApprovalOptions,
  externalAskUser,
} from "../external-runtime-native-approvals.js";
import { randomUUID } from "node:crypto";
import { parseWorkerLine } from "../worker-line.js";
import {
  AgentServer,
  Engine,
  createClient,
  createInProcessTransport,
  createChatSessionManager,
} from "@cjhyy/code-shell-core";
import { questionConfig } from "./session-history-native-question.fixture.js";
import { HostApprovalState } from "./approval-state.js";
import { withExternalPrompt } from "../external-runtime-approval-turn.js";
import { externalDecisionMirror } from "../../shared/pending-approvals.js";
import { historyPorts, hello, result, failure } from "./session-history-ports.fixture.js";

const { fixture, cleanup, connect, storage } = historyPorts();
const open = "session-v2/sessions/open";

async function observePending(
  server: Parameters<typeof connect>[0],
  page: SessionV3Result<typeof open>,
  windowId = 8,
) {
  const frames: { method: string; params: unknown }[] = [];
  const viewer = connect(server, windowId, frames);
  result(await viewer("initialize", hello));
  const { hostId, sessionId } = page.session;
  const subscribe = "session-v2/sessions/subscribe";
  const { subscriptionId } = sessionV3[subscribe].result.parse(
    result(
      await viewer(subscribe, {
        hostId,
        sessionId,
        incarnation: page.incarnation,
        since: page.watermark,
        view: "summary",
      }),
    ),
  );
  const next = async (pending: typeof page.pending) => {
    const method = "session-v2/session/status";
    for (let i = 0; i < 100 && !frames.some((f) => f.method === method); i++) await Bun.sleep(10);
    const index = frames.findIndex((f) => f.method === method);
    expect(index).toBeGreaterThanOrEqual(0);
    const status = sessionV3Notifications[method].parse(frames.splice(index, 1)[0]!.params);
    expect(status).toMatchObject({ subscriptionId, status: { sessionId, pending } });
    expect(status.status.pending).toEqual(pending);
  };
  await next(page.pending);
  return async () => {
    await next({ questions: [], approvals: [] });
    result(await viewer("session-v2/sessions/unsubscribe", { hostId, subscriptionId }));
  };
}

test.each(["waiter", "project"])(
  "a foreign %s changing during every read leaves this session available",
  async (change) => {
    const f = await fixture();
    const { desktop, server } = f.endpoints(f.adapter, true, true);
    const other = connect(server, 4);
    result(await other("initialize", hello));
    result(await desktop("initialize", hello));
    f.turn("one", "demo");
    const before = sessionV3[open].result.parse(result(await desktop(open, f.address)));
    const { state } = f.manager.create(f.main, "fixture", "fixture");
    const sessionId = state.sessionId;
    const { projectId } = f.scope;
    cleanup.push(() =>
      rmSync(join(f.manager.getStorageDir(), sessionId), { recursive: true, force: true }),
    );
    f.manager.saveStateOrUpdateFields(state, {
      project: { projectId, mainRootId: f.rootId },
      sessionV2CreatedAt: state.startedAt,
    });
    expect(
      await storage().db.request("session-v2/register", {
        sessionId,
        projectId,
        createdAt: state.startedAt,
      }),
    ).toBe(true);
    const original = f.adapter.readHistory;
    let reads = 0;
    f.adapter.readHistory = async (cmd) => {
      const reply = await original(cmd);
      reads++;
      if (change === "waiter")
        f.decisions.open({ kind: "question", generation: 1, sessionId, requestId: "q" + reads });
      else
        result(
          await other("session-v2/sessions/updateMeta", {
            hostId: f.scope.hostId,
            sessionId,
            operationId: randomUUID(),
            customTitle: "other " + reads,
          }),
        );
      return reply;
    };
    expect(result(await desktop(open, f.address))).toEqual(before);
    expect(reads).toBe(1);
  },
);

test("verified bytes cannot substitute a tool, another approval or a different sync owner", async () => {
  const f = await fixture();
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  const { sessionId } = f.address,
    runId = "check";
  f.manager.startSessionRun(f.state, runId);
  const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
  journal.append({ type: "session_started", runId, sessionId, promptTokens: 0 });
  journal.append({
    type: "tool_use_start",
    runId,
    toolCall: { id: "plain", toolName: "Plain", args: {} },
  });
  for (const requestId of ["one", "two"]) {
    journal.append({
      type: "approval_requested",
      runId,
      requestId,
      toolName: "Plain",
      action: "review",
    } as never);
    f.decisions.open({
      sessionId,
      runId,
      requestId,
      recorded: true,
      generation: 1,
      kind: "approval",
    });
    journal.append({
      type: "tool_use_start",
      runId,
      toolCall: {
        id: "ask-" + requestId,
        toolName: "Ask",
        presentation: "question",
        args: { question: "same" },
      },
    });
    f.decisions.open({
      sessionId,
      runId,
      requestId: "q-" + requestId,
      toolCallId: "ask-" + requestId,
      generation: 1,
      kind: "question",
    });
  }
  const params = { ...f.address, initialTurnsPage: { itemsView: "full" } };
  result(await desktop(open, params));
  const original = f.adapter.readHistory;
  for (const mode of ["tool", "swap", "sync", "status", "owner", "agent", "missing", "duplicate"]) {
    f.adapter.readHistory = async (command) => {
      const reply = await original(command);
      if (reply.status !== "ok") throw Error("fixture");
      const page = sessionV3[open].result.parse(reply.result);
      const { approvals, questions } = page.pending;
      const items = page.turns[0]!.items!;
      const item = items.find((i) => i.itemId === "one")!;
      if (mode === "tool") approvals[0]!.itemId = "plain";
      if (mode === "swap" || mode === "sync") {
        const [a, b] = mode === "swap" ? approvals : questions;
        [a!.itemId, b!.itemId] = [b!.itemId, a!.itemId];
      }
      if (mode === "status") item.status = "completed";
      if (mode === "owner") item.parentItemId = "wrong";
      if (mode === "agent") item.source.agentId = "wrong";
      if (mode === "missing") approvals[0]!.itemId = "wrong";
      if (mode === "duplicate") items.push({ ...item });
      return {
        ...reply,
        result: page,
        bytes: Buffer.byteLength(JSON.stringify(page)),
      } as typeof reply;
    };
    failure(await desktop(open, params), -32603);
  }
});

test.each(["AskUserQuestion", "AskUserQuestionAsync"])(
  "the registered %s produces a readable question through the Host and MessagePort",
  async (name) => {
    const f = await fixture();
    const { desktop, server: gateway } = f.endpoints(f.adapter, true, true);
    result(await desktop("initialize", hello));
    const { sessionId } = f.address,
      runId = "registered";
    f.manager.startSessionRun(f.state, runId);
    const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
    journal.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
    const live = new HostApprovalState(() => true, Date.now, {
      decisions: f.decisions,
      publish: () => true,
    });
    const asked = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const requestId = "requested";
    const events: StreamEvent[] = [];
    const announce = (question: string, toolCallId?: string, asynchronous?: boolean) => {
      live.observe(
        parseWorkerLine(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "agent/approvalRequest",
            params: {
              sessionId,
              runId,
              requestId,
              request: { toolName: "__ask_user__", args: { question, toolCallId, asynchronous } },
            },
          }),
        ),
      );
      asked.resolve();
    };
    const host = createSessionToolHost({
      businessSessionId: sessionId,
      cwd: f.main,
      registry: new ToolRegistry(),
      permissionMode: "default",
      presetRules: [{ tool: name, decision: "allow" }],
      projectTrusted: true,
      planMode: false,
      exposure: { mode: "allowlist", toolNames: new Set([name]) },
      visibility: { cwd: f.main, hasGoal: false, host: "desktop", isSubAgent: false },
      contextOverrides: {
        streamCallback(event) {
          events.push(event);
          journal.append({ ...event, runId });
        },
        askUser: async (q, opts) => {
          announce(q, opts?.toolCallId);
          await resume.promise;
          opts?.onOutcome?.({ status: "answered", answer: "ok" });
          return "ok";
        },
        askUserAsync: async (q, opts) => {
          announce(q, opts?.toolCallId, true);
          opts?.onOutcome?.({ status: "asked", requestId });
          return "receipt";
        },
      },
    });
    let settledNotice: (() => Promise<void>) | undefined;
    const running = host.execute({ id: "actual-call", name, input: { question: "choose" } });
    const asynchronous = name.endsWith("Async");
    try {
      await Promise.race([asked.promise, running]);
      if (asynchronous) await running;
      expect(f.decisions.counts(sessionId).pendingQuestions).toBe(1);
      for (const itemsView of ["summary", "full"]) {
        const page = sessionV3[open].result.parse(
          result(await desktop(open, { ...f.address, initialTurnsPage: { itemsView } })),
        );
        expect(page.pending.questions).toEqual([
          { requestId, turnId: runId, itemId: "actual-call" },
        ]);
        if (itemsView === "summary") settledNotice = await observePending(gateway, page);
        expect(page.turns[0]!.items).toMatchObject([
          {
            type: "question",
            status: asynchronous ? "waiting" : "inProgress",
            args: { value: { question: "choose" } },
          },
        ]);
      }
    } finally {
      resume.resolve();
      await running;
      await host.dispose();
    }
    expect(events.filter((e) => e.type === "tool_use_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "tool_result")).toMatchObject([
      { result: { id: "actual-call", presentation: "question" } },
    ]);
    live.observe(
      parseWorkerLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "agent/approvalResolved",
          params: { sessionId, requestId },
        }),
      ),
    );
    if (asynchronous)
      journal.append({
        type: "session_user_message",
        runId,
        sessionId,
        text: "reply",
        clientMessageId: "ask-user-" + requestId,
        asyncAnswer: { requestId, answer: "ok" },
      });
    const settled = sessionV3[open].result.parse(
      result(await desktop(open, { ...f.address, initialTurnsPage: { itemsView: "full" } })),
    );
    expect(settled.pending.questions).toEqual([]);
    await settledNotice!();
    expect(settled.turns[0]!.items![0]).toMatchObject({
      type: "question",
      status: "completed",
      answer: { text: "ok" },
    });
  },
);

test.each(["codex", "host"])(
  "interactive %s questions without underlying calls create distinct addressable records",
  async (source) => {
    const f = await fixture();
    const { desktop, server: gateway } = f.endpoints(f.adapter, true, true);
    result(await desktop("initialize", hello));
    const { sessionId } = f.address,
      runId = "original";
    f.manager.startSessionRun(f.state, runId);
    const journal = new SessionOutputJournal(f.manager.getStorageDir(), sessionId, runId);
    journal.append({ type: "session_started", sessionId, runId, promptTokens: 0 });
    const live = new HostApprovalState(() => true, Date.now, {
      decisions: f.decisions,
      publish: () => true,
    });
    const mirror = externalDecisionMirror(async (_, event) => {
      live.native["approvals/external"](event as never, { assertCurrent() {} } as never);
      return undefined as never;
    });
    const signal = new AbortController();
    const capture = () => ({
      current: () => !signal.signal.aborted,
      signal: signal.signal,
      origin: { runId, generation: 1 },
    });
    const calls: string[] = [];
    const onEvent = (event: StreamEvent) => {
      journal.append({ ...event, runId });
      return event.type === "tool_use_start" ? signal.signal : true;
    };
    const ask: Parameters<typeof externalRuntimeApprovalOptions>[0]["ask"] = async (card, opts) =>
      withExternalPrompt(sessionId, opts?.attempt, async (origin) => {
        const requestId = "r" + calls.length;
        const args = structuredClone(card.args) as { toolCallId: string };
        expect(args.toolCallId).toBeString();
        calls.push(args.toolCallId);
        mirror({
          type: "requested",
          sessionId,
          requestId,
          origin,
          expiresAt: Date.now() + 30000,
          ownerWebContentsId: 1,
          request: card as never,
        });
        const page = sessionV3[open].result.parse(result(await desktop(open, f.address)));
        expect(page.pending.questions).toEqual([
          { requestId, turnId: runId, itemId: args.toolCallId },
        ]);
        const settledNotice = await observePending(gateway, page, 8 + calls.length);
        expect(page.turns[0]?.items).toMatchObject([
          { type: "question", status: "inProgress", toolCallId: args.toolCallId },
        ]);
        mirror({
          type: "resolved",
          sessionId,
          requestId,
          origin,
          ownerWebContentsId: 1,
          approved: true,
          cause: "answered",
        } as never);
        await settledNotice();
        return { approved: true, answer: "choice" };
      });
    if (source === "codex") {
      const { hooks } = externalRuntimeApprovalOptions({
        sessionId,
        policy: {} as never,
        readOnly: false,
        current: () => true,
        capture,
        ask,
        onEvent,
      });
      expect(
        await hooks!.onUserInput!({
          method: "item/tool/requestUserInput",
          params: {
            itemId: "provider-item",
            turnId: "provider-turn",
            questions: [
              { id: "a", question: "?" },
              { id: "b", question: "?" },
            ],
          },
        }),
      ).toEqual({ answers: { a: { answers: ["choice"] }, b: { answers: ["choice"] } } });
    } else {
      const prompt = externalAskUser(
        sessionId,
        (_id, card, opts) => ask(card, opts),
        capture,
        onEvent,
      );
      for (let i = 0; i < 2; i++) await prompt("?");
    }
    expect(new Set(calls).size).toBe(2);
    const page = sessionV3[open].result.parse(
      result(await desktop(open, { ...f.address, initialTurnsPage: { itemsView: "full" } })),
    );
    expect(page.pending.questions).toEqual([]);
    expect(page.turns[0]?.items).toMatchObject(
      calls.map((toolCallId) => ({
        type: "question",
        toolCallId,
        status: "completed",
        answer: { text: "choice" },
      })),
    );
  },
);

test("a registered Host call keeps its id and local outcome callback out of the cloned prompt", async () => {
  const signal = new AbortController();
  const ends: unknown[] = [];
  const events: StreamEvent[] = [];
  const prompt = externalAskUser(
    "session",
    async (_id, card) => {
      expect(structuredClone(card.args)).toEqual({ question: "choose", toolCallId: "real" });
      return { approved: true, answer: "choice" };
    },
    () => ({ current: () => true, signal: signal.signal, origin: { runId: "run", generation: 1 } }),
    (e) => events.push(e),
  );
  expect(
    await prompt("choose", { toolCallId: "real", onOutcome: (value) => ends.push(value) }),
  ).toBe("choice");
  expect(ends).toEqual([{ status: "answered", answer: "choice" }]);
  expect(events).toEqual([]);
});

test("a Codex question requires recorded output before asking and answering", async () => {
  for (const missing of ["start", "result"]) {
    const signal = new AbortController();
    let sent = 0;
    const { hooks } = externalRuntimeApprovalOptions({
      sessionId: "session",
      readOnly: false,
      policy: {} as never,
      current: () => true,
      capture: () => ({
        current: () => true,
        signal: signal.signal,
        origin: { runId: "run", generation: 1 },
      }),
      onEvent: (e) =>
        e.type === "tool_use_start" && missing !== "start" ? signal.signal : undefined,
      ask: async () => {
        sent++;
        return { approved: true, answer: "choice" };
      },
    });
    const answer = await hooks!.onUserInput!({
      method: "item/tool/requestUserInput",
      params: { questions: [{ id: "a", question: "choose" }] },
    });
    expect(answer).toEqual({ answers: {} });
    expect(sent).toBe(missing === "result" ? 1 : 0);
  }
});

test.each(["timed_out", "unavailable", "cancelled"] as const)(
  "external %s keeps the original terminal outcome",
  async (cause) => {
    const signal = new AbortController();
    const events: StreamEvent[] = [];
    const ask = externalAskUser(
      "session",
      async (_id, card) => ({ approved: false, ...(card.reportFailure ? { failure: cause } : {}) }),
      () => ({
        current: () => true,
        signal: signal.signal,
        origin: { runId: "run", generation: 1 },
      }),
      (event) => {
        events.push(event);
        return event.type === "tool_use_start" ? signal.signal : true;
      },
    );
    await ask("choose");
    expect(events).toMatchObject([
      { type: "tool_use_start", runId: "run" },
      {
        type: "tool_result",
        runId: "run",
        result: { question: { status: cause === "timed_out" ? "timed_out" : "cancelled" } },
      },
    ]);
  },
);

test.each(["AskUserQuestion", "AskUserQuestionAsync"])(
  "native Engine journal to first page for %s",
  async (name) => {
    const f = await fixture();
    const { desktop, server: gateway } = f.endpoints(f.adapter, true, true);
    result(await desktop("initialize", hello));
    const { sessionId } = f.address;
    const live = new HostApprovalState(() => true, Date.now, {
      decisions: f.decisions,
      publish: () => true,
    });
    const asked = Promise.withResolvers<void>();
    const asynchronous = name === "AskUserQuestionAsync";
    const sessionStorageDir = f.manager.getStorageDir();
    const [transport, peer] = createInProcessTransport();
    const chatManager = createChatSessionManager({
      sessionStorageDir,
      runtime: {} as never,
      engineFactory: () => {
        const engine = new Engine(questionConfig(f.main, sessionStorageDir, name));
        engine.getHookRegistry().clear();
        return engine;
      },
    });
    const server = new AgentServer({ transport, chatManager });
    peer.onMessage((message) => live.observe(parseWorkerLine(JSON.stringify(message))));
    const client = createClient({ transport: peer });
    const close = async () => {
      await server.close();
      client.close();
      await chatManager.closeAllAsync();
    };
    const events: StreamEvent[] = [];
    let requestId: string | undefined;
    let runId: string | undefined;
    client.onStreamEvent(({ event }) => {
      events.push(event);
      if (event.type === "session_started") runId = event.runId;
    });
    client.onApprovalRequest((id, request) => {
      if (request.toolName !== "__ask_user__") throw Error("Unexpected prompt");
      requestId = id;
      asked.resolve();
    });
    const running = client.run({
      task: "demo",
      sessionId,
      cwd: f.main,
      workspaceContext: createWorkspaceContext({
        projectId: f.scope.projectId,
        projectRevision: 1,
        sessionMainRootId: f.rootId,
        roots: [{ id: f.rootId, path: f.main, role: "primary" }],
      }),
      behaviorMode: "fixture",
    });
    try {
      await Promise.race([asked.promise, running]);
      if (asynchronous) await running;
      expect(
        events.filter((e) => e.type === "tool_use_start").map((e) => e.toolCall.toolName),
      ).toEqual([name]);
      expect(runId).toBeString();
      for (const itemsView of ["summary", "full"]) {
        const page = sessionV3[open].result.parse(
          result(await desktop(open, { ...f.address, initialTurnsPage: { itemsView } })),
        );
        expect(page.pending.questions).toEqual([
          { requestId, turnId: runId, itemId: "native-call" },
        ]);
        if (itemsView === "summary") await observePending(gateway, page);
        expect(page.turns[0]!.items!.find((i) => i.itemId === "native-call")).toMatchObject({
          type: "question",
          status: asynchronous ? "waiting" : "inProgress",
          args: { value: { question: "choose" } },
        });
      }
    } finally {
      try {
        if (!asynchronous && requestId)
          await client.approve(sessionId, requestId, { approved: true, answer: "ok" });
        await running;
      } finally {
        await close();
      }
    }
    expect(
      events.filter((e) => e.type === "tool_result" && e.result.id === "native-call"),
    ).toMatchObject([
      {
        result: {
          presentation: "question",
          question: { status: asynchronous ? "asked" : "answered" },
        },
      },
    ]);
  },
);
