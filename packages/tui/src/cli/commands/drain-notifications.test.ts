import { describe, test, expect } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  drainBackgroundNotifications,
  hasRunningBackgroundWork,
  waitForServices,
} from "./drain-notifications.js";
import {
  asyncAgentRegistry,
  backgroundJobRegistry,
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

test("opt-in service handoff covers both service modes and is bounded and session scoped", async () => {
  let ready = 0;
  for (const policy of ["automatic", "none", "explicit"] as const) {
    const manager: NonNullable<Parameters<typeof waitForServices>[3]> = {
      listForSession: (sid) =>
        sid === "owned"
          ? [
              { shellId: "s", status: "running" } as ReturnType<
                typeof manager.listForSession
              >[number],
            ]
          : [],
      wakePolicy: () => policy,
    };
    await waitForServices("owned", 0, () => ready++, manager);
    await waitForServices("different", 10, () => ready++, manager);
    await waitForServices("owned", 10, () => ready++, manager);
  }
  expect(ready).toBe(2);
});
