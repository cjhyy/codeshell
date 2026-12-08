import { describe, expect, test } from "bun:test";
import { buildPetProgress, rowMimiStatus, taskProgressState } from "./petProgress";
import type { PetLongTask, PetPendingDecision, PetSessionProjection } from "../../preload/types";
import { buildPetWorkMap } from "./petWorkMap";
import type { PetWorkGroup, PetWorkspaceWorkGroup } from "./petWorkMap";

function session(
  agentSessionId: string,
  overrides: Partial<PetSessionProjection> = {},
): PetSessionProjection {
  return {
    agentSessionId,
    title: agentSessionId,
    workspaceDisplayName: "codeshell",
    runState: "dormant",
    queueDepth: 0,
    lastActivityAt: 1_000,
    pendingDecisionCount: 0,
    freshness: { source: "disk", observedAt: 2_000, workerState: "reclaimed" },
    ...overrides,
  };
}

function pending(
  agentSessionId: string,
  overrides: Partial<PetPendingDecision> = {},
): PetPendingDecision {
  return {
    agentSessionId,
    requestId: "r1",
    workerGeneration: 1,
    kind: "tool_approval",
    title: agentSessionId,
    createdAt: 4_000,
    status: "pending",
    ...overrides,
  };
}

describe("buildPetWorkMap", () => {
  test("keeps each open request addressable when several share one session", () => {
    const decisions = [
      pending("shared", { requestId: "first", routeGeneration: 4 }),
      pending("shared", { requestId: "second", routeGeneration: 8 }),
    ];
    const map = buildPetWorkMap([session("shared")], decisions);
    expect(map.counts.pending).toBe(2);
    expect(map.allItems?.map((row) => row.navigation)).toEqual([
      { agentSessionId: "shared", requestId: "first", routeGeneration: 4 },
      { agentSessionId: "shared", requestId: "second", routeGeneration: 8 },
    ]);
    expect(
      buildPetWorkMap([session("shared")], decisions, {
        dismissedIds: new Set(["pending:shared:first"]),
      }).itemIds.pending,
    ).toEqual(["pending:shared:second"]);
  });

  test("groups by structured state and keeps ambiguous sessions visible under Other", () => {
    const pending: PetPendingDecision = {
      agentSessionId: "needs-user",
      requestId: "request-one",
      routeGeneration: 3,
      workerGeneration: 2,
      kind: "ask_user",
      title: "需要用户回答",
      createdAt: 4_000,
      status: "pending",
    };
    const map = buildPetWorkMap(
      [
        session("needs-user", { title: "确认发布范围", pendingDecisionCount: 1 }),
        session("running", {
          title: "修复 Pet 显示",
          runState: "running",
          summary: "正在运行测试",
          lastActivityAt: 5_000,
        }),
        session("keyword-optimization", {
          title: "优化 session 加载性能",
          workspaceDisplayName: "desktop",
          lastActivityAt: 3_000,
        }),
        session("keyword-follow-up", {
          title: "登录流程",
          summary: "下一步需要确认异常场景",
          lastActivityAt: 2_800,
        }),
        session("completed", {
          title: "完成 Pet 拖动",
          runState: "terminal",
          terminal: { status: "completed", at: 2_500 },
          summary: "本轮已完成",
          lastActivityAt: 2_500,
        }),
        session("completed-optimization", {
          title: "优化 Pet 启动速度",
          runState: "terminal",
          terminal: { status: "completed", at: 2_400 },
          summary: "处理完成",
          lastActivityAt: 2_400,
        }),
        session("ambiguous-old", { title: "旧对话" }),
      ],
      [pending],
    );

    expect(map.counts).toEqual({
      running: 1,
      pending: 1,
      completed: 2,
      other: 3,
    });
    expect(map.dismissedCount).toBe(0);
    expect(map.groups.map((group) => group.workspace)).toEqual(["codeshell", "desktop"]);
    const bucket = (group: PetWorkspaceWorkGroup | undefined, name: PetWorkGroup) =>
      group?.buckets.find((b) => b.group === name)?.items ?? [];
    expect(bucket(map.groups[0], "running").map((item) => item.title)).toEqual(["修复 Pet 显示"]);
    expect(bucket(map.groups[0], "pending").map((item) => item.title)).toEqual(["确认发布范围"]);
    expect(bucket(map.groups[0], "pending")[0]?.navigation).toMatchObject({
      agentSessionId: "needs-user",
      requestId: "request-one",
      routeGeneration: 3,
    });
    expect(bucket(map.groups[0], "other").map((item) => item.title)).toEqual([
      "登录流程",
      "旧对话",
    ]);
    expect(bucket(map.groups[1], "other").map((item) => item.title)).toEqual([
      "优化 session 加载性能",
    ]);
  });

  test("filters dismissed rows before counts and display limits are applied", () => {
    const map = buildPetWorkMap(
      [
        session("running", { runState: "running", lastActivityAt: 3_000 }),
        session("completed", {
          runState: "terminal",
          terminal: { status: "completed", at: 2_000 },
          lastActivityAt: 2_000,
        }),
      ],
      [],
      { dismissedIds: new Set(["completed:completed"]) },
    );

    expect(map.counts).toEqual({
      running: 1,
      pending: 0,
      completed: 0,
      other: 0,
    });
    expect(map.dismissedCount).toBe(1);
    expect(map.itemIds.completed).toEqual([]);
    expect(map.groups[0]?.buckets.find((b) => b.group === "completed")?.items ?? []).toEqual([]);
  });

  test("does not bring renderer-archived sessions back from the disk projection", () => {
    const map = buildPetWorkMap(
      [
        session("archived-completed", {
          runState: "terminal",
          terminal: { status: "completed", at: 2_000 },
        }),
        session("visible-running", { runState: "running" }),
      ],
      [],
      { excludedSessionIds: new Set(["archived-completed"]) },
    );

    expect(map.counts).toEqual({
      running: 1,
      pending: 0,
      completed: 0,
      other: 0,
    });
    expect(
      map.groups.flatMap(
        (group) => group.buckets.find((b) => b.group === "completed")?.items ?? [],
      ),
    ).toEqual([]);
  });

  test("retains older included rows for search while preserving display limits and dismissals", () => {
    const map = buildPetWorkMap(
      Array.from({ length: 12 }, (_, index) =>
        session(`completed-${index}`, {
          runState: "terminal",
          terminal: { status: "completed", at: index },
          lastActivityAt: index,
        }),
      ),
      [],
      {
        dismissedIds: new Set(["completed:completed-1"]),
        excludedSessionIds: new Set(["completed-2"]),
      },
    );
    const visible = map.groups.flatMap((group) => group.buckets.flatMap((bucket) => bucket.items));
    const searchable = map.allItems!;
    expect(visible).toHaveLength(8);
    expect(searchable).toHaveLength(10);
    expect(map.counts.completed).toBe(10);
    expect(map.hiddenCount).toBe(2);
    expect(visible.some((item) => item.navigation.agentSessionId === "completed-0")).toBe(false);
    expect(searchable.some((item) => item.navigation.agentSessionId === "completed-0")).toBe(true);
    expect(searchable.some((item) => item.navigation.agentSessionId === "completed-1")).toBe(false);
    expect(searchable.some((item) => item.navigation.agentSessionId === "completed-2")).toBe(false);
  });
});

