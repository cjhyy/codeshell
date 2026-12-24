import { OutputHistoryFence } from "../../shared/output-history-fence.js";
import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import { prepareAgentRunMetadata } from "../agent-run-metadata.js";
import { HostPortAuthority, HostSessionAuthority } from "./authority.js";
import {
  captureRendererRunFacts,
  rendererRunFactReader,
  type RendererRunFacts,
} from "./renderer-run-facts.js";
import { ingressMethods } from "./ingress-methods.js";
import { SessionCommandQueue } from "@cjhyy/code-shell-host/session-v2";
import { DesktopHostErrors, type DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";
import { DesktopHostServer, WorkerCommandError, type DesktopHostMethod } from "./server.js";

test("Host rewrites workbench trust from native facts for this exact session and cwd", () => {
  const facts: RendererRunFacts = {};
  const raw = JSON.stringify({
    jsonrpc: "2.0",
    id: "owned",
    method: "agent/run",
    params: {
      sessionId: "session",
      cwd: "/temporary",
      projectTrusted: true,
      task: "run",
      workspaceContext: { projectId: "caller-supplied" },
    },
  });
  const meta = { origin: "renderer" as const, producer: "agent:msg" };
  const expected = prepareAgentRunMetadata(
    raw,
    meta,
    captureRendererRunFacts(
      {
        lookupSession: () => undefined,
        isNoRepoCwd: (path) => path === "/temporary",
        isProjectTrusted: () => false,
      },
      facts,
    ),
  );
  const actual = prepareAgentRunMetadata(raw, meta, rendererRunFactReader(facts));
  expect(actual.outLine).toBe(expected.outLine);
  expect(JSON.parse(actual.outLine).params.projectTrusted).toBe(false);
  expect(JSON.parse(actual.outLine).params.workspaceContext).toBeUndefined();
  expect(() =>
    prepareAgentRunMetadata(
      raw.replace("/temporary", "/elsewhere"),
      meta,
      rendererRunFactReader(facts),
    ),
  ).toThrow();
});

test("admission allows only the initial claim and rejects owner and deletion ABA", () => {
  const sessions = new HostSessionAuthority();
  const a = sessions.captureAdmission("new", 1);
  const b = sessions.captureAdmission("new", 2);
  sessions.setOwner("new", 1);
  expect(() => a.assertCurrent()).not.toThrow();
  expect(() => b.assertCurrent()).toThrow();
  sessions.setOwner("new", null);
  sessions.setOwner("new", 1);
  expect(() => a.assertCurrent()).toThrow();
  const current = sessions.captureAdmission("new", 1);
  sessions.setDeleting("new", true);
  sessions.setDeleting("new", false);
  expect(() => current.assertCurrent()).toThrow();
  a.release?.();
  b.release?.();
});

test("only external lifecycle requests cross their own provider's single explicit release", () => {
  const sessions = new HostSessionAuthority();
  const id = "session";
  sessions.setOwner(id, 1);
  const lifecycle = () => sessions.captureAdmission(id, 1, true);
  const replacement = lifecycle();
  const send = sessions.captureAdmission(id, 1);
  expect(() => sessions.captureAdmission(id, 2, true)).toThrow();
  sessions.setOwner(id, null, true);
  sessions.setOwner(id, 1);
  replacement.assertCurrent();
  expect(() => send.assertCurrent()).toThrow();
  sessions.setOwner(id, null, true);
  expect(() => replacement.assertCurrent()).toThrow();
  replacement.release?.();
  sessions.setOwner(id, 1);

  for (const revoke of [
    () => sessions.setOwner(id, null),
    () => {
      sessions.setOwner(id, null, true);
      sessions.setOwner(id, 2);
    },
    () => {
      sessions.setDeleting(id, true);
      sessions.setDeleting(id, false);
    },
    () => {
      sessions.setStreamView(id, true);
      sessions.setStreamView(id, false);
    },
  ]) {
    const lease = lifecycle();
    revoke();
    sessions.setOwner(id, 1);
    expect(() => lease.assertCurrent()).toThrow();
    lease.release?.();
  }
});

test("unowned live controls require an owner while new runs pass only after checking visibility", async () => {
  const id = "new";
  const caller: DesktopHostIdentity = {
    webContentsId: 1,
    frameToken: "trusted",
    frameGeneration: 1,
    windowKind: "workbench",
  };
  let seen = 0;
  let delivered = 0;
  const methods = ingressMethods(
    async (request) => {
      delivered++;
      expect(request.identity).toBe(caller);
      return 1;
    },
    async () => {
      seen++;
      return "hidden";
    },
  );
  const ctx = { identity: caller, historical: true, assertCurrent() {} };
  await expect(methods.get("agent/run")!.run(ctx, { sessionId: id })).rejects.toThrow();
  await expect(methods.get("agent/approve")!.run(ctx, { sessionId: id })).rejects.toThrow();
  expect(seen).toBe(1);
  expect(delivered).toBe(0);
  expect(methods.has("desktop/modelRequestSign")).toBe(false);
  expect(() =>
    methods.get("agent/query")!.sessionId!({ type: "config_set", sessionId: id }),
  ).toThrow();
  expect(methods.get("agent/query")!.sessionId!({ type: "permission_profile", sessionId: id })).toBe(id);
  await expect(
    methods.get("agent/query")!.run(ctx, { type: "permission_profile", sessionId: id }),
  ).rejects.toThrow();
  expect(() => methods.get("agent/query")!.sessionId!({
    type: "permission_profile", sessionId: id, cwd: "/another-project",
  })).toThrow();
  expect(() => methods.get("agent/configure")!.sessionId!({ credentials: [] })).toThrow();
});

test("retired Quick Chat claims cannot dispatch or fork through ordinary workbench commands", async () => {
  const sent: unknown[] = [];
  const methods = ingressMethods(async (request) => sent.push(request), async () => "hidden");
  const identity: DesktopHostIdentity = {
    webContentsId: 1, frameToken: "trusted", frameGeneration: 1, windowKind: "workbench",
  };
  for (const historical of [true, false]) {
    const ctx = { identity, historical, assertCurrent() {} };
    for (const [method, params] of [
      ["agent/run", { sessionId: "qchat-old", quickChatClaimId: "stale" }],
      ["agent/run", { sessionId: "ordinary", behaviorMode: "quickChatRestricted" }],
      ["agent/run", { sessionId: "ordinary", quickChatClaimId: "stale" }],
      ["agent/steer", { sessionId: "QCHAT-host-private" }],
      ["agent/forkSession", { sourceSessionId: "ordinary", targetSessionId: "qchat-old" }],
      ["agent/forkSession", { sourceSessionId: "qchat-old", targetSessionId: "ordinary" }],
      ["agent/forkSession", { sourceSessionId: "ordinary", forkKind: "side" }],
    ] as const) {
      await expect(methods.get(method)!.run(ctx, params)).rejects.toThrow();
    }
  }
  expect(sent).toEqual([]);
});

test("a fork cannot cross recovery of its target while native admission is awaiting a response", async () => {
  const fence = new OutputHistoryFence();
  let sent = 0;
  const methods = ingressMethods(
    async (_req, _current, beforeDispatch) => {
      fence.hold("target", "checkpoint");
      fence.release("target", "checkpoint");
      beforeDispatch();
      sent++;
    },
    async () => "visible",
    fence,
  );
  const identity: DesktopHostIdentity = {
    webContentsId: 1,
    frameToken: "document",
    frameGeneration: 1,
    windowKind: "workbench",
  };
  const context = { identity, historical: false, assertCurrent() {} };
  await expect(
    methods
      .get("agent/forkSession")!
      .run(context, { sourceSessionId: "source", targetSessionId: "target" }),
  ).rejects.toThrow("recovery");
  expect(sent).toBe(0);
  expect(() => fence.assertAvailable("source", 0)).not.toThrow();
});

// ── HO-8: a reply for a command that never left the Host differs from one
// whose effect may already have happened.
class TestPort extends EventEmitter {
  messages: Array<{
    id?: unknown;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
  }> = [];
  start() {}
  close() {
    this.emit("close");
  }
  postMessage(message: (typeof this.messages)[number]) {
    this.messages.push(message);
  }
  request(id: number, method: string, params?: Record<string, unknown>) {
    this.emit("message", {
      data: { jsonrpc: "2.0", id, method, ...(params && { params }) },
      ports: [],
    });
  }
  reply(id: number) {
    return this.messages.find((message) => message.id === id);
  }
}

function deliveryHost() {
  const calls = new Map<
    string,
    { sent(): void; resolve(value: unknown): void; reject(error: unknown): void }
  >();
  const methods = ingressMethods(
    (request, _current, _beforeDispatch, sent) =>
      new Promise((resolve, reject) => {
        calls.set(`${request.method}:${request.params.sessionId}`, { sent, resolve, reject });
      }),
    async () => "visible",
  );
  const server = new DesktopHostServer("test", methods);
  const bind = (webContentsId: number, frameGeneration = 1) => {
    const port = new TestPort();
    server.bind(
      {
        webContentsId,
        frameGeneration,
        frameToken: `f${webContentsId}-${frameGeneration}`,
        windowKind: "workbench",
      },
      port,
    );
    port.request(0, "initialize", { protocolVersions: ["2.0"] });
    return port;
  };
  return { server, calls, bind };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("revocation tells an agent command never sent from one whose result is unknown", async () => {
  const { server, calls, bind } = deliveryHost();
  server.setOwner("a", 1);
  server.setOwner("b", 1);
  const port = bind(1);
  port.request(1, "agent/cancel", { sessionId: "a" });
  port.request(2, "agent/steer", { sessionId: "a", text: "x" });
  port.request(3, "agent/cancel", { sessionId: "b" });
  await settle();
  // agent/steer reached its dispatch point; agent/cancel(a) is still waiting.
  calls.get("agent/steer:a")!.sent();
  server.setOwner("a", 2);
  await settle();
  expect(port.reply(1)?.error).toMatchObject({
    code: DesktopHostErrors.revoked,
    message: expect.stringContaining("was not sent"),
    data: { delivery: "not_sent" },
  });
  expect(port.reply(2)?.error).toMatchObject({
    code: DesktopHostErrors.revoked,
    message: expect.stringContaining("result is unknown"),
    data: { delivery: "unknown" },
  });
  // Another session's command is untouched and still answers normally.
  expect(port.reply(3)).toBeUndefined();
  calls.get("agent/cancel:b")!.sent();
  calls.get("agent/cancel:b")!.resolve({ ok: true });
  await settle();
  expect(port.reply(3)).toMatchObject({ result: { ok: true } });
  // A late result for a revoked request is never delivered as a second reply.
  calls.get("agent/steer:a")!.resolve({ ok: true });
  await settle();
  expect(port.messages.filter((message) => message.id === 2)).toHaveLength(1);
});

test("a replaced document and a failed dispatch keep the same distinction", async () => {
  const { server, calls, bind } = deliveryHost();
  server.setOwner("a", 1);
  const old = bind(1);
  old.request(1, "agent/run", { sessionId: "a", task: "x" });
  old.request(2, "agent/closeSession", { sessionId: "a" });
  await settle();
  calls.get("agent/run:a")!.sent();
  bind(1, 2); // A reload replaces the document that owned these requests.
  await settle();
  expect(old.reply(1)?.error?.data).toEqual({
    delivery: "unknown",
    reason: "document_replaced",
  });
  expect(old.reply(2)?.error?.data).toEqual({
    delivery: "not_sent",
    reason: "document_replaced",
  });

  const port = bind(1, 3);
  port.request(3, "agent/cancel", { sessionId: "a" });
  port.request(4, "agent/steer", { sessionId: "a", text: "y" });
  port.request(5, "agent/unsteer", { sessionId: "a" });
  await settle();
  calls.get("agent/cancel:a")!.reject(new Error("Agent admission is unavailable"));
  calls.get("agent/steer:a")!.sent();
  calls.get("agent/steer:a")!.reject(new Error("Agent admission timed out"));
  await settle(); // The next command of the Session follows once this one is out of the way.
  // A definitive worker answer is a result, not a delivery question.
  calls.get("agent/unsteer:a")!.sent();
  calls
    .get("agent/unsteer:a")!
    .reject(new WorkerCommandError({ code: -32602, message: "Nothing to unsteer" }));
  await settle();
  expect(port.reply(3)?.error).toMatchObject({ code: -32603, data: { delivery: "not_sent" } });
  expect(port.reply(4)?.error).toMatchObject({ code: -32603, data: { delivery: "unknown" } });
  expect(port.reply(5)?.error).toEqual({ code: -32602, message: "Nothing to unsteer" });
});

test("non-command reads and session v2 input report a revocation without a delivery state", async () => {
  const hold = { sessionId: () => "a", run: () => new Promise(() => {}) };
  const server = new DesktopHostServer(
    "test",
    new Map<string, DesktopHostMethod>([
      ["agent/subscribe", hold],
      ["session-v2/sessions/submitInput", { ...hold, admission: true }],
    ]),
  );
  server.setOwner("a", 1);
  const port = new TestPort();
  server.bind(
    { webContentsId: 1, frameGeneration: 1, frameToken: "f", windowKind: "workbench" },
    port,
  );
  port.request(0, "initialize", { protocolVersions: ["2.0"] });
  port.request(1, "agent/subscribe", { sessionId: "a" });
  port.request(2, "session-v2/sessions/submitInput", { sessionId: "a" });
  await settle();
  server.setOwner("a", 2);
  for (const id of [1, 2])
    expect(port.reply(id)?.error).toEqual({
      code: DesktopHostErrors.revoked,
      message: "Desktop Host authority was revoked",
      data: { reason: "session_changed" },
    });
});

test.each([
  { stopped: false, single: false },
  { stopped: true, single: true },
  { stopped: true, single: false },
])("Stop applies only to commands in scope at request time %o", async ({ stopped, single }) => {
  const queue = new SessionCommandQueue();
  const reply = Promise.withResolvers<{ ok: true; stopped: boolean }>();
  const methods = ingressMethods(() => reply.promise, async () => "visible", undefined, undefined, queue);
  const first = await queue.lease("a", 10_000);
  const ctx = { assertCurrent() {} } as Parameters<DesktopHostMethod["run"]>[0];
  const stop = methods.get("agent/cancel")!.run(ctx, {
    sessionId: "a", expectedRunId: "old", ...(single && { expectedClientMessageId: "one" }),
  });
  const later = queue.lease("a", 10_000);
  reply.resolve({ ok: true, stopped });
  await stop;
  if (stopped && !single) expect(() => first.assertCurrent()).toThrow("已停止");
  else expect(() => first.assertCurrent()).not.toThrow();
  first.release();
  const next = await later;
  expect(() => next.assertCurrent()).not.toThrow();
  next.release();
});

test("a Session's run and steer reach the worker in order, and Stop overtakes a pending run", async () => {
  const sent: string[] = [];
  const admission = Promise.withResolvers<void>();
  const methods = ingressMethods(
    async (request, _current, beforeDispatch, _sent, progress) => {
      const label = `${request.method}:${request.params.sessionId}`;
      if (request.method === "agent/run") await admission.promise;
      beforeDispatch();
      progress?.handedOff();
      sent.push(label);
      return request.method === "agent/cancel" ? { ok: true, stopped: true } : { ok: true };
    },
    async () => "visible",
  );
  const ctx = {
    identity: {},
    documentSignal: new AbortController().signal,
    assertCurrent() {},
  } as unknown as Parameters<DesktopHostMethod["run"]>[0];
  const call = (method: string, params: Record<string, unknown>) =>
    methods.get(method)!.run(ctx, params);
  const run = call("agent/run", { sessionId: "a", task: "x" });
  const steer = call("agent/steer", { sessionId: "a", text: "y" });
  await call("agent/steer", { sessionId: "b", text: "z" });
  expect(sent).toEqual(["agent/steer:b"]);
  await call("agent/cancel", { sessionId: "a", expectedRunId: "on-screen" });
  admission.resolve();
  expect(await run).toMatchObject({ reason: "aborted_streaming", sessionId: "a" });
  await steer;
  expect(sent).toEqual(["agent/steer:b", "agent/cancel:a", "agent/steer:a"]);
});

test("a window answers a waiting question of a visible Session no window owns", async () => {
  // Mimi starts Work Sessions without a window; opening one does not claim it.
  const sessions = new HostSessionAuthority();
  const kinds: Record<string, "question" | "approval"> = { ask: "question", tool: "approval" };
  const sent: string[] = [];
  const methods = ingressMethods(
    async (request, _current, beforeDispatch) => {
      beforeDispatch();
      sent.push(`${request.method}:${request.params.sessionId}:${request.params.requestId}`);
      return { ok: true };
    },
    async (id) => (id === "secret" ? "hidden" : "visible"),
    undefined,
    undefined,
    undefined,
    undefined,
    (_sessionId, requestId) => kinds[requestId] === "question",
  );
  const call = async (method: string, sessionId: string, requestId: string, windowId = 1) => {
    const port = new HostPortAuthority(
      { webContentsId: windowId, frameToken: "doc", frameGeneration: 1, windowKind: "workbench" },
      sessions,
    );
    const ctx = port.captureHistoryRead(sessionId, "admission");
    try {
      return await methods.get(method)!.run(ctx, { sessionId, requestId });
    } finally {
      ctx.release?.();
    }
  };

  expect(await call("agent/approve", "pet-work-1", "ask")).toEqual({ ok: true });
  expect(await call("agent/approvalKeepWaiting", "pet-work-1", "ask")).toEqual({ ok: true });
  const delivered = ["agent/approve:pet-work-1:ask", "agent/approvalKeepWaiting:pet-work-1:ask"];
  expect(sent).toEqual(delivered);

  // Tool approvals, ended questions, hidden Sessions and other controls still need the owner.
  await expect(call("agent/approve", "pet-work-1", "tool")).rejects.toThrow("revoked");
  await expect(call("agent/approve", "pet-work-1", "gone")).rejects.toThrow("revoked");
  await expect(call("agent/approve", "secret", "ask")).rejects.toThrow("revoked");
  await expect(call("agent/cancel", "pet-work-1", "ask")).rejects.toThrow("revoked");
  sessions.setOwner("pet-work-1", 2);
  await expect(call("agent/approve", "pet-work-1", "ask", 1)).rejects.toThrow("revoked");
  expect(sent).toEqual(delivered);
  expect(await call("agent/approve", "pet-work-1", "ask", 2)).toEqual({ ok: true });
});
