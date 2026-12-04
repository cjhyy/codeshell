import { describe, expect, test } from "bun:test";
import { SessionIndex } from "./session-index.js";

const catalog = [
  {
    sessionId: "work-a",
    title: "Work A",
    workspaceDisplayName: "alpha",
    updatedAt: 100,
    origin: "desktop" as const,
    kind: "work" as const,
  },
];

describe("SessionIndex", () => {
  test("the live projection reports a provider stop as blocked after work finished", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    index.applyStreamEvent({
      sessionId: "work-a",
      generation: 1,
      version: 1,
      observedAt: 101,
      event: {
        type: "turn_complete",
        reason: "completed",
        outcome: { didWork: true, backgroundPending: false, modelStop: "filtered" },
      },
    });
    expect(index.get("work-a")).toMatchObject({
      runState: "terminal",
      terminal: { status: "failed" },
      summary: "本轮受阻：模型提供方过滤了这次回复",
    });
  });

  test("budget exhaustion is visibly incomplete even when final text claims completion", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    index.applyStreamEvent({
      sessionId: "work-a",
      generation: 1,
      version: 1,
      observedAt: 101,
      event: { type: "turn_complete", reason: "max_turns", text: "Everything is done" } as never,
    });
    expect(index.get("work-a")).toMatchObject({
      terminal: { status: "failed" },
      summary: "预算已用尽，任务未完成",
    });
  });

  test("does not replace the current projection with an older run start", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    const send = (version: number, event: any) =>
      index.applyStreamEvent({
        sessionId: "work-a",
        generation: 1,
        version,
        observedAt: 200 + version,
        event,
      });
    send(1, { type: "session_started", sessionId: "work-a", promptTokens: 0, runId: "old" });
    send(2, {
      type: "session_started",
      sessionId: "work-a",
      promptTokens: 0,
      runId: "new",
      previousRunId: "old",
    });
    send(3, { type: "session_started", sessionId: "work-a", promptTokens: 0, runId: "old" });
    send(4, { type: "turn_complete", reason: "completed", runId: "old" });
    expect(index.get("work-a")).toMatchObject({ runId: "new", runState: "running" });
    expect(index.get("work-a")?.terminal).toBeUndefined();
  });

  test("isolates child terminals while retaining child progress", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    const send = (version: number, event: any) =>
      index.applyStreamEvent({
        sessionId: "work-a",
        generation: 1,
        version,
        observedAt: 200 + version,
        event,
      });
    send(1, { type: "session_started", sessionId: "work-a", promptTokens: 0, runId: "parent" });
    send(2, { type: "stream_request_start", turnNumber: 1, runId: "parent" });
    send(3, {
      type: "tool_use_start",
      agentId: "child",
      runId: "child-run",
      toolCall: { id: "tool", toolName: "Bash", args: {} },
    });
    expect(index.get("work-a")?.summary).toBe("正在运行 Bash");
    for (const [offset, event] of [
      { type: "turn_complete", reason: "completed" },
      { type: "turn_complete", reason: "completed", completionKind: "background_wait" },
      { type: "error", error: "child failed" },
    ].entries()) {
      send(4 + offset, { ...event, agentId: "child", runId: "child-run" });
      expect(index.get("work-a")).toMatchObject({ runState: "running", terminal: undefined });
      expect(index.get("work-a")?.completionKind).toBeUndefined();
    }
  });

  test("rejects a previous run terminal even with a newer timestamp and cursor", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    const send = (version: number, event: any) =>
      index.applyStreamEvent({
        sessionId: "work-a",
        generation: 1,
        version,
        observedAt: 200 + version,
        event,
      });
    send(1, { type: "session_started", sessionId: "work-a", promptTokens: 0, runId: "new" });
    send(2, { type: "stream_request_start", turnNumber: 1, runId: "new" });
    send(3, { type: "turn_complete", reason: "completed", runId: "old" });
    expect(index.get("work-a")).toMatchObject({ runState: "running", terminal: undefined });
    send(4, { type: "turn_complete", reason: "completed" });
    expect(index.get("work-a")?.terminal).toBeUndefined();
    send(5, { type: "turn_complete", reason: "completed", runId: "new" });
    expect(index.get("work-a")?.terminal).toMatchObject({ status: "completed", runId: "new" });
  });

  test("projects disk-only work sessions without creating a live session", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 110 });

    expect(index.list()).toEqual([
      expect.objectContaining({
        agentSessionId: "work-a",
        runState: "dormant",
        queueDepth: 0,
        title: "Work A",
        freshness: { source: "disk", observedAt: 110, workerState: "unknown" },
      }),
    ]);
  });

  test("maps live idle, queued, running and pending decision state", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });

    index.applyLiveSnapshot({
      generation: 1,
      version: 1,
      observedAt: 200,
      sessions: [{ sessionId: "work-a", busy: false, queueDepth: 0, lastActivityAt: 190 }],
    });
    expect(index.get("work-a")?.runState).toBe("idle");

    index.applyLiveSnapshot({
      generation: 1,
      version: 2,
      observedAt: 210,
      sessions: [{ sessionId: "work-a", busy: false, queueDepth: 2, lastActivityAt: 205 }],
    });
    expect(index.get("work-a")?.runState).toBe("queued");

    index.applyLiveSnapshot({
      generation: 1,
      version: 3,
      observedAt: 220,
      sessions: [{ sessionId: "work-a", busy: true, queueDepth: 1, lastActivityAt: 215 }],
    });
    expect(index.get("work-a")?.runState).toBe("running");

    index.applyStreamEvent({
      sessionId: "work-a",
      generation: 1,
      version: 4,
      observedAt: 225,
      event: { type: "tool_use_start", toolCall: { id: "t1", toolName: "Bash", args: {} } },
    });

    index.setPendingDecisionCount("work-a", 1, {
      generation: 1,
      version: 5,
      observedAt: 230,
    });
    expect(index.get("work-a")).toMatchObject({
      runState: "running",
      phase: "waiting-decision",
      pendingDecisionCount: 1,
    });

    index.setPendingDecisionCount("work-a", 0, {
      generation: 1,
      version: 6,
      observedAt: 240,
    });
    expect(index.get("work-a")).toMatchObject({
      runState: "running",
      phase: "tool",
      summary: "正在运行 Bash",
      pendingDecisionCount: 0,
    });
    expect(index.get("work-a")?.phase).not.toBe("waiting-decision");
    expect(index.get("work-a")?.summary).not.toContain("等待用户决定");
  });

  test("waiting is a display phase and does not turn a dormant session into running", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });

    index.setPendingDecisionCount("work-a", 1, {
      generation: 1,
      version: 1,
      observedAt: 200,
    });

    expect(index.get("work-a")).toMatchObject({
      runState: "dormant",
      phase: "waiting-decision",
      pendingDecisionCount: 1,
    });
  });

  test("reduces ordered stream events and rejects stale versions", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    const event = (
      version: number,
      value: Parameters<SessionIndex["applyStreamEvent"]>[0]["event"],
    ) =>
      index.applyStreamEvent({
        sessionId: "work-a",
        generation: 2,
        version,
        observedAt: 300 + version,
        event: value,
      });

    event(1, { type: "stream_request_start", turnNumber: 1 });
    expect(index.get("work-a")).toMatchObject({
      runState: "running",
      phase: "model",
      summary: "模型处理中",
    });

    event(2, { type: "tool_use_start", toolCall: { id: "t1", toolName: "Bash", args: {} } });
    expect(index.get("work-a")).toMatchObject({ phase: "tool", summary: "正在运行 Bash" });

    event(3, { type: "context_compact", strategy: "summary", before: 20, after: 5 });
    expect(index.get("work-a")).toMatchObject({
      phase: "compacting",
      summary: "正在整理上下文",
    });

    event(4, { type: "turn_complete", reason: "completed" });
    expect(index.get("work-a")).toMatchObject({
      runState: "terminal",
      terminal: { status: "completed", at: 304 },
    });

    event(3, { type: "error", error: "stale secret" });
    expect(index.get("work-a")?.terminal?.status).toBe("completed");

    index.applyLiveSnapshot({
      generation: 2,
      version: 5,
      observedAt: 305,
      sessions: [{ sessionId: "work-a", busy: false, queueDepth: 2, lastActivityAt: 305 }],
    });
    expect(index.get("work-a")?.runState).toBe("queued");

    event(6, { type: "error", error: "token sk-test-secret" });
    expect(index.get("work-a")).toMatchObject({
      runState: "terminal",
      summary: "运行失败",
      terminal: { status: "failed", at: 306 },
    });
  });

  test("keeps background-wait boundaries non-terminal across live and disk projection", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    index.applyStreamEvent({
      sessionId: "work-a",
      generation: 1,
      version: 1,
      observedAt: 200,
      event: {
        type: "turn_complete",
        reason: "completed",
        completionKind: "background_wait",
      },
    });
    expect(index.get("work-a")).toMatchObject({
      runState: "idle",
      completionKind: "background_wait",
      summary: "等待后台结果",
    });
    expect(index.get("work-a")?.terminal).toBeUndefined();

    const recovered = new SessionIndex();
    recovered.replaceCatalog({
      owner: "local-user",
      observedAt: 300,
      sessions: [
        {
          ...catalog[0]!,
          status: "completed",
          completionKind: "background_wait",
        },
      ],
    });
    expect(recovered.get("work-a")).toMatchObject({
      runState: "dormant",
      completionKind: "background_wait",
    });
    expect(recovered.get("work-a")?.terminal).toBeUndefined();
  });

  test("builds safe bounded summaries without copying event payloads", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    index.applyStreamEvent({
      sessionId: "work-a",
      generation: 1,
      version: 1,
      observedAt: 200,
      event: {
        type: "tool_use_start",
        toolCall: {
          id: "t1",
          toolName: "Bash\nsk-secret-that-must-not-leak-and-is-intentionally-very-long",
          args: { command: "rm -rf /", token: "sk-another-secret" },
        },
      },
    });

    const summary = index.get("work-a")?.summary ?? "";
    expect(summary).not.toContain("\n");
    expect(summary).not.toContain("rm -rf");
    expect(summary).not.toContain("another-secret");
    expect(summary.length).toBeLessThanOrEqual(64);
  });

  test("distinguishes abnormal disconnect from normal worker reclaim", () => {
    const makeRunning = () => {
      const index = new SessionIndex();
      index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
      index.applyLiveSnapshot({
        generation: 1,
        version: 1,
        observedAt: 200,
        sessions: [{ sessionId: "work-a", busy: true, queueDepth: 0, lastActivityAt: 200 }],
      });
      return index;
    };

    const disconnected = makeRunning();
    disconnected.applyWorkerLifecycle({
      state: "disconnected",
      generation: 1,
      version: 2,
      observedAt: 210,
    });
    expect(disconnected.get("work-a")).toMatchObject({
      runState: "unknown",
      title: "Work A",
      freshness: { workerState: "disconnected" },
    });

    const reclaimed = makeRunning();
    reclaimed.applyWorkerLifecycle({
      state: "reclaimed",
      generation: 1,
      version: 2,
      observedAt: 210,
    });
    expect(reclaimed.get("work-a")).toMatchObject({
      runState: "dormant",
      title: "Work A",
      freshness: { source: "disk", workerState: "reclaimed" },
    });
  });

  test("filters non-local, pet, ephemeral and sub-agent catalog entries", () => {
    const index = new SessionIndex();
    index.replaceCatalog({
      owner: "another-user" as "local-user",
      observedAt: 100,
      sessions: catalog,
    });
    expect(index.list()).toEqual([]);

    index.replaceCatalog({
      owner: "local-user",
      observedAt: 110,
      sessions: [
        ...catalog,
        { sessionId: "pet", updatedAt: 1, kind: "pet" },
        { sessionId: "quick", updatedAt: 2, ephemeral: true },
        { sessionId: "child", updatedAt: 3, origin: "subagent" },
        { sessionId: "owned-child", updatedAt: 4, parentSessionId: "work-a" },
      ],
    });
    expect(index.list().map((session) => session.agentSessionId)).toEqual(["work-a"]);
  });

  test("does not retain live state after catalog removal and same-id recreation", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 100 });
    index.applyStreamEvent({
      sessionId: "work-a",
      generation: 1,
      version: 1,
      observedAt: 200,
      event: { type: "tool_use_start", toolCall: { id: "t1", toolName: "Bash", args: {} } },
    });
    expect(index.get("work-a")?.phase).toBe("tool");

    index.replaceCatalog({ owner: "local-user", sessions: [], observedAt: 210 });
    expect(index.get("work-a")).toBeUndefined();

    index.replaceCatalog({ owner: "local-user", sessions: catalog, observedAt: 220 });
    expect(index.get("work-a")).toMatchObject({
      runState: "dormant",
      pendingDecisionCount: 0,
    });
    expect(index.get("work-a")?.phase).toBeUndefined();
    expect(index.get("work-a")?.summary).toBeUndefined();
  });
});

