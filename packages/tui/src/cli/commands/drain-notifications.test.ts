import { describe, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createConnection } from "node:net";
import {
  drainBackgroundNotifications,
  hasRunningBackgroundWork,
  waitForServices,
} from "./drain-notifications.js";
import {
  asyncAgentRegistry,
  backgroundJobRegistry,
  backgroundShellManager,
  notificationQueue,
  type NotificationItem,
} from "@cjhyy/code-shell-core/internal";

function item(over: Partial<NotificationItem> = {}): NotificationItem {
  return {
    agentId: "a1",
    description: "background task",
    status: "completed",
    finalText: "done",
    enqueuedAt: 1,
    ...over,
  };
}

describe("drainBackgroundNotifications", () => {
  test("counts a Session-owned DriveAgent-style background job as running work", () => {
    const suffix = `${Date.now()}-${Math.random()}`;
    const sessionId = `headless-drive-session-${suffix}`;
    const jobId = `headless-drive-job-${suffix}`;
    backgroundJobRegistry.start(jobId, sessionId, "DriveAgent(claude): audit");
    try {
      expect(hasRunningBackgroundWork(sessionId)).toBe(true);
      expect(hasRunningBackgroundWork(`${sessionId}-other`)).toBe(false);
    } finally {
      backgroundJobRegistry.finish(jobId, { status: "completed" });
    }
    expect(hasRunningBackgroundWork(sessionId)).toBe(false);
  });

  test("counts a grandchild spawned by a finished child agent as running work", () => {
    const suffix = `${Date.now()}-${Math.random()}`;
    const root = `headless-root-${suffix}`;
    const childSid = `child-session-${suffix}`;
    // Agent A (spawned by the root session) has finished, but it spawned agent
    // B and a DriveAgent job under its OWN child session before exiting. The
    // headless exit wait must see that transitive work, or it truncates it.
    asyncAgentRegistry.register({
      agentId: `agent-a-${suffix}`,
      description: "child agent",
      status: "completed",
      startedAt: 0,
      abort: () => {},
      sessionId: root,
      childSessionId: childSid,
    });
    asyncAgentRegistry.register({
      agentId: `agent-b-${suffix}`,
      description: "grandchild agent",
      status: "running",
      startedAt: 0,
      abort: () => {},
      sessionId: childSid,
    });
    const jobId = `grandchild-job-${suffix}`;
    try {
      expect(hasRunningBackgroundWork(root)).toBe(true);
      asyncAgentRegistry.markCompleted(`agent-b-${suffix}`);
      expect(hasRunningBackgroundWork(root)).toBe(false);
      backgroundJobRegistry.start(jobId, childSid, "DriveAgent(claude): grandchild job");
      expect(hasRunningBackgroundWork(root)).toBe(true);
    } finally {
      asyncAgentRegistry.markCompleted(`agent-b-${suffix}`);
      backgroundJobRegistry.finish(jobId, { status: "completed" });
    }
    expect(hasRunningBackgroundWork(root)).toBe(false);
  });

  test("with wait=false drains only this session while its job is still active", async () => {
    const sessionId = randomUUID();
    const otherSession = randomUUID();
    const jobId = randomUUID();
    backgroundJobRegistry.start(jobId, sessionId, "still running");
    try {
      notificationQueue.enqueue(item({ agentId: "first" }), sessionId);
      notificationQueue.enqueue(item({ agentId: "second" }), sessionId);
      notificationQueue.enqueue(item({ agentId: "unrelated" }), otherSession);
      const out = await drainBackgroundNotifications(sessionId, { wait: false });
      expect(out.map(({ agentId }) => agentId)).toEqual(["first", "second"]);
      expect(hasRunningBackgroundWork(sessionId)).toBe(true);
      expect(notificationQueue.drainAll(sessionId)).toEqual([]);
      expect(notificationQueue.drainAll(otherSession).map(({ agentId }) => agentId)).toEqual([
        "unrelated",
      ]);
    } finally {
      backgroundJobRegistry.finish(jobId, { status: "completed" });
      notificationQueue.drainAll(sessionId);
      notificationQueue.drainAll(otherSession);
    }
  });

  test("wakes before the next timer on terminal agent and job events", async () => {
    const sessionId = randomUUID();
    const jobId = randomUUID();
    const agentId = randomUUID();
    asyncAgentRegistry.register({
      agentId,
      description: "agent",
      status: "running",
      startedAt: 0,
      abort: () => {},
      sessionId,
    });
    backgroundJobRegistry.start(jobId, sessionId, "job");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = drainBackgroundNotifications(sessionId, { timeoutMs: 1000 });
      let drained = false;
      void pending.then(() => {
        drained = true;
      });
      backgroundJobRegistry.finish(jobId, { status: "completed" });
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      expect(drained).toBe(false);
      asyncAgentRegistry.markCompleted(agentId);
      notificationQueue.enqueue(item({ agentId }), sessionId);
      const nextTimer = new Promise<"timer">((resolve) => {
        timer = setTimeout(() => resolve("timer"), 0);
      });
      const out = await Promise.race([pending, nextTimer]);
      expect(out).not.toBe("timer");
      if (out !== "timer") expect(out.map((entry) => entry.agentId)).toEqual([agentId]);
    } finally {
      clearTimeout(timer);
      asyncAgentRegistry.markCompleted(agentId);
      backgroundJobRegistry.finish(jobId, { status: "completed" });
      notificationQueue.drainAll(sessionId);
    }
  });

  test("drains partial results at the deadline and leaves outstanding work active", async () => {
    const sessionId = randomUUID();
    const jobId = randomUUID();
    backgroundJobRegistry.start(jobId, sessionId, "still running");
    try {
      notificationQueue.enqueue(item({ agentId: "partial" }), sessionId);
      const out = await drainBackgroundNotifications(sessionId, { timeoutMs: 20 });
      expect(out.map((entry) => entry.agentId)).toEqual(["partial"]);
      expect(hasRunningBackgroundWork(sessionId)).toBe(true);
    } finally {
      backgroundJobRegistry.finish(jobId, { status: "completed" });
    }
  });
});