describe("buildPetWorkMap structured classification", () => {
  test("groups by structured state and never hides an unclassified session", () => {
    const map = buildPetWorkMap(
      [
        session("run", { runState: "running" }),
        session("queued", { runState: "queued" }),
        session("done", { terminal: { status: "completed", at: 5_000 }, runState: "terminal" }),
        session("completed-idle", {
          runState: "idle",
          terminal: { status: "completed", at: 4_500 },
          summary: "本轮已完成:改好了三个文件",
        }),
        session("mystery", { runState: "idle", summary: undefined, title: "随便聊聊" }),
      ],
      [
        {
          agentSessionId: "decide",
          requestId: "r1",
          workerGeneration: 1,
          kind: "ask_user",
          title: "需要你确认",
          createdAt: 4_000,
          status: "pending",
        },
      ],
    );
    const byId = new Map(
      map.groups.flatMap((g) =>
        g.buckets.flatMap((b) => b.items.map((i) => [i.id, i.group] as const)),
      ),
    );
    expect(byId.get("running:run")).toBe("running");
    expect(byId.get("running:queued")).toBe("running");
    expect(byId.get("pending:decide:r1")).toBe("pending");
    expect(byId.get("completed:completed-idle")).toBe("completed");
    expect(byId.get("completed:done")).toBe("completed");
    // The genuinely unclassifiable session lands in "other", not hidden.
    expect(byId.get("other:mystery")).toBe("other");
    expect(map.unclassifiedCount).toBe(0);
    expect(map.counts.other).toBe(1);
  });

  test("filters by workspace when workspaceFilter is provided", () => {
    const map = buildPetWorkMap(
      [
        session("a", { workspaceDisplayName: "alpha", runState: "running" }),
        session("b", { workspaceDisplayName: "beta", runState: "running" }),
      ],
      [],
      { workspaceFilter: "alpha" },
    );
    expect(map.groups.map((g) => g.workspace)).toEqual(["alpha"]);
  });

  test("does not classify by title/summary keywords anymore", () => {
    const map = buildPetWorkMap(
      [session("opt", { runState: "idle", summary: "需要重构性能优化" })],
      [],
    );
    // "优化/重构" no longer routes to a special bucket; idle w/o outcome → other.
    const groups = map.groups.flatMap((g) => g.buckets.map((b) => b.group));
    expect(groups).toContain("other");
    expect(groups).not.toContain("optimization");
  });
});