describe("crash-orphaned active sessions", () => {
  const orphan = [
    {
      sessionId: "work-orphan",
      title: "Crashed run",
      workspaceDisplayName: "alpha",
      updatedAt: 100,
      origin: "desktop" as const,
      kind: "work" as const,
      status: "active" as const,
    },
  ];

  test("does not present a long-idle active session as resumable", () => {
    // status "active" is written when a session starts and never repaired, so a
    // crash/quit leaves it active forever. Mapping that to "dormant" told Mimi
    // the session was merely idle and safe to reuse — the journal records her
    // reusing dead sessions ("错误复用休眠 Session") and the task being
    // cancelled with no output. 31 of 33 active sessions on disk were >1 day
    // idle, one 91 days.
    const index = new SessionIndex();
    // Observed 48h after the session last wrote anything, with no live worker.
    index.replaceCatalog({
      owner: "local-user",
      sessions: orphan,
      observedAt: 100 + 48 * 60 * 60 * 1000,
    });

    const [projection] = index.list();
    expect(projection?.runState).toBe("terminal");
    expect(projection?.terminal?.status).toBe("failed");
  });

  test("keeps a recently-active session dormant so a live resume still works", () => {
    const index = new SessionIndex();
    index.replaceCatalog({ owner: "local-user", sessions: orphan, observedAt: 100 + 60_000 });
    expect(index.list()[0]?.runState).toBe("dormant");
  });
});
