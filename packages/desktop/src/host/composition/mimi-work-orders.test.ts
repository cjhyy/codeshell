import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import type { DirectOrder, DirectOrderCommand } from "@cjhyy/code-shell-host/session-v2";
import {
  HostedMimiTasks,
  petDelegationClientMessageId,
  petDelegationSessionId,
  SessionOutcomeDeriver,
  type PetAutoDelegation,
  type PetWorkDelegationLaunch,
  type PetWorkOrderPort,
} from "@cjhyy/code-shell-pet/host";
import { HostBusinessCalls } from "./business-calls.js";
import { mimiPrivatePeers, nodePrivatePort } from "../native-peer.js";
import { NativeMimiTasks } from "../../main/desktop-host/mimi-task-client.js";
import { desktopMimiWorkOrders } from "../../main/desktop-host/mimi-work-orders.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type Launch = (
  input: PetAutoDelegation,
) => Partial<PetWorkDelegationLaunch> | Promise<Partial<PetWorkDelegationLaunch>>;

/** The real storage worker, without Mimi attached to it yet. */
async function record() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mimi-orders-")));
  const before = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(root, "home");
  cleanup.push(() => {
    if (before === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = before;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, "tasks"));
  const historyDirectory = join(root, "home", "session-v2");
  const storage = await openStateStorage(join(root, "sessions"), {
    workerUrl: new URL("../../main/task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("../../main/desktop-host/storage-reader.ts", import.meta.url),
    workerConfig: { taskInboxDirectory: join(root, "tasks"), historyDirectory },
    readerConfig: { historyDirectory, unassignedRoot: join(root, "home", "no-repo") },
  });
  cleanup.push(() => storage.close());
  const read = async (command: DirectOrderCommand) =>
    (await storage.request<DirectOrder[]>("session-v2/directOrder", command))!;
  return {
    port: desktopMimiWorkOrders(Promise.resolve(storage), async () => "pet-mimi"),
    order: async (delegationId: string) => {
      const messageId = petDelegationClientMessageId(delegationId);
      return (await read({ kind: "read", issuer: "mimi", messageId }))[0];
    },
    count: async (targetSessionId: string) =>
      (await read({ kind: "target", issuer: "mimi", targetSessionId })).length,
  };
}

/** Mimi's task owner as the Desktop Host composes it. */
function mimi(launch: Launch, workOrders?: PetWorkOrderPort, directory?: string) {
  const home = directory ?? realpathSync(mkdtempSync(join(tmpdir(), "mimi-tasks-")));
  if (!directory) cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const host = new HostedMimiTasks(
    home,
    {
      getSnapshot: () => ({
        version: 1,
        generation: 1,
        workerState: "active",
        sessions: [],
        pending: [],
        observedAt: 10,
        workMemorySegments: [],
      }),
      subscribe: () => () => {},
    },
    mimiPrivatePeers,
    undefined,
    undefined,
    undefined,
    workOrders,
  );
  const commands = new HostBusinessCalls({ "mimi/tasks": (cmd, grant) => host.run(cmd, grant) });
  let seq = 0;
  const native = new NativeMimiTasks(
    async (cmd) => commands.run(String(++seq), "mimi/tasks", cmd),
    () => {
      const { port1, port2 } = new MessageChannel();
      host.bind(nodePrivatePort(port1));
      native.bind(nodePrivatePort(port2));
    },
  );
  const launches: PetAutoDelegation[] = [];
  native.configure({
    launcher: {
      start: async (input) => {
        launches.push(input);
        return {
          sessionId: input.targetSessionId ?? petDelegationSessionId(input.clientMessageId),
          cwd: "/work",
          ...(await launch(input)),
        };
      },
    },
    worker: {
      hasLiveWorker: () => false,
      requestWorker: async () => ({ ok: false, message: "no worker" }),
    },
  });
  const deriver = new SessionOutcomeDeriver();
  const close = async () => {
    native.stop();
    commands.close();
    await host.close();
  };
  cleanup.push(close);
  return {
    ...{ native, launches, close, home },
    stream: (sessionId: string, event: object) =>
      native.observeSessionEvent(sessionId, event, deriver.derive(sessionId, event)),
  };
}

const work = (id: string, targetSessionId?: string): PetAutoDelegation => ({
  clientMessageId: id,
  task: "Check the build",
  workspacePath: null,
  ...(targetSessionId && { targetSessionId }),
});

const started = (id: string, runId: string) => ({
  type: "session_started",
  promptTokens: 0,
  runId,
  clientMessageId: petDelegationClientMessageId(id),
});
const ended = (id: string, runId: string, reason = "completed") => ({
  type: "turn_complete",
  reason,
  text: "done",
  runId,
  clientMessageId: petDelegationClientMessageId(id),
});

test("one DelegateWork is one order, on record before it is sent", async () => {
  const { port, order, count } = await record();
  const seen: unknown[] = [];
  const m = mimi(async () => {
    seen.push((await order("d1"))?.status);
    return {};
  }, port);
  await m.native.start();
  const [first, again] = await Promise.all([
    m.native.startDelegation(work("d1", "work")),
    m.native.startDelegation(work("d1", "work")),
  ]);
  expect(again.taskId).toBe(first.taskId);
  await m.native.startDelegation(work("d1", "work"));
  expect(seen).toEqual(["accepted"]);
  await until(async () => (await order("d1"))?.status === "queued");
  expect(await count("work")).toBe(1);

  await m.stream("work", started("d1", "run-1"));
  await until(async () => (await order("d1"))?.status === "started");
  await m.stream("work", ended("d1", "run-1", "model_error"));
  await until(async () => (await order("d1"))?.status === "failed");
  expect(await order("d1")).toMatchObject({
    sourceSessionId: "pet-mimi",
    targetRunId: "run-1",
    reason: "run_failed",
  });

  // A retry is a delivery of its own. The failed one keeps its result.
  expect(await m.native.control({ taskId: first.taskId, action: "retry" })).toMatchObject({
    ok: true,
  });
  await until(async () => (await order("d1:retry:2"))?.status === "queued");
  expect(await order("d1")).toMatchObject({ status: "failed" });
  expect(await count("work")).toBe(2);
});

test("an external runtime's run completes its order", async () => {
  const { port, order } = await record();
  const receipt = {
    operationId: petDelegationClientMessageId("d1"),
    sessionId: "codex",
    turnId: "turn-1",
  };
  const m = mimi(() => ({ receipt }), port);
  await m.native.start();
  await m.native.startDelegation(work("d1", "codex"));
  await until(async () => (await order("d1"))?.status === "started");
  await m.stream("codex", ended("d1", "turn-1"));
  await until(async () => (await order("d1"))?.status === "completed");
  expect(await order("d1")).toMatchObject({ targetRunId: "turn-1", reason: null });
});

test("an order says how its run ended, whatever is left of the objective", async () => {
  const { port, order, count } = await record();
  const m = mimi(() => ({}), port);
  await m.native.start();
  const { taskId } = await m.native.startDelegation(work("d1", "work"));
  await m.stream("work", started("d1", "run-1"));
  await m.stream("work", ended("d1", "run-1", "aborted_streaming"));
  await until(async () => (await order("d1"))?.status === "cancelled");
  expect(await order("d1")).toMatchObject({ reason: "stopped" });

  const resumed = await m.native.control({ taskId, action: "resume" });
  expect(resumed.ok).toBe(true);
  const next = m.launches.at(-1)!.clientMessageId;
  await until(async () => (await order(next))?.status === "queued");
  await m.stream("work", started(next, "run-2"));
  // The run ended normally, but its token budget left the work unfinished.
  await m.stream("work", { ...ended(next, "run-2"), completionKind: "limit_stop" });
  await until(async () => (await order(next))?.status === "completed");
  expect(await m.native.get(taskId)).toMatchObject({ status: "interrupted" });
  expect(await order("d1")).toMatchObject({ status: "cancelled", reason: "stopped" });
  expect(await count("work")).toBe(2);
});

test("an unconfirmed delivery stays accepted, also after a restart, and is not sent again", async () => {
  const { port, order, count } = await record();
  const first = mimi(() => ({ uncertain: true }), port);
  await first.native.start();
  await expect(first.native.startDelegation(work("d1", "work"))).rejects.toThrow("awaiting");
  await expect(first.native.startDelegation(work("d1", "work"))).rejects.toThrow("awaiting");
  expect(first.launches).toHaveLength(1);
  await first.close();
  expect(await order("d1")).toMatchObject({ status: "accepted", queuedAt: null, finishedAt: null });

  const second = mimi(() => ({}), port, first.home);
  await second.native.start();
  await expect(second.native.startDelegation(work("d1", "work"))).rejects.toThrow("awaiting");
  await second.close();
  expect(second.launches).toHaveLength(0);
  expect(await order("d1")).toMatchObject({ status: "accepted" });
  expect(await count("work")).toBe(1);
});

test("a rejected delivery is refused, and a restart closes what was not written down", async () => {
  const { port, order } = await record();
  const first = mimi(
    (input) => {
      if (input.clientMessageId === "d1") throw Error("Worker refused");
      return {};
    },
    {
      ...port,
      // This Host ends before it can write any result.
      advance: async (key, change) => {
        if (change.kind !== "finished") await port.advance(key, change);
      },
    },
  );
  await first.native.start();
  await expect(first.native.startDelegation(work("d1", "one"))).rejects.toThrow("Worker refused");
  await first.native.startDelegation(work("d2", "two"));
  await first.stream("two", started("d2", "run-2"));
  await first.stream("two", ended("d2", "run-2"));
  await first.close();
  expect(await order("d1")).toMatchObject({ status: "refused", reason: "admission_refused" });
  expect(await order("d2")).toMatchObject({ status: "started" });

  const second = mimi(() => ({}), port, first.home);
  await second.native.start();
  await until(async () => (await order("d2"))?.status === "completed");
});

test("delegation works without a record, and when the record cannot be written", async () => {
  const broken: PetWorkOrderPort = {
    open: () => Promise.reject(Error("disk full")),
    advance: () => Promise.reject(Error("disk full")),
    unfinished: () => Promise.reject(Error("disk full")),
  };
  for (const port of [undefined, broken]) {
    const m = mimi(() => ({}), port);
    await m.native.start();
    const { taskId } = await m.native.startDelegation(work("d1", "work"));
    await m.stream("work", started("d1", "run-1"));
    await m.stream("work", ended("d1", "run-1"));
    expect(await m.native.get(taskId)).toMatchObject({ status: "completed" });
    expect(m.launches).toHaveLength(1);
  }
});

test("an id that belongs to another dispatch sends nothing and leaves that order alone", async () => {
  const { port, order } = await record();
  await port.open({
    messageId: petDelegationClientMessageId("d1"),
    targetSessionId: "elsewhere",
  });
  const m = mimi(() => ({}), port);
  await m.native.start();
  await expect(m.native.startDelegation(work("d1", "work"))).rejects.toThrow("already bound");
  await m.close();
  expect(m.launches).toHaveLength(0);
  expect(await order("d1")).toMatchObject({ status: "accepted", targetSessionId: "elsewhere" });
});

async function until(done: () => Promise<boolean>) {
  const limit = Date.now() + 15_000;
  while (!(await done())) {
    if (Date.now() > limit) throw Error("Timed out");
    await Bun.sleep(10);
  }
}