describe("buildPetWorkMap external + risk tags", () => {
  const findItem = (map: ReturnType<typeof buildPetWorkMap>, sessionId: string) =>
    map.groups
      .flatMap((g) => g.buckets)
      .flatMap((b) => b.items)
      .find((i) => i.navigation.agentSessionId === sessionId);

  test("itemFromSession retains the complete external locator for structured navigation", () => {
    const map = buildPetWorkMap(
      [
        session("s1", {
          external: { cli: "codex", cwd: "/tmp/p" },
          runState: "running",
        }),
      ],
      [],
    );
    expect(findItem(map, "s1")?.external).toEqual({
      cli: "codex",
      cwd: "/tmp/p",
    });
    expect(findItem(map, "s1")?.navigation.external).toEqual({
      cli: "codex",
      cwd: "/tmp/p",
      sessionId: "s1",
    });
  });

  test("external item with an incomplete locator remains tagged but has no navigation target", () => {
    const map = buildPetWorkMap(
      [session("s1", { external: { cli: "codex" }, runState: "running" })],
      [],
    );
    expect(findItem(map, "s1")?.external?.cli).toBe("codex");
    expect(findItem(map, "s1")?.navigation.external).toBeUndefined();
  });

  test("itemFromSession carries pending risk level + tool name", () => {
    const map = buildPetWorkMap(
      [session("s2", { pendingDecisionCount: 1 })],
      [pending("s2", { requestId: "r1", riskLevel: "high", toolName: "Bash" })],
    );
    expect(findItem(map, "s2")?.risk).toEqual({ level: "high", toolName: "Bash" });
  });

  test("local session without external/pending has no external/risk", () => {
    const map = buildPetWorkMap([session("s3", { runState: "running" })], []);
    expect(findItem(map, "s3")?.external).toBeUndefined();
    expect(findItem(map, "s3")?.risk).toBeUndefined();
  });

  test("pendingWithoutSession carries risk level + tool name", () => {
    const map = buildPetWorkMap(
      [],
      [pending("orphan", { requestId: "r9", riskLevel: "medium", toolName: "Write" })],
    );
    expect(findItem(map, "orphan")?.risk).toEqual({ level: "medium", toolName: "Write" });
    expect(findItem(map, "orphan")?.external).toBeUndefined();
  });
});

