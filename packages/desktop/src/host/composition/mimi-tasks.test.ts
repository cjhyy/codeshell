import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { NativeMimiTasks } from "../../main/desktop-host/mimi-task-client.js";
import { mimiPrivatePeers, nodePrivatePort } from "../native-peer.js";
import { HostBusinessCalls } from "./business-calls.js";
import { HostedMimiTasks, PetLongTaskStore } from "@cjhyy/code-shell-pet/host";

test("only the Host owns the committed task ledger and a withdrawn native control cannot cancel a task", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mimi-host-ledger-"));
  const file = join(directory, "long-tasks.json");
  const seed = new PetLongTaskStore(file);
  await seed.create({
    id: "test-task",
    sessionId: "test-session",
    objective: "Await a decision",
    originClientMessageId: "seed",
    at: 5,
    workspacePath: null,
  });
  await seed.transition("test-task", { kind: "started", at: 6 });
  await seed.transition("test-task", { kind: "interrupted", at: 7, reason: "offline" });
  const { host, native, commands } = connectTasks(directory);
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<boolean>();
  native.configure({
    launcher: {
      start: async () => {
        throw Error("No launch expected");
      },
    },
    worker: {
      hasLiveWorker: () => {
        entered.resolve();
        return released.promise;
      },
      requestWorker: async () => {
        throw Error("No worker control expected");
      },
    },
  });
  try {
    expect(await native.get("test-task")).toMatchObject({ status: "interrupted" });
    expect(await native.query({ taskId: "test-task", limit: 1 })).toMatchObject({
      tasks: [{ taskId: "test-task", status: "interrupted" }],
    });
    await native.start();
    const grant = new AbortController();
    const control = native.control({ taskId: "test-task", action: "cancel" }, grant.signal);
    await entered.promise;
    grant.abort();
    released.resolve(false);
    await expect(control).rejects.toThrow();
    expect(await native.activeForSession("test-session")).toMatchObject({ status: "interrupted" });
    expect(JSON.parse(await readFile(file, "utf8")).tasks[0].status).toBe("interrupted");
    expect(await native.control({ taskId: "test-task", action: "pause" })).toMatchObject({
      ok: true,
      task: { status: "paused" },
    });
    expect((await host.snapshot()).tasks[0]?.status).toBe("paused");
  } finally {
    released.resolve(false);
    native.stop();
    commands.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a task list that cannot be read yet starts by itself once it can", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mimi-host-ledger-"));
  const file = join(directory, "long-tasks.json");
  const seed = new PetLongTaskStore(file);
  await seed.create({
    id: "test-task",
    sessionId: "test-session",
    objective: "Await a decision",
    originClientMessageId: "seed",
    at: 5,
    workspacePath: null,
  });
  const saved = await readFile(file, "utf8");
  // A directory in the file's place cannot be read as one, whoever runs this.
  await rm(file);
  await mkdir(file);
  const host = new HostedMimiTasks(
    directory,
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
  );
  const commands = new HostBusinessCalls({ "mimi/tasks": (cmd, grant) => host.run(cmd, grant) });
  let seq = 0;
  const native: NativeMimiTasks = new NativeMimiTasks(
    (cmd) => commands.run(String(++seq), "mimi/tasks", cmd),
    () => {
      const { port1, port2 } = new MessageChannel();
      host.bind(nodePrivatePort(port1));
      native.bind(nodePrivatePort(port2));
    },
  );
  const failures: string[] = [];
  native.configure({
    launcher: {
      start: async () => {
        throw Error("No launch expected");
      },
    },
    worker: {
      hasLiveWorker: () => false,
      requestWorker: async () => {
        throw Error("No worker control expected");
      },
    },
    onBackgroundError: (operation, error) => failures.push(`${operation}: ${error}`),
  });
  const listed = Promise.withResolvers<string[]>();
  native.subscribe((snapshot) => listed.resolve(snapshot.tasks.map((task) => task.id)));
  try {
    await expect(native.start()).rejects.toThrow("regular file");
    await expect(native.getSnapshot()).rejects.toThrow("regular file");
    await rm(file, { recursive: true });
    await writeFile(file, saved, { mode: 0o600 });
    // Windows that were told of the failure get the list without asking again.
    expect(await listed.promise).toEqual(["test-task"]);
    expect(await native.control({ taskId: "test-task", action: "cancel" })).toMatchObject({
      ok: true,
      task: { status: "cancelled" },
    });
    expect(failures).toHaveLength(1);
  } finally {
    native.stop();
    commands.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function connectTasks(directory: string) {
  const host = new HostedMimiTasks(
    directory,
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
  );
  const commands = new HostBusinessCalls({ "mimi/tasks": (cmd, grant) => host.run(cmd, grant) });
  let seq = 0;
  const native = new NativeMimiTasks(
    async (cmd, signal) => {
      const id = String(++seq);
      const abort = () => commands.revoke(id);
      signal?.throwIfAborted();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        return await commands.run(id, "mimi/tasks", cmd);
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
    () => {
      const { port1, port2 } = new MessageChannel();
      host.bind(nodePrivatePort(port1));
      native.bind(nodePrivatePort(port2));
    },
  );
  return { host, commands, native };
}

test("the private task bridge verifies a missing wait and forwards the report and scoped stop", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mimi-wait-"));
  const seed = new PetLongTaskStore(join(directory, "long-tasks.json"));
  await seed.create({
    id: "waiting",
    sessionId: "work",
    objective: "Prepare",
    originClientMessageId: "mimi-launch-v1:test",
    clientMessageId: "submitted",
    launchDigest: "a".repeat(64),
    at: 5,
    workspacePath: null,
  });
  await seed.transition("waiting", { kind: "started", at: 6 });
  await seed.transition("waiting", { kind: "waiting-worker", at: 7, waitingFor: "a reply" });
  const { host, native, commands } = connectTasks(directory);
  const reported = Promise.withResolvers<string>();
  const calls: string[] = [];
  native.configure({
    launcher: {
      start: async () => {
        throw Error("unexpected launch");
      },
    },
    worker: {
      hasLiveWorker: () => true,
      requestWorker: async (method, params) => {
        if (params.sessionId !== "work" || params.expectedClientMessageId !== "submitted")
          throw Error("wrong recipient");
        calls.push(method);
        if (method === "agent/queuedInput" && params.includeBackground === true)
          return { ok: true, result: { background: "clear" } };
        if (method === "agent/cancel" && params.withdrawInput === true)
          return { ok: true, result: { stopped: false, idle: true, withdrawn: true } };
        throw Error("unexpected command");
      },
    },
    onTaskInterrupted: async (task) => reported.resolve(task.id),
  });
  try {
    await native.start();
    expect(await reported.promise).toBe("waiting");
    expect((await native.control({ taskId: "waiting", action: "cancel" })).ok).toBe(true);
    expect(calls).toEqual(["agent/queuedInput", "agent/cancel"]);
    expect((await host.snapshot()).tasks[0]?.status).toBe("cancelled");
  } finally {
    native.stop();
    commands.close();
    await host.close();
    await rm(directory, { recursive: true, force: true });
  }
});