test("handoff requires a single matching live service, owned by the requested session", async () => {
  const notified: string[] = [];
  const killed: string[] = [];
  type Manager = NonNullable<Parameters<typeof waitForServices>[3]>;
  const shell = (shellId: string, detectedPort: number, sessionId = "owned") =>
    ({ shellId, sessionId, status: "running", detectedPort, startedAt: 100 }) as ReturnType<
      Manager["listForSession"]
    >[number];
  const shells = [shell("one", 5000), shell("other", 5001), shell("foreign", 5000, "foreign")];
  const manager: Manager = {
    listForSession: () => shells,
    wakePolicy: () => "explicit",
    kill: async (id, sid) => {
      killed.push(sid + "/" + id);
      return { ok: true, status: "killed" };
    },
  };
  const controller = new AbortController();
  const recipient = {
    port: 5000,
    startedAfter: 90,
    connected: () => true,
    signal: controller.signal,
    notify: (id: string) => {
      notified.push(id);
      controller.abort();
    },
  };
  expect(await waitForServices("owned", 0, recipient, manager)).toBe(false);
  expect(await waitForServices("different", 100, recipient, manager)).toBe(false);
  expect(await waitForServices("owned", 100, { ...recipient, startedAfter: 101 }, manager)).toBe(
    false,
  );
  expect(
    await waitForServices("owned", 100, { ...recipient, connected: () => false }, manager),
  ).toBe(false);
  expect(
    await waitForServices("owned", 100, recipient, { ...manager, wakePolicy: () => "automatic" }),
  ).toBe(false);
  shells.push(shell("ambiguous", 5000));
  expect(await waitForServices("owned", 100, recipient, manager)).toBe(false);
  shells.pop();
  expect(killed).toEqual([]);
  expect(await waitForServices("owned", 5000, recipient, manager)).toBe(true);
  expect(notified).toEqual(["one"]);
  expect(killed).toEqual(["owned/other", "owned/one"]);
});

test("service grace cannot keep a finished CLI alive beyond its deadline", async () => {
  const removed: string[] = [];
  const controller = new AbortController();
  const result = await waitForServices(
    "owned",
    20,
    {
      port: 5050,
      startedAfter: 10,
      signal: controller.signal,
      connected: () => true,
      notify: () => {},
    },
    {
      listForSession: () => [
        {
          sessionId: "owned",
          shellId: "service",
          detectedPort: 5050,
          status: "running",
          startedAt: 20,
        } as any,
      ],
      wakePolicy: () => "none",
      kill: async (id) => {
        removed.push(id);
        return { ok: true, status: "killed" };
      },
    },
  );
  expect(result).toBe(true);
  expect(removed).toEqual(["service"]);
});

test("a loopback service is accessible only during its bounded handoff", async () => {
  const sessionId = randomUUID();
  const startedAfter = Date.now();
  const run = backgroundShellManager.spawnBackground({
    sessionId,
    cwd: process.cwd(),
    command: `node -e 'const s=require("node:net").createServer(c=>c.end());s.listen(0,"127.0.0.1",()=>console.log("http://127.0.0.1:"+s.address().port));setTimeout(()=>process.exit(1),10000)' `,
  });
  if (!run.ok) throw new Error(run.error);
  try {
    const detected = () => backgroundShellManager.get(run.shellId)?.detectedPort;
    for (let n = 0; n < 100 && !detected(); n++) await delay(20);
    const port = detected();
    if (!port) throw new Error("No loopback port detected");
    const probe = () =>
      new Promise<boolean>((resolve) => {
        const socket = createConnection({ port, host: "127.0.0.1" });
        socket.once("connect", () => {
          socket.destroy();
          resolve(true);
        });
        socket.once("error", () => resolve(false));
      });
    const controller = new AbortController();
    let notified = false;
    const handoff = waitForServices(sessionId, 3000, {
      port,
      startedAfter,
      connected: () => true,
      notify: () => {
        notified = true;
      },
      signal: controller.signal,
    });
    try {
      expect(notified).toBe(true);
      expect(await probe()).toBe(true);
    } finally {
      controller.abort();
      await handoff;
    }
    expect(await probe()).toBe(false);
  } finally {
    await backgroundShellManager.kill(run.shellId, sessionId);
  }
}, 8000);
