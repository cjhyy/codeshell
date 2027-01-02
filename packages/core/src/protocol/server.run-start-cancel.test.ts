import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backgroundShellManager } from "../runtime/background-shell.js";
import { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { afterEach, expect, test } from "bun:test";
import { AgentServer } from "./server.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { ApprovalRouter } from "../tool-system/permission.js";
import type { EngineResult } from "../engine/engine.js";
import type { StreamEvent } from "../types.js";
import type { Transport } from "./transport.js";
import { ErrorCodes } from "./types.js";

const servers: AgentServer[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function managerFixture(root?: string, mailbox?: NotificationQueue) {
  const runs: Array<{ task: string; sessionId: string; signal: AbortSignal }> = [];
  const manager = new ChatSessionManager({
    runtime: {} as never,
    engineFactory: () =>
      createFakeEngine({
        // Preserve the optional-capability fallbacks exercised by this fixture.
        dispose: undefined,
        getSessionManager: undefined,
        prepareSessionCloseFinalization: undefined,

        isHeadless: () => false,
        async run(
          task: string,
          options: {
            sessionId: string;
            signal: AbortSignal;
            onStream?: (event: StreamEvent) => void;
          },
        ): Promise<EngineResult> {
          runs.push({ task, ...options });
          options.onStream?.({
            type: "session_started",
            sessionId: options.sessionId,
            runId: `run-${runs.length}`,
            promptTokens: 0,
          });
          if (task === "hold") {
            await new Promise<void>((_resolve, reject) => {
              const cancel = () => reject(new DOMException("Stopped", "AbortError"));
              if (options.signal.aborted) cancel();
              else options.signal.addEventListener("abort", cancel, { once: true });
            });
          }
          return {
            text: task,
            reason: "completed",
            sessionId: options.sessionId,
            turnCount: 1,
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
          };
        },
      }),
  });
  return { manager, runs, router: new ApprovalRouter(), root, mailbox };
}

function connect(fixture: ReturnType<typeof managerFixture>, connectionId = "run-start-test") {
  const sent: any[] = [];
  let receive: (message: unknown) => void = () => {};
  const transport: Transport = {
    send: (message) => {
      sent.push(message);
    },
    onMessage: (callback) => {
      receive = callback;
    },
    close() {},
  };
  const server = new AgentServer({
    transport,
    chatManager: fixture.manager,
    connectionId,
    approvalRouter: fixture.router,
    sessionDiskRoot: fixture.root,
    notificationMailbox: fixture.mailbox,
    ownsBackgroundWakeups: false,
  });
  servers.push(server);
  const send = (id: number, method: string, params: unknown) =>
    receive({ jsonrpc: "2.0", id, method, params });
  const run = (id: number, sessionId = "session", task = "hello") =>
    send(id, "agent/run", { sessionId, task });
  const cancel = (id: number, sessionId = "session") => send(id, "agent/cancel", { sessionId });
  const reply = async (id: number) => {
    await until(() => sent.some((message) => message.id === id));
    return sent.find((message) => message.id === id);
  };
  const accepted = () => sent.filter((message) => message.method === "agent/runAccepted");
  return { server, sent, send, run, cancel, reply, accepted };
}

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("Protocol fixture did not settle");
}

function aborted(reply: any, sessionId = "session") {
  expect(reply.error).toBeUndefined();
  expect(reply.result).toEqual({
    text: "",
    reason: "aborted_streaming",
    sessionId,
    turnCount: 0,
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });
}

test("a turn-scoped Stop preserves queued work and cannot cancel its successor", async () => {
  const fixture = managerFixture();
  const client = connect(fixture);
  client.send(1, "agent/run", { sessionId: "session", task: "hold", clientMessageId: "chat" });
  await until(() => fixture.runs.length === 1);
  client.send(2, "agent/run", { sessionId: "session", task: "hold", clientMessageId: "closure" });
  await until(() => fixture.manager.get("session")!.queueDepth() === 1);

  client.send(3, "agent/cancel", { sessionId: "session", expectedClientMessageId: "stale" });
  expect((await client.reply(3)).result).toEqual({ ok: true, stopped: false });
  const stopReceipts = () =>
    client.sent.filter((message) => message.method === "host/scopedRunStopped");
  expect(stopReceipts()).toHaveLength(0);
  expect(fixture.runs[0]!.signal.aborted).toBe(false);
  expect(fixture.manager.get("session")!.queueDepth()).toBe(1);

  client.send(4, "agent/cancel", { sessionId: "session", expectedClientMessageId: "chat" });
  expect((await client.reply(4)).result).toEqual({ ok: true, stopped: true });
  aborted(await client.reply(1));
  await until(() => fixture.runs.length === 2);

  client.send(5, "agent/cancel", { sessionId: "session", expectedClientMessageId: "chat" });
  expect((await client.reply(5)).result).toEqual({ ok: true, stopped: false });
  expect(stopReceipts()).toMatchObject([
    { params: { sessionId: "session", clientMessageId: "chat" } },
  ]);
  expect(fixture.runs[1]!.signal.aborted).toBe(false);
  client.cancel(6);
  aborted(await client.reply(2));
});

test("a Stop bound to a run ends the whole Session only while that run is current", async () => {
  const fixture = managerFixture();
  const client = connect(fixture);
  const receipts = () =>
    client.sent.filter((message) => message.method === "host/scopedRunStopped");
  client.run(1, "session", "first");
  await client.reply(1);
  client.run(2, "session", "hold");
  await until(() => fixture.runs.length === 2);

  // Pressed for run-1, delivered after run-2 began.
  client.send(3, "agent/cancel", { sessionId: "session", expectedRunId: "run-1" });
  expect((await client.reply(3)).result).toEqual({ ok: true, stopped: false });
  expect(fixture.runs[1]!.signal.aborted).toBe(false);
  expect(receipts()).toHaveLength(0);

  // Pressed for the current run: like the Stop button, queued turns go too.
  client.run(4, "session", "queued");
  await until(() => fixture.manager.get("session")!.queueDepth() === 1);
  client.send(5, "agent/cancel", { sessionId: "session", expectedRunId: "run-2" });
  expect((await client.reply(5)).result).toEqual({ ok: true, stopped: true });
  expect(receipts()).toMatchObject([
    { params: { sessionId: "session", runId: "run-2", sessionWide: true } },
  ]);
  aborted(await client.reply(2));
  expect((await client.reply(4)).error.message).toContain("cancelled");
  expect(fixture.runs).toHaveLength(2);
});

test("a Stop delivered after the run ended cannot pause the idle Session", async () => {
  const client = connect(managerFixture());
  client.run(1, "session", "first");
  await client.reply(1);
  client.send(2, "agent/cancel", { sessionId: "session", expectedRunId: "run-1" });
  expect((await client.reply(2)).result).toEqual({ ok: true, stopped: false });
  expect(client.sent.some((message) => message.method === "host/scopedRunStopped")).toBe(false);
});

test("a Stop bound to an ended run cannot cancel a run still being prepared", async () => {
  const fixture = managerFixture();
  const client = connect(fixture);
  client.run(1, "session", "first");
  await client.reply(1);
  client.run(2, "session", "second");
  client.send(3, "agent/cancel", { sessionId: "session", expectedRunId: "run-1" });
  expect((await client.reply(3)).result).toEqual({ ok: true, stopped: false });
  expect((await client.reply(2)).result.text).toBe("second");
});

test("run followed synchronously by Stop never enters the newly created idle engine", async () => {
  const f = managerFixture();
  const client = connect(f);
  client.run(1);
  expect(f.manager.get("session")).toBeDefined();
  client.cancel(2);
  expect((await client.reply(2)).result).toEqual({ ok: true });
  aborted(await client.reply(1));
  expect(f.runs).toHaveLength(0);
  expect(client.accepted()).toHaveLength(0);
  expect(client.sent.some((message) => message.method === "agent/streamEvent")).toBe(false);
  expect(f.manager.get("session")!.isBusy()).toBe(false);
});

test("an intentional new run sent immediately after Stop is not cancelled by the old preparation", async () => {
  const f = managerFixture();
  const client = connect(f);
  client.run(1, "session", "old");
  client.run(2, "session", "old queued preparation");
  client.cancel(3);
  client.run(4, "session", "new");
  aborted(await client.reply(1));
  aborted(await client.reply(2));
  expect((await client.reply(4)).result.text).toBe("new");
  expect(f.runs.map((run) => run.task)).toEqual(["new"]);
  expect(client.accepted().map((message) => message.params.requestId)).toEqual([4]);
});

test("Stop settles lifecycle waiters without creating an engine or leaving a cancellation tombstone", async () => {
  const f = managerFixture();
  const client = connect(f);
  expect(f.manager.beginSessionMigration("session", "claim").status).toBe("not-resident");
  client.run(1, "session", "old one");
  client.run(2, "session", "old two");
  client.cancel(3);
  expect((await client.reply(3)).result).toEqual({ ok: true });
  aborted(await client.reply(1));
  aborted(await client.reply(2));
  expect(f.manager.get("session")).toBeUndefined();
  client.cancel(4);
  expect((await client.reply(4)).error.code).toBe(ErrorCodes.SessionClosed);
  client.run(5, "session", "fresh after Stop");
  expect(f.manager.completeSessionMigration("session", "claim")).toBe(true);
  expect((await client.reply(5)).result.text).toBe("fresh after Stop");
  expect(f.runs.map((run) => run.task)).toEqual(["fresh after Stop"]);
});

test("a second connection cancels pending starts in the same manager without crossing manager identity", async () => {
  const f = managerFixture();
  const a = connect(f, "connection-a");
  const b = connect(f, "connection-b");
  const separate = managerFixture();
  const c = connect(separate, "other-identity");
  a.run(1);
  c.run(1);
  b.cancel(2);
  aborted(await a.reply(1));
  expect((await b.reply(2)).result).toEqual({ ok: true });
  expect((await c.reply(1)).result.reason).toBe("completed");
  expect(f.runs).toHaveLength(0);
  expect(separate.runs).toHaveLength(1);
});

test("Stop drains active, queued and not-yet-queued requests while a newer task still runs once", async () => {
  const f = managerFixture();
  const client = connect(f);
  client.run(1, "session", "hold");
  await until(() => f.runs.length === 1);
  client.run(2, "session", "queued");
  await until(() => f.manager.get("session")!.queueDepth() === 1);
  client.run(3, "session", "still preparing");
  client.cancel(4);
  client.run(5, "session", "new");
  aborted(await client.reply(1));
  // Preserve the existing queued-turn error contract; the startup fence owns
  // only the requests which have not reached ChatSession.enqueueTurn yet.
  expect((await client.reply(2)).error.message).toContain("cancelled");
  aborted(await client.reply(3));
  expect((await client.reply(5)).result.text).toBe("new");
  expect(f.runs.map((run) => run.task)).toEqual(["hold", "new"]);
  expect(f.runs[0]!.signal.aborted).toBe(true);
  expect(f.runs[1]!.signal.aborted).toBe(false);
});

test("an approval request cannot cancel a run which is still preparing", async () => {
  const f = managerFixture();
  const client = connect(f);
  client.run(1);
  client.send(2, "agent/approve", {
    sessionId: "session",
    requestId: "missing",
    decision: { approved: true },
  });
  expect((await client.reply(2)).error).toBeDefined();
  expect((await client.reply(1)).result.reason).toBe("completed");
  expect(f.runs).toHaveLength(1);
});

test("disconnect cancels only that connection's pending preparation", async () => {
  const f = managerFixture();
  const a = connect(f, "disconnecting");
  const b = connect(f, "surviving");
  a.run(1, "session", "disconnected");
  a.server.disconnect();
  b.run(2, "session", "surviving");
  aborted(await a.reply(1));
  expect((await b.reply(2)).result.text).toBe("surviving");
  expect(f.runs.map((run) => run.task)).toEqual(["surviving"]);
});

test("explicit close fences an earlier lifecycle waiter before it can reopen the session", async () => {
  const f = managerFixture();
  const client = connect(f);
  f.manager.beginSessionMigration("session", "claim");
  client.run(1);
  client.send(2, "agent/closeSession", { sessionId: "session" });
  aborted(await client.reply(1));
  expect((await client.reply(2)).result).toEqual({ ok: true });
  f.manager.completeSessionMigration("session", "claim");
  expect(f.manager.get("session")).toBeUndefined();
  expect(f.runs).toHaveLength(0);
  client.run(3, "session", "explicit reopen");
  expect((await client.reply(3)).result.text).toBe("explicit reopen");
});

test("withdrawing an unconfirmed input rejects late delivery after a worker restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "withdrawn-"));
  try {
    const before = connect(managerFixture(root));
    const sessionId = "delegated";
    const clientMessageId = "unconfirmed";
    before.send(1, "agent/cancel", {
      sessionId,
      expectedClientMessageId: clientMessageId,
      withdrawInput: true,
    });
    expect((await before.reply(1)).result).toMatchObject({ withdrawn: true });
    before.server.close();
    const fixture = managerFixture(root);
    const after = connect(fixture);
    after.send(2, "agent/run", { sessionId, clientMessageId, task: "late" });
    await after.reply(2);
    expect(fixture.runs).toEqual([]);
    expect(after.accepted()).toHaveLength(0);
    after.send(3, "agent/run", { sessionId, clientMessageId: "explicit-retry", task: "new" });
    await after.reply(3);
    expect(fixture.runs.map((r) => r.task)).toEqual(["new"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scoped withdrawal stops just the waiting input's shell and drops its undelivered and late results", async () => {
  const root = mkdtempSync(join(tmpdir(), "scoped-shell-"));
  const previous = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = root;
  const sessionId = "waiting-session";
  const mailbox = new NotificationQueue();
  const fixture = managerFixture(root, mailbox);
  const client = connect(fixture);
  try {
    const spawn = (originClientMessageId: string) => {
      const value = backgroundShellManager.spawnBackground({
        command: "sleep 30",
        sessionId,
        cwd: root,
        originClientMessageId,
        waitForExit: true,
      });
      if (!value.ok) throw Error(value.error);
      return value.shellId;
    };
    const user = spawn("user");
    const task = spawn("task");
    const post = (originClientMessageId: string) =>
      mailbox.enqueue(
        {
          agentId: originClientMessageId,
          description: "done",
          enqueuedAt: Date.now(),
          status: "completed",
          originClientMessageId,
        },
        sessionId,
      );
    post("task");
    post("user");
    const identity = { sessionId, expectedClientMessageId: "task" };
    client.send(1, "agent/queuedInput", {
      ...identity,
      action: "inspect",
      includeBackground: true,
    });
    expect((await client.reply(1)).result).toMatchObject({ background: "waiting" });
    client.send(2, "agent/cancel", { ...identity, withdrawInput: true });
    expect((await client.reply(2)).result).toMatchObject({ stopped: true, withdrawn: true });
    expect(backgroundShellManager.get(task)?.status).toBe("killed");
    expect(backgroundShellManager.get(user)?.status).toBe("running");
    post("task");
    expect(mailbox.drainAll(sessionId).map((row) => row.payload.originClientMessageId)).toEqual([
      "user",
    ]);
    client.send(3, "agent/queuedInput", {
      ...identity,
      action: "inspect",
      includeBackground: true,
    });
    expect((await client.reply(3)).result).toMatchObject({ background: "clear" });
  } finally {
    await backgroundShellManager.killSession(sessionId);
    if (previous === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("unwritable withdrawal storage still stops a live shell and reports that durability failed", async () => {
  const root = mkdtempSync(join(tmpdir(), "input-storage-"));
  const previous = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = root;
  const sessionId = "blocked-storage";
  const storage = join(root, "not-a-directory");
  writeFileSync(storage, "occupied");
  try {
    const mailbox = new NotificationQueue();
    const client = connect(managerFixture(storage, mailbox));
    const shell = backgroundShellManager.spawnBackground({
      command: "sleep 30",
      sessionId,
      cwd: root,
      originClientMessageId: "task",
    });
    if (!shell.ok) throw Error(shell.error);
    client.send(1, "agent/cancel", {
      sessionId,
      expectedClientMessageId: "task",
      withdrawInput: true,
    });
    expect((await client.reply(1)).error.message).toContain("Withdrawal was not saved");
    expect(backgroundShellManager.get(shell.shellId)?.status).toBe("killed");
  } finally {
    await backgroundShellManager.killSession(sessionId);
    if (previous === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