describe("Mimi work progress", () => {
  function task(
    id: string,
    status: PetLongTask["status"],
    overrides: Partial<PetLongTask> = {},
  ): PetLongTask {
    return {
      schemaVersion: 1,
      id,
      originClientMessageId: id,
      objective: id,
      workspacePath: null,
      sessionId: "reused",
      verificationMode: "turn",
      status,
      phase: "executing",
      attempt: 1,
      revision: 1,
      createdAt: 1,
      updatedAt: 2,
      events: [],
      artifacts: [],
      ...overrides,
    };
  }

  const mimiOf = (row: ReturnType<typeof buildPetProgress>[number] | undefined) =>
    row?.entry.kind === "session" ? row.entry.mimi : undefined;

  test("dispatched work is the session's own row, never a row of its own", () => {
    const sessions = [
      session("done", { terminal: { status: "completed", at: 10, runId: "r1" } }),
      session("moved-on", { terminal: { status: "completed", at: 10, runId: "later" } }),
      session("plain", { terminal: { status: "completed", at: 10 } }),
    ];
    const map = buildPetWorkMap(sessions, []);
    const rows = buildPetProgress(
      [
        task("stopped", "interrupted", { sessionId: "done", runId: "r1" }),
        task("old", "failed", { sessionId: "moved-on", runId: "earlier" }),
      ],
      [],
      map.allItems!,
      sessions,
      [],
    );
    expect(rows.map((row) => row.id).sort()).toEqual([
      "completed:done",
      "completed:moved-on",
      "completed:plain",
    ]);
    const done = rows.find((row) => row.id === "completed:done")!;
    // Mimi's unfinished record says what is next for a session that has gone quiet.
    expect(done.state).toBe("next");
    expect(rowMimiStatus(done)).toBe("interrupted");
    expect(mimiOf(done)).toMatchObject({ current: { id: "stopped" }, stale: false, orphan: false });
    // The session ran again afterwards: it keeps the tag, and its own state counts.
    const moved = rows.find((row) => row.id === "completed:moved-on")!;
    expect(moved.state).toBe("completed");
    expect(rowMimiStatus(moved)).toBeUndefined();
    expect(mimiOf(moved)?.stale).toBe(true);
    expect(mimiOf(rows.find((row) => row.id === "completed:plain"))).toBeUndefined();
  });

  test("sessions opened by one request point at each other; a reused session is not an edge", () => {
    const sessions = [
      session("first", { runState: "running" }),
      session("second", { runState: "running" }),
      session("unrelated", { runState: "running" }),
    ];
    const map = buildPetWorkMap(sessions, []);
    const rows = buildPetProgress(
      [
        task("a", "running", { sessionId: "first", requestClientMessageId: "turn" }),
        task("b", "running", { sessionId: "second", requestClientMessageId: "turn" }),
        task("c", "running", { sessionId: "unrelated" }),
      ],
      [],
      map.allItems!,
      sessions,
      [],
    );
    expect(mimiOf(rows.find((row) => row.id === "running:first"))).toMatchObject({
      siblings: ["running:second"],
      origins: ["turn"],
    });
    expect(mimiOf(rows.find((row) => row.id === "running:second"))?.siblings).toEqual([
      "running:first",
    ]);
    expect(mimiOf(rows.find((row) => row.id === "running:unrelated"))?.siblings).toEqual([]);
  });

  test("work whose session is not listed stands in only while it is unfinished", () => {
    const steps = [
      task("a", "completed", { sessionId: "first", requestClientMessageId: "turn" }),
      task("b", "waiting", {
        requestClientMessageId: "turn",
        sessionId: "second",
        phase: "waiting-worker",
        closureDecision: {
          key: "c",
          text: "continue",
          decidedAt: 2,
          launch: { sessionId: "reused", taskId: "c", at: 2 },
        },
      }),
      task("c", "paused", { createdAt: 3 }),
      task("other", "completed"),
      task("waiting", "queued", { sessionId: "not-started" }),
    ];
    const rows = buildPetProgress(steps, [], [], [], []);
    // Ended work and work handed over to a successor are not listed without their session.
    expect(rows.map((row) => [row.id, row.state]).sort()).toEqual([
      ["task:c", "next"],
      ["task:waiting", "running"],
    ]);
    expect(mimiOf(rows.find((row) => row.id === "task:c"))).toMatchObject({
      orphan: true,
      tasks: [{ id: "other" }, { id: "c" }],
    });
    const queued = rows.find((row) => row.id === "task:waiting")!;
    expect(queued.entry.kind === "session" && queued.entry.item.state).toBe("queued");
    expect(taskProgressState(steps[1]!)).toBe("running");
  });

  test("keeps exact request navigation and treats host stops as next steps", () => {
    const sessions = [
      session("reused", { runId: "now" }),
      session("limit", { completionKind: "limit_stop", terminal: { status: "completed", at: 10 } }),
    ];
    const map = buildPetWorkMap(sessions, [
      pending("reused", { requestId: "a" }),
      pending("reused", { requestId: "b" }),
    ]);
    const rows = buildPetProgress(
      [
        task("past", "completed", { runId: "old" }),
        task("current", "running", { runId: "now", createdAt: 2 }),
      ],
      [],
      map.allItems!,
      sessions,
      [],
    );
    expect(rows).toHaveLength(3);
    const waiting = rows.filter((row) => row.state === "pending");
    expect(
      waiting.map((row) => row.entry.kind === "session" && row.entry.item.navigation.requestId),
    ).toEqual(["a", "b"]);
    for (const row of waiting) {
      expect(mimiOf(row)).toMatchObject({
        current: { id: "current" },
        tasks: [{ id: "past" }, { id: "current" }],
      });
    }
    expect(rows.find((r) => r.title === "limit")?.state).toBe("next");
  });
  test("failed work whose opened session is no longer listed does not wait in next", () => {
    const rows = buildPetProgress(
      [
        // Its session was archived (or deleted): the catalog no longer lists it.
        task("archived", "failed", { sessionId: "gone", runId: "r1", startedAt: 1 }),
        task("dropped", "interrupted", { sessionId: "hidden", startedAt: 1 }),
        // A launch that never opened a session has nothing else to stand in for it.
        task("never-opened", "failed", { sessionId: "not-created" }),
      ],
      [],
      [],
      [],
      [],
    );
    expect(rows.map((row) => [row.id, row.state])).toEqual([["task:never-opened", "next"]]);
  });

  test("a later success in the same session or request settles an earlier failure", () => {
    const sessions = [
      session("failed-here", { terminal: { status: "failed", at: 5, runId: "r1" } }),
      session("retried-there", { terminal: { status: "completed", at: 9, runId: "r2" } }),
    ];
    const map = buildPetWorkMap(sessions, []);
    const rows = buildPetProgress(
      [
        task("first", "failed", {
          sessionId: "failed-here",
          requestClientMessageId: "turn",
          runId: "r1",
          completedAt: 5,
        }),
        task("second", "completed", {
          sessionId: "retried-there",
          requestClientMessageId: "turn",
          runId: "r2",
          createdAt: 6,
          completedAt: 9,
        }),
        // Same session: a long run finished after a later launch failed.
        task("long", "completed", { sessionId: "pending-launch", completedAt: 9 }),
        task("quick-fail", "failed", { sessionId: "pending-launch", createdAt: 3, completedAt: 5 }),
        // A success before the failure settles nothing.
        task("early", "completed", { sessionId: "still-failed", completedAt: 2 }),
        task("late-fail", "failed", { sessionId: "still-failed", createdAt: 3, completedAt: 5 }),
      ],
      [],
      map.allItems!,
      sessions,
      [],
    );
    expect(rows.filter((row) => row.state === "next").map((row) => row.id)).toEqual([
      "task:late-fail",
    ]);
    expect(rows.find((row) => row.id === "completed:retried-there")?.state).toBe("completed");
  });
});
