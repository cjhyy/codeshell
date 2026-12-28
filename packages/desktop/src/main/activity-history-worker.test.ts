// The real worker thread's end-to-end suite runs under node --test in
// packages/desktop/scripts/activity-history-worker.test.mjs.
import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  ActivityHistoryWorker,
  type ActivityHistoryWorkerRequest,
} from "./activity-history-worker-client.js";

class FakeWorker extends EventEmitter {
  requests: ActivityHistoryWorkerRequest[] = [];
  terminated = false;
  referenced = false;
  postMessage(request: ActivityHistoryWorkerRequest) {
    this.requests.push(request);
  }
  ref() {
    this.referenced = true;
    return this;
  }
  unref() {
    this.referenced = false;
    return this;
  }
  async terminate() {
    this.terminated = true;
    this.emit("exit", 1);
    return 1;
  }
  ready() {
    this.emit("message", { type: "ready" });
  }
  reply(index: number, error?: string) {
    this.emit("message", { id: this.requests[index]!.id, error });
  }
}

test("history shutdown drains accepted policy writes and maintenance before terminating", async () => {
  const worker = new FakeWorker();
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => worker);
  const writing = history.setConfig({ captureContent: false });
  const closing = history.close();
  expect(worker.requests).toHaveLength(0);
  worker.ready();
  expect(worker.requests.map((request) => request.method)).toEqual(["setConfig", "flush"]);
  await expect(history.list()).rejects.toThrow("closed");
  expect(worker.terminated).toBe(false);
  expect(worker.referenced).toBe(true);
  worker.reply(0);
  await writing;
  expect(worker.terminated).toBe(false);
  worker.reply(1);
  await closing;
  expect(worker.terminated).toBe(true);
  expect(history.close()).toBe(closing);
});

test.each(["error", "exit"])(
  "worker %s rejects pending reads and closes cleanly",
  async (event) => {
    const worker = new FakeWorker();
    const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => worker);
    const reads = [history.usage(), history.sessions()].map((pending) =>
      pending.catch((error) => error),
    );
    worker.emit(event, event === "error" ? new Error("fixture crash") : 7);
    expect((await Promise.all(reads)).every((value) => value instanceof Error)).toBe(true);
    await expect(history.close()).rejects.toThrow();
    expect(worker.terminated).toBe(true);
    expect(worker.referenced).toBe(false);
  },
);

test.each(["error", "exit"])(
  "history recovers on demand after %s without replaying writes",
  async (event) => {
    const workers: FakeWorker[] = [];
    const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    });
    const registration = history.mimiExternalActivity({ projectCwds: ["/registered"] });
    const old = workers[0]!;
    old.ready();
    old.reply(0);
    await registration;
    const write = history.setConfig({ captureContent: false }).catch((error) => error);
    old.emit(event, event === "error" ? new Error("fixture crash") : 7);
    expect(await write).toBeInstanceOf(Error);
    expect(workers).toHaveLength(1);
    const reads = [
      history.focusDigests({
        request: { now: 1, since: 0, seen: {}, ignored: [], limit: 1 },
        native: [],
      }),
      history.mimiRecentSessions({ sinceDays: 7 }),
      history.usage(),
    ].map((read) => read.catch((error) => error));
    expect(workers).toHaveLength(2);
    const next = workers[1]!;
    old.ready();
    old.emit("error", new Error("late"));
    old.emit("exit", 1);
    expect(next.requests).toEqual([]);
    next.ready();
    expect(next.requests.map((r) => r.method)).toEqual([
      "mimiExternalActivity",
      "focusDigests",
      "mimiRecentSessions",
      "activity/usage",
    ]);
    expect(next.requests[0]?.input).toEqual({ projectCwds: ["/registered"] });
    for (const [index] of next.requests.entries()) next.reply(index);
    expect(await Promise.all(reads)).toEqual([undefined, undefined, undefined]);
    const closing = history.close();
    next.reply(4);
    await closing;
    await expect(history.list()).rejects.toThrow("closed");
    expect(workers).toHaveLength(2);
  },
);

test("a failed cold start retries only a fresh request and close settles concurrent scans", async () => {
  const worker = new FakeWorker();
  let attempts = 0;
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => {
    if (++attempts === 1) throw new Error("startup failed");
    return worker;
  });
  await expect(history.list()).rejects.toThrow("startup failed");
  const scan = history.mimiRecentSessions({ sinceDays: 7 }).catch((error) => error);
  worker.ready();
  expect(worker.requests.map((r) => r.method)).toEqual(["mimiRecentSessions"]);
  const closing = history.close();
  worker.reply(1);
  await closing;
  expect((await scan).message).toContain("closed");
});

test("a failed restart during a scope change cannot restore the previous roots", async () => {
  const first = new FakeWorker();
  const next = new FakeWorker();
  let starts = 0;
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => {
    if (++starts === 2) throw Error("startup failed");
    return starts === 1 ? first : next;
  });
  const registered = history.mimiExternalActivity({ projectCwds: ["/old"] });
  first.ready();
  first.reply(0);
  await registered;
  first.emit("exit", 1);
  await expect(history.mimiExternalActivity({ projectCwds: [] })).rejects.toThrow("startup failed");
  const read = history.mimiRecentSessions({ sinceDays: 7 });
  next.ready();
  expect(next.requests[0]).toMatchObject({
    method: "mimiExternalActivity",
    input: { projectCwds: [] },
  });
  next.reply(0);
  next.reply(1);
  await read;
  const closing = history.close();
  next.reply(2);
  await closing;
});

