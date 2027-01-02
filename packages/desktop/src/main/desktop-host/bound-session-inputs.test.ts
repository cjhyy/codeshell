import { expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { historyPorts, result } from "./session-history-ports.fixture.js";
import type { SessionV2Storage } from "./session-v2-methods.js";
import { boundSessionInputs, type BoundInputNotice } from "./bound-session-inputs.js";
import {
  createDesktopNotificationHandler,
  BUILTIN_CHANNEL_CAPABILITIES,
} from "@cjhyy/code-shell-chat";
import { createSessionBridgeWiring } from "@cjhyy/code-shell-pet/host";

import { DesktopHostWorkerClient } from "./main-worker.js";
import { bindHostWorker } from "./host-worker.js";
import { HostApprovalState } from "./approval-state.js";
import type { WorkerCommand, WorkerNotice, WorkerPort } from "./worker-wire.js";

const { fixture, storage, cleanup } = historyPorts();

test.each(["accepted", "unknown"])(
  "a bound follow-up waits across worker replacement and dispatches once (%s)",
  async (outcome) => {
    const f = await fixture();
    const { db } = storage();
    const source: SessionV2Storage = {
      ...f.adapter,
      inputReservation: (...args) => db.request("session-v2/inputReservation", args),
      inputEvidence: (key, token) => db.request("session-v2/inputEvidence", { ...key, token }),
      rejectInput: (...args) => db.request("session-v2/rejectInput", args),
    };
    const { sessionId } = f.address;
    const calls: unknown[] = [];
    const transcript = join(f.manager.getStorageDir(), sessionId, "transcript.jsonl");
    const entryPath = join(f.base, "core.mjs");
    writeFileSync(
      entryPath,
      String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const emit = data => process.stdout.write(JSON.stringify({ jsonrpc:"2.0", ...data }) + "\n");
    createInterface({ input: process.stdin }).on("line", line => {
      const { id, method, params } = JSON.parse(line);
      if (method === "agent/closeSession")
        return emit({ id, result: { ok: process.env.BUSY !== "yes" } });
      if (method !== "agent/run") return;
      if (process.env.OUTCOME === "unknown") process.exit(1);
      appendFileSync(${JSON.stringify(transcript)}, JSON.stringify({
        id: "turn-im", type: "message", timestamp: Date.now(),
        data: { role: "user", content: params.task, clientMessageId: params.clientMessageId,
          sessionInputToken: params.sessionInputToken },
      }) + "\n");
      emit({ method: "agent/runAccepted", params: { requestId: id } });
      emit({ id, result: { ok: true } });
    });
  `,
    );
    const create = async (running: boolean, lazy = false) => {
      const { methods, phone } = f.endpoints(source, true, true);
      const started = Promise.withResolvers<number>();
      const exited = Promise.withResolvers<void>();
      let deliver!: (command: WorkerCommand) => void;
      const client = new DesktopHostWorkerClient({
        entryPath,
        fallbackCwd: () => f.base,
        buildEnv: () => ({
          PATH: process.env.PATH,
          OUTCOME: outcome,
          BUSY: running ? "yes" : "no",
        }),
      });
      let receive!: (message: WorkerNotice) => void;
      client.bind({
        on(event: string, listener: (event: { data: unknown; ports: [] }) => void) {
          if (event === "message") receive = (data) => listener({ data, ports: [] });
        },
        start() {},
        close() {},
        postMessage(command: WorkerCommand) {
          deliver(command);
        },
      } as WorkerPort);
      const port = {
        on(event: string, listener: (event: { data: unknown; ports: [] }) => void) {
          if (event === "message") deliver = (data) => listener({ data, ports: [] });
        },
        start() {},
        close() {},
        postMessage(message: WorkerNotice) {
          receive(message);
          if (message.type === "started") started.resolve(message.pid!);
          if (message.type === "exit") exited.resolve();
        },
      } as WorkerPort;
      const worker = bindHostWorker(
        port,
        { execPath: process.execPath, entryPath },
        {
          ...new HostApprovalState(() => true).workerObservers(
            { recordWindowDecision() {} },
            () => {},
          ),
          inputs: methods,
        },
      );
      cleanup.push(() => worker.close());
      if (!lazy) {
        client.ensureWorker();
        await started.promise;
      }
      const queue = boundSessionInputs({
        sessions: methods,
        hostId: source.hostId,
        authority: { ...phone(), key: "im", principal: "im", version: 3 },
        ready: worker.hasLiveWorker,
        startWorker: () => worker.requestStart(),
        idle: worker.releaseIdleSession,
        async dispatch(params, ctx, owner) {
          calls.push({ params, owner });
          return worker.sendBoundInput(params, ctx);
        },
      });
      cleanup.push(queue.close);
      return {
        ...queue,
        async waitForStart() {
          expect(client.hasChild()).toBe(true);
          await started.promise;
        },
        async kill() {
          process.kill(await started.promise, "SIGKILL");
          await exited.promise;
          queue.close();
        },
      };
    };
    const item = {
      sessionId,
      text: "later",
      clientMessageId: "im-session:a:b",
      fromOwner: true as const,
    };
    f.turn("first", "in progress", false);
    const before = await create(true);
    await before.enqueue(item);
    await before.enqueue(item);
    await before.resume();
    await before.kill();
    const read = async () =>
      result(
        await f
          .endpoints(source, true, true)
          .mobile(
            "session-v2/sessions/queue",
            { ...f.address, action: { kind: "read" } },
            { ...f.phone(), version: 3 },
          ),
      );
    expect(await read()).toMatchObject({
      items: [{ text: "later", status: "queued", mine: false }],
    });
    expect(calls).toEqual([]);
    // The killed process never published turn_complete or fixed the active state.
    expect(f.manager.readSessionState(sessionId)?.status).toBe("active");
    // A fresh desktop has a worker port but no running process. The
    // queued message must be enough to start it without a manual turn.
    const next = await create(false, true);
    await Promise.all([next.resume(), next.resume()]);
    await next.waitForStart();
    await next.resume();
    expect(calls).toEqual([
      {
        owner: true,
        params: expect.objectContaining({
          task: "later",
          clientMessageId: item.clientMessageId,
          displayText: "later",
          sessionId,
          requireExisting: true,
          sessionInputToken: expect.any(String),
        }),
      },
    ]);
    if (outcome === "unknown") {
      const restarted = await create(false);
      await restarted.resume();
      expect(calls).toHaveLength(1);
      expect(await read()).toMatchObject({ items: [{ text: "later", status: "unconfirmed" }] });
      return;
    }
    expect(await read()).toMatchObject({ items: [] });
    expect(
      readFileSync(transcript, "utf8")
        .split("\n")
        .filter((line) => line.includes("turn-im")),
    ).toHaveLength(1);
  },
  30_000,
);

async function boundFixture(
  reject = false,
  publish?: (event: BoundInputNotice) => Promise<void>,
  turn?: () => Promise<unknown>,
) {
  const f = await fixture();
  const { db } = storage();
  const source: SessionV2Storage = {
    ...f.adapter,
    inputReservation: (...args) => db.request("session-v2/inputReservation", args),
    inputEvidence: (key, token) => db.request("session-v2/inputEvidence", { ...key, token }),
    rejectInput: (...args) => db.request("session-v2/rejectInput", args),
  };
  f.turn("first", "done");
  f.manager.saveStateOrUpdateFields(f.state, { status: "completed" });
  const { methods, phone, mobile } = f.endpoints(source, true, true);
  const calls: Record<string, unknown>[] = [];
  const notices: BoundInputNotice[] = [];
  const sessionId = f.address.sessionId;
  let ready = false;
  const connect = () =>
    boundSessionInputs({
      sessions: methods,
      authority: { ...phone(), key: "im-bound", principal: "im-bound", version: 3 },
      hostId: source.hostId,
      ready: () => ready,
      startWorker() {},
      idle: async () => true,
      notify: (event) => {
        notices.push(event);
        return publish?.(event);
      },
      async dispatch(params, ctx, _owner, limits) {
        calls.push({ ...params, ...(limits && { limits }) });
        if (reject) return { reason: "error", text: "rejected" };
        ctx.progress.handedOff();
        ctx.progress.accepted();
        if (!turn) return { ok: true };
        // The record that proves the Session took it.
        appendFileSync(
          join(f.manager.getStorageDir(), sessionId, "transcript.jsonl"),
          JSON.stringify({
            id: `turn-${calls.length}`,
            type: "message",
            timestamp: Date.now(),
            data: {
              role: "user",
              content: params.task,
              clientMessageId: params.clientMessageId,
              sessionInputToken: params.sessionInputToken,
            },
          }) + "\n",
        );
        return turn();
      },
    });
  let q = connect();
  cleanup.push(() => q.close());
  const send = () => q.enqueue({ sessionId, text: "继续", clientMessageId: "im-session:chat:1" });
  const queue = (action: Record<string, unknown>) =>
    mobile("session-v2/sessions/queue", { ...f.address, action }, { ...phone(), version: 3 });
  const question = (text: string, beforeWait = false) => {
    const state = f.manager.readSessionState(sessionId)!;
    const goal = { objective: "ship", goalId: "g", revision: 1 };
    if (!state.goalLifecycle) expect(f.manager.saveActiveGoal(state, goal)).toBe(true);
    if (beforeWait)
      expect(f.manager.setGoalQuestion(state, goal, { question: { text } })).toBe(true);
    else expect(f.manager.markGoalWaiting(state, goal, "user", { question: { text } })).toBe(true);
  };
  return {
    sessionId,
    host: () => q,
    send,
    queue,
    question,
    calls,
    notices,
    beginGoal() {
      expect(
        f.manager.saveActiveGoal(f.manager.readSessionState(sessionId)!, {
          objective: "ship",
          goalId: "g",
          revision: 1,
        }),
      ).toBe(true);
    },
    clearGoal() {
      expect(f.manager.clearActiveGoal(sessionId)).toBe(true);
    },
    restart() {
      q.close();
      q = connect();
    },
    async toggle(kind: "pause" | "resume") {
      const { generation, version } = result(await queue({ kind: "read" }));
      result(await queue({ kind, generation, expected: version }));
    },
    async start() {
      ready = true;
      await q.resume();
    },
  };
}

test("a bound reply carries the question the sender answered into the native run", async () => {
  const f = await boundFixture();
  f.question("继续吗？");
  await f.send();
  await f.start();
  expect(f.calls).toMatchObject([
    {
      task: "继续",
      goalContinuation: {
        goalId: "g",
        revision: 1,
        questionKey: JSON.stringify(["g", 1, "继续吗？"]),
      },
    },
  ]);
});

test("a reply sent while a question is visible retains its identity until the wait starts", async () => {
  const f = await boundFixture();
  f.question("发布吗？", true);
  await f.send();
  f.question("发布吗？");
  await f.start();
  expect(f.calls).toMatchObject([
    { goalContinuation: { questionKey: JSON.stringify(["g", 1, "发布吗？"]) } },
  ]);
});

test("a replaced question rejects the queued answer and tells its original sender", async () => {
  const f = await boundFixture();
  f.question("继续吗？");
  await f.send();
  f.question("发布吗？");
  await f.start();
  expect(f.calls).toHaveLength(0);
  expect(f.notices).toMatchObject([
    { clientMessageId: "im-session:chat:1", text: expect.stringContaining("问题") },
  ]);
  expect(result(await f.queue({ kind: "read" })).items).toMatchObject([{ status: "rejected" }]);
});

test("an explicit bound dispatch rejection reaches the sender once and is not retried", async () => {
  const f = await boundFixture(true);
  await f.send();
  await f.start();
  await f.start();
  expect(f.calls).toHaveLength(1);
  expect(f.notices).toMatchObject([
    { clientMessageId: "im-session:chat:1", text: expect.stringContaining("拒绝") },
  ]);
  expect(result(await f.queue({ kind: "read" })).items).toMatchObject([{ status: "rejected" }]);
});

test.each(["paused", "phone"])(
  "a bound sender is told why a message waits behind %s",
  async (block) => {
    const f = await boundFixture();
    const { generation, version } = result(await f.queue({ kind: "read" }));
    await f.queue(
      block === "paused"
        ? { kind: "pause", generation, expected: version }
        : { kind: "enqueue", generation, item: { id: "phone", inputId: "phone", text: "first" } },
    );
    expect(await f.send()).toContain(block === "paused" ? "暂停" : "队首");
    f.restart();
    await f.start();
    expect(f.calls).toHaveLength(0);
    expect(f.notices).toHaveLength(0);
  },
);

test("a stop that pauses a previously admitted IM input notifies the sender once", async () => {
  const f = await boundFixture();
  await f.send();
  const { generation, version } = result(await f.queue({ kind: "read" }));
  await f.queue({ kind: "pause", generation, expected: version });
  await f.start();
  await f.start();
  expect(f.calls).toHaveLength(0);
  expect(f.notices).toMatchObject([
    { clientMessageId: "im-session:chat:1", text: expect.stringContaining("暂停") },
  ]);
});

test("a goal opening after admission blocks ordinary text without assuming consent", async () => {
  const f = await boundFixture();
  f.beginGoal();
  expect(await f.send()).toBeUndefined();
  f.question("现在发布吗？");
  await f.start();
  await f.start();
  expect(f.calls).toHaveLength(0);
  expect(f.notices).toMatchObject([{ text: expect.stringContaining("问题") }]);
  f.clearGoal();
  await f.start();
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).not.toHaveProperty("goalContinuation");
});

test("a phone reading a stale reply while the IM bridge is down cannot swallow the rejection", async () => {
  const f = await boundFixture();
  f.question("继续吗？");
  await f.send();
  f.restart();
  f.clearGoal();
  expect(result(await f.queue({ kind: "read" })).items).toMatchObject([
    { status: "rejected", mine: false },
  ]);
  await f.start();
  f.restart();
  await f.start();
  expect(f.calls).toHaveLength(0);
  expect(f.notices).toMatchObject([
    { clientMessageId: "im-session:chat:1", text: expect.stringContaining("问题") },
  ]);
});

test("a pause followed by refusal reaches WeChat twice, with no replay after restart", async () => {
  const f = await boundFixture(true);
  await f.send();
  await f.toggle("pause");
  await f.start();
  f.restart();
  await f.start();
  await f.toggle("resume");
  await f.start();
  f.restart();
  await f.start();

  const target = { channel: "wechat", target: "test-contact" };
  const sent: string[] = [];
  const handle = createDesktopNotificationHandler(
    [
      {
        channel: "wechat",
        capabilities: BUILTIN_CHANNEL_CAPABILITIES.wechat,
        run: async () => {},
        send: async (_id, message) => {
          sent.push(message.text);
        },
      },
    ],
    [target],
  );
  let id = 0;
  const bridge = createSessionBridgeWiring({
    routes: {} as never,
    resolveSelector: async () => null,
    createRunner: () => ({}) as never,
    health: { check: async () => ({ ok: true }) },
    describeStatus: async () => "",
    replyRoutes: async () => [{ ...target, id: "chat" } as never],
    publish: async (event) => {
      await handle({ ...event, id: ++id, createdAt: Date.now() }, { streamId: "f".repeat(32) });
    },
  });
  for (const event of f.notices) {
    await bridge.deliverSessionReply(event);
  }
  expect(f.calls).toHaveLength(1);
  expect(sent).toEqual([expect.stringContaining("暂停"), expect.stringContaining("拒绝")]);
  expect(f.notices).toHaveLength(2);
});

test("an unavailable gateway retries the same rejection notice without resubmitting", async () => {
  let online = false;
  const f = await boundFixture(true, async () => {
    if (!online) throw Error("gateway still starting");
  });
  await f.send();
  await f.start();
  f.restart();
  online = true;
  await f.start();
  await f.start();
  expect(f.calls).toHaveLength(1);
  expect(f.notices).toHaveLength(2);
  expect(f.notices[1]?.turnId).toBe(f.notices[0]?.turnId);
});

const scheduled = {
  source: "automation" as const,
  text: "check the build",
  clientMessageId: "automation:j:12:3",
};
type Bound = Awaited<ReturnType<typeof boundFixture>>;
const items = async (f: Bound) => result(await f.queue({ kind: "read" })).items;
async function until(ready: () => unknown) {
  while (!(await ready())) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("a scheduled message waits behind a person's, keeps its limits and reports its own turn", async () => {
  const gate = Promise.withResolvers<unknown>();
  const f = await boundFixture(false, undefined, () => gate.promise);
  const { sessionId } = f;
  await f.send();
  let outcome: unknown;
  const run = f
    .host()
    .run({ ...scheduled, sessionId, permissionCeiling: "plan", modelPin: "work" })
    .then((value) => (outcome = value));
  await until(async () => (await items(f)).length === 2);
  // The same occurrence is one message, and a second one does not pile up.
  await expect(f.host().run({ ...scheduled, sessionId })).rejects.toThrow("正在处理");
  expect(
    await f.host().run({ ...scheduled, clientMessageId: "automation:k:1:1", sessionId }),
  ).toMatchObject({ status: "skipped" });
  await f.start();
  await until(() => f.calls.length === 2);
  expect(f.calls.map((call) => call.task)).toEqual(["继续", "check the build"]);
  expect(f.calls[0]).not.toHaveProperty("limits");
  expect(f.calls[1]).toMatchObject({
    clientMessageId: "automation:j:12:3",
    limits: {
      permissionCeiling: "plan",
      modelPin: "work",
      ownPermission: true,
      trigger: "host_message",
      allowBackgroundShells: false,
    },
  });
  await until(async () => !(await items(f)).length);
  // Accepted is not finished.
  expect(outcome).toBeUndefined();
  gate.resolve({ text: "green", reason: "completed" });
  await run;
  expect(outcome).toEqual({ status: "ended", text: "green", reason: "completed" });
  expect(f.notices).toEqual([]);
});

test("a person's Stop holds the queue: a scheduled message is skipped, and says so", async () => {
  const f = await boundFixture();
  const { sessionId } = f;
  const waiting = f.host().run({ ...scheduled, sessionId });
  await until(async () => (await items(f)).length);
  await f.send();
  await f.toggle("pause");
  await f.start();
  expect(await waiting).toMatchObject({
    status: "skipped",
    message: expect.stringContaining("暂停"),
  });
  // What a person sent stays.
  expect((await items(f)).map((item) => item.text)).toEqual(["继续"]);
  expect(await f.host().run({ ...scheduled, sessionId })).toMatchObject({ status: "skipped" });
  expect(f.calls).toEqual([]);
});

test("a waiting scheduled message can be taken back by its task or removed by a person", async () => {
  const f = await boundFixture();
  const { sessionId } = f;
  const first = f.host().run({ ...scheduled, sessionId });
  await until(async () => (await items(f)).length);
  expect(await f.host().withdraw(sessionId, scheduled.clientMessageId)).toBe(true);
  expect(await first).toEqual({ status: "withdrawn" });
  expect(await f.host().withdraw(sessionId, scheduled.clientMessageId)).toBe(false);
  const second = f.host().run({ ...scheduled, clientMessageId: "automation:j:12:4", sessionId });
  await until(async () => (await items(f)).length);
  const { generation, version } = result(await f.queue({ kind: "read" }));
  await f.queue({ kind: "cancel", id: "automation:j:12:4", generation, expected: version });
  await f.start();
  expect(await second).toEqual({ status: "withdrawn" });
  expect(f.calls).toEqual([]);
});

test("a refused scheduled message tells its task, and leaves nothing for a person to clear", async () => {
  const f = await boundFixture(true);
  const run = f.host().run({ ...scheduled, sessionId: f.sessionId });
  await until(async () => (await items(f)).length);
  await f.start();
  expect(await run).toEqual({ status: "failed", message: "rejected" });
  expect(await items(f)).toEqual([]);
  expect(f.calls).toHaveLength(1);
});

test("a message for a Session that is gone is unavailable, and a Host that stops says it does not know", async () => {
  const f = await boundFixture();
  expect(await f.host().run({ ...scheduled, sessionId: "missing" })).toEqual({
    status: "unavailable",
  });
  const run = f.host().run({ ...scheduled, sessionId: f.sessionId });
  await until(async () => (await items(f)).length);
  f.restart();
  expect(await run).toEqual({ status: "unconfirmed" });
  // Kept: the next Host sends it once.
  await f.start();
  expect(f.calls).toHaveLength(1);
});

test("a notice reply keeps its display text and attachments, and its limits stay a stranger's", async () => {
  const f = await boundFixture();
  const attachments = [{ path: "/fixture/a.txt", kind: "file" }];
  expect(
    await f.host().keep({
      source: "notice",
      sessionId: f.sessionId,
      text: "go on",
      displayText: "继续吧",
      attachments,
      clientMessageId: "pet-notice-1",
    }),
  ).toEqual({});
  await f.start();
  expect(f.calls[0]).toMatchObject({ task: "go on", displayText: "继续吧", attachments });
  expect(f.calls[0]!.limits).toEqual({});
  expect(await f.host().keep({ ...scheduled, sessionId: "missing" })).toMatchObject({
    refused: expect.any(String),
  });
});
