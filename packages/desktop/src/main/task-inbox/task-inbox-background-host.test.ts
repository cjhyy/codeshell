import { expect, test } from "bun:test";
import { createTaskInboxBackgroundHost } from "./task-inbox-background-host.js";

const shell = {
  kind: "shell" as const,
  sourceSession: { sessionId: "session-owner" },
  canCancel: true,
  shell: {
    shellId: "shell-same-id",
    sessionId: "session-owner",
    command: "test",
    cwd: "/tmp",
    status: "running",
    startedAt: 123,
    exitCode: null,
  },
};

test("worker and main registry entries keep separate cancellation authority even with identical IDs", async () => {
  const workerCalls: Array<{ method: string; params: unknown; options: unknown }> = [];
  const mainCalls: unknown[] = [];
  const host = createTaskInboxBackgroundHost({
    readMain: () => [shell] as any,
    cancelMain: async (params) => {
      mainCalls.push(params);
      return true;
    },
    worker: () =>
      ({
        hasLiveWorker: () => true,
        requestWorker: async (
          method: string,
          params: unknown,
          _timeout: unknown,
          options: unknown,
        ) => {
          workerCalls.push({ method, params, options });
          return {
            ok: true,
            result: method === "agent/backgroundWork" ? { items: [shell] } : { cancelled: true },
          };
        },
      }) as any,
  });
  const records = await host.list();
  expect(records.map((row) => row.executionOrigin)).toEqual(["main", "worker"]);
  expect(await host.cancel(records[0])).toBe(true);
  expect(mainCalls).toEqual([
    { sessionId: "session-owner", kind: "shell", workId: "shell-same-id", expectedStartedAt: 123 },
  ]);
  expect(workerCalls).toHaveLength(1);
  expect(await host.cancel(records[1])).toBe(true);
  expect(workerCalls[1]).toMatchObject({
    method: "agent/backgroundWorkCancel",
    params: mainCalls[0],
    options: { meta: { origin: "host", producer: "task-inbox" } },
  });
  expect(await host.cancel(shell)).toBe(false);
});

test("main registry remains visible without a worker and worker read failure is surfaced for stale preservation", async () => {
  const host = createTaskInboxBackgroundHost({
    worker: () => null,
    readMain: () => [shell] as any,
  });
  expect(await host.list()).toMatchObject([
    { executionOrigin: "main", sourceSession: { sessionId: "session-owner" } },
  ]);
  const failing = createTaskInboxBackgroundHost({
    readMain: () => [shell] as any,
    worker: () =>
      ({
        hasLiveWorker: () => true,
        requestWorker: async () => ({ ok: false, message: "Worker disconnected" }),
      }) as any,
  });
  await expect(failing.list()).rejects.toThrow("Worker disconnected");
});

test("read-only restored jobs do not shadow the live worker controller", async () => {
  const retained = {
    kind: "job" as const,
    jobId: "persisted-job",
    sourceSession: { sessionId: "owner" },
    description: "task",
    status: "unknown",
    startedAt: 123,
    canCancel: false,
  };
  const host = createTaskInboxBackgroundHost({
    readMain: () => [retained] as any,
    worker: () =>
      ({
        hasLiveWorker: () => true,
        requestWorker: async () => ({
          ok: true,
          result: { items: [{ ...retained, status: "running", canCancel: true }] },
        }),
      }) as any,
  });
  expect(await host.list()).toEqual([
    { ...retained, status: "running", canCancel: true, executionOrigin: "worker" },
  ]);
});

test("Host-owned live jobs supersede retained records without a native worker and cancel the exact attempt", async () => {
  const cancelled: unknown[] = [];
  const job = {
    kind: "job",
    jobId: "external-job",
    startedAt: 17,
    status: "running",
    canCancel: true,
    sourceSession: { sessionId: "owner" },
  };
  const host = createTaskInboxBackgroundHost({
    worker: () => null,
    readMain: () => [{ ...job, status: "unknown", canCancel: false }] as any,
    hosted: () => ({
      list: async () => [job] as any,
      cancel: async (request) => {
        cancelled.push(request);
        return true;
      },
    }),
  });
  const rows = await host.list();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ executionOrigin: "host", status: "running" });
  expect(await host.cancel(rows[0])).toBe(true);
  expect(cancelled).toEqual([
    { sessionId: "owner", workId: "external-job", kind: "job", expectedStartedAt: 17 },
  ]);
});