test("a full read queue still admits the serialized project visibility change", async () => {
  const worker = new FakeWorker();
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => worker);
  const reads = Array.from({ length: 64 }, () => history.getConfig());
  const change = history.mimiExternalActivity({ projectCwds: ["/new"] }).catch((error) => error);
  worker.ready();
  worker.requests.forEach((_, i) => worker.reply(i));
  await Promise.all(reads);
  expect(await change).toBeUndefined();
  expect(worker.requests.at(-1)?.input).toEqual({ projectCwds: ["/new"] });
  const closing = history.close();
  worker.reply(65);
  await closing;
});

test("a rejected query does not poison later reads and queued requests stay bounded", async () => {
  const worker = new FakeWorker();
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => worker);
  const invalid = history.get("../foreign").catch((error) => error);
  worker.ready();
  worker.reply(0, "Invalid model trace id");
  expect((await invalid).message).toBe("Invalid model trace id");
  const reads = Array.from({ length: 64 }, () => history.getConfig());
  await expect(history.usage()).rejects.toThrow("Too many pending");
  const closing = history.close();
  for (let index = 1; index < worker.requests.length; index++) worker.reply(index);
  await Promise.all(reads);
  await closing;
});

test("a cold quit cancels unstarted dashboard reads without waiting for imports", async () => {
  const worker = new FakeWorker();
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => worker);
  const reads = [
    history.mimiExternalActivity({}),
    history.view("activity/runs", {}),
    history.view("profiles/list", { target: null }),
    history.focusDigests({
      request: { now: 1, since: 0, seen: {}, ignored: [], limit: 1 },
      native: [],
    }),
  ].map((read) => read.catch((error) => error));
  const closing = history.close();
  await closing;
  expect(worker.terminated).toBe(true);
  expect(
    (await Promise.all(reads)).every(
      (error) => error instanceof Error && /closed/.test(error.message),
    ),
  ).toBe(true);
  worker.ready();
  expect(worker.requests).toEqual([]);
});

test("a cold quit preserves FIFO when an accepted write follows a dashboard read", async () => {
  const worker = new FakeWorker();
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => worker);
  const read = history.mimiExternalActivity({});
  const input: { sessionId: string; action: "undo" | "redo" } = {
    sessionId: "owned",
    action: "undo",
  };
  const write = history.turnHistory(input, new Int32Array(new SharedArrayBuffer(4)));
  input.action = "redo";
  const closing = history.close();
  worker.ready();
  expect(worker.requests.map(({ method }) => method)).toEqual([
    "mimiExternalActivity",
    "files/turnHistory",
    "flush",
  ]);
  worker.reply(0);
  expect(worker.requests[1]?.input).toEqual({ sessionId: "owned", action: "undo" });
  worker.reply(1);
  await Promise.all([read, write]);
  expect(worker.terminated).toBe(false);
  worker.reply(2);
  await closing;
  expect(worker.terminated).toBe(true);
});

test("a slow external session list cannot delay chat writes, the memory index or shutdown", async () => {
  const threads: FakeWorker[] = [];
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => {
    const worker = new FakeWorker();
    threads.push(worker);
    return worker;
  });
  const scan = history.externalSessions({ kind: "claude-code", cwd: "/fixture", all: true })
    .catch((error: Error) => error);
  const other = history.externalSessions({ kind: "codex", cwd: "/fixture" })
    .catch((error: Error) => error);
  threads[0]!.ready();
  const write = history.mimiChat("mimi/chat.append", { petSessionId: "pet-1", entries: [] });
  const memory = history.externalMemoryIndex({ projectDir: "/fixture" });
  expect(threads).toHaveLength(2);
  const [reader, activity] = threads as [FakeWorker, FakeWorker];
  activity.ready();
  expect(reader.requests.map((r) => r.method)).toEqual(["externalSessions", "externalSessions"]);
  expect(activity.requests.map((r) => r.method)).toEqual(["mimi/chat.append", "externalMemoryIndex"]);
  activity.reply(0);
  activity.reply(1);
  await Promise.all([write, memory]);
  const closing = history.close();
  expect(activity.requests[2]?.method).toBe("flush");
  activity.reply(2);
  await closing;
  expect(reader.terminated).toBe(true);
  expect(activity.terminated).toBe(true);
  expect(await scan).toBeInstanceOf(Error);
  expect(await other).toBeInstanceOf(Error);
  await expect(history.externalSessions({ cwd: "/fixture", kind: "codex" })).rejects.toThrow("closed");
});

test("the next scan recovers from a reader exit without reopening the activity thread", async () => {
  const workers: FakeWorker[] = [];
  const history = new ActivityHistoryWorker({ sessionsDir: "/fixture" }, () => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker;
  });
  const job = history.getConfig();
  workers[0]!.ready();
  const input = { cwd: "/fixture", kind: "codex" } as const;
  const first = history.externalSessions(input);
  expect(workers).toHaveLength(2);
  workers[1]!.emit("exit", 1);
  await expect(first).rejects.toThrow("exited");
  const next = history.externalSessions(input);
  workers[2]!.ready();
  expect(workers[2]!.requests).toHaveLength(1);
  workers[2]!.reply(0);
  workers[0]!.reply(0);
  await Promise.all([next, job]);
  const closing = history.close();
  workers[0]!.reply(1);
  await closing;
  expect(workers.every((worker) => worker.terminated)).toBe(true);
});
