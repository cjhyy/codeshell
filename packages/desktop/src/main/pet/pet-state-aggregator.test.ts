import { describe, expect, test } from "bun:test";
import type {
  PetProjectionDelta,
  PetProjectionSnapshotResult,
  PetSessionProjection,
} from "@cjhyy/code-shell-core";
import type { DiskSessionMeta, ListDiskSessionsResult } from "@cjhyy/code-shell-server/storage";
import type { ListSessionOptions } from "../../shared/disk-session-query";
import {
  PetStateAggregator,
  type AgentBridgePetEvent,
  type DesktopPetProjectionEvent,
  type PetStateBridge,
} from "./pet-state-aggregator";
import { PetWorkerProjectionGeneration } from "./pet-worker-generation";

function disk(id: string, overrides: Partial<DiskSessionMeta> = {}): DiskSessionMeta {
  return {
    id,
    engineSessionId: id,
    cwd: `/Users/me/work/${id}`,
    title: `Disk ${id}`,
    updatedAt: 1_000,
    origin: "desktop",
    ...overrides,
  };
}

function live(id: string, overrides: Partial<PetSessionProjection> = {}): PetSessionProjection {
  return {
    owner: "local-user",
    agentSessionId: id,
    coreSessionId: `core-${id}`,
    runState: "running",
    queueDepth: 0,
    lastActivityAt: 2_000,
    pendingDecisionCount: 0,
    freshness: { source: "live-snapshot", observedAt: 2_000, workerState: "active" },
    ...overrides,
  };
}

function workerSnapshot(
  version: number,
  sessions: PetSessionProjection[] = [],
): PetProjectionSnapshotResult {
  return {
    // ChatSessionManager's real stdio construction defaults every process to generation 1.
    workerGeneration: 1,
    snapshotVersion: version,
    observedAt: 2_000,
    sessions,
    pending: [],
  };
}

class FakeBridge implements PetStateBridge {
  active = false;
  snapshot: PetProjectionSnapshotResult | null = null;
  snapshotError: Error | null = null;
  snapshotRequests = 0;
  private listener?: (event: AgentBridgePetEvent) => void | Promise<void>;

  hasLiveWorker(): boolean {
    return this.active;
  }

  async requestPetProjectionSnapshot(): Promise<PetProjectionSnapshotResult | null> {
    this.snapshotRequests += 1;
    if (this.snapshotError) throw this.snapshotError;
    return this.snapshot;
  }

  subscribePetProjection(
    listener: (event: AgentBridgePetEvent) => void | Promise<void>,
  ): () => void {
    this.listener = listener;
    return () => {
      if (this.listener === listener) this.listener = undefined;
    };
  }

  async emit(event: AgentBridgePetEvent): Promise<void> {
    await this.listener?.(event);
  }
}

function pagedCatalog(initial: DiskSessionMeta[]) {
  // Mirror listDiskSessions: the on-disk catalog is served mtime-descending
  // (ties broken by id), which is the ordering the incremental cursor relies on.
  const sort = (rows: DiskSessionMeta[]) =>
    [...rows].sort(
      (a, b) => b.updatedAt - a.updatedAt || a.engineSessionId.localeCompare(b.engineSessionId),
    );
  let sessions = sort(initial);
  const callArgs: Array<{ limit: number; cursor?: string }> = [];
  const readSessionIds: string[] = [];
  const list = async ({
    limit,
    cursor,
    sessionId,
    includeArchived,
  }: ListSessionOptions): Promise<ListDiskSessionsResult> => {
    callArgs.push({ limit, cursor });
    const visible = sessions.filter(
      (row) =>
        (!sessionId || row.id === sessionId) && (includeArchived || row.archivedAt === undefined),
    );
    const start = cursor ? Number(cursor) : 0;
    const page = visible.slice(start, start + limit);
    for (const session of page) readSessionIds.push(session.engineSessionId);
    const next = start + page.length;
    return { sessions: page, nextCursor: next < visible.length ? String(next) : null };
  };
  return {
    list,
    replace: (next: DiskSessionMeta[]) => (sessions = sort(next)),
    callArgs,
    readSessionIds,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe("PetStateAggregator", () => {
  test("projects persisted model evidence on cold and live CodeShell rows", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = workerSnapshot(1, [live("same-id"), live("live-only")]);
    const aggregator = new PetStateAggregator({
      bridge,
      catalogRefreshIntervalMs: 0,
      listDiskSessions: pagedCatalog([
        disk("same-id", { provider: "codex", model: "gpt-synthetic" }),
        disk("cc-backed", { provider: "claude-code" }),
        disk("native", { provider: "openrouter", model: "anthropic/claude-synthetic" }),
        disk("no-evidence", { title: "Codex", model: " " }),
      ]).list,
    });
    try {
      await aggregator.start();
      const models = () =>
        Object.fromEntries(
          aggregator.getSnapshot().sessions.map((row) => [row.agentSessionId, row.modelLabel]),
        );
      expect(models()).toEqual({
        "same-id": "Codex",
        "cc-backed": "Claude Code",
        native: "anthropic/claude-synthetic",
        "no-evidence": undefined,
        "live-only": undefined,
      });
      await bridge.emit({ kind: "lifecycle", state: "reclaimed" });
      expect(models()["same-id"]).toBe("Codex");
    } finally {
      aggregator.stop();
    }
  });

  test("keeps sub-agent catalog rows out of Mimi's ordinary work view", async () => {
    const aggregator = new PetStateAggregator({
      bridge: new FakeBridge(),
      listDiskSessions: pagedCatalog([
        disk("parent"),
        disk("child", { parentSessionId: "parent", origin: "subagent" }),
        disk("legacy-child", { parentSessionId: "parent" }),
        disk("orphan-child", { origin: "subagent" }),
      ]).list,
    });

    await aggregator.start();

    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "parent",
    ]);
    aggregator.stop();
  });

  test("filters quick chats from both disk and live worker projections", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = {
      ...workerSnapshot(8, [live("work-visible"), live("qchat-private")]),
      pending: [
        {
          owner: "local-user",
          agentSessionId: "qchat-private",
          coreSessionId: "qchat-private",
          requestId: "private-decision",
          workerGeneration: 1,
          kind: "ask_user",
          title: "private quick-chat decision",
          createdAt: 2_000,
          status: "pending",
        },
      ],
    };
    const aggregator = new PetStateAggregator({
      bridge,
      // Model an older/alternate catalog provider that has not applied its own
      // ephemeral-session filter yet.
      listDiskSessions: pagedCatalog([disk("work-visible"), disk("qchat-disk")]).list,
      catalogRefreshIntervalMs: 0,
    });

    await aggregator.start();
    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "work-visible",
    ]);
    expect(aggregator.getSnapshot().pending).toEqual([]);

    const events: DesktopPetProjectionEvent[] = [];
    aggregator.subscribe((event) => events.push(event));
    await bridge.emit({
      kind: "delta",
      delta: {
        workerGeneration: 1,
        version: 9,
        observedAt: 3_000,
        kind: "session-upsert",
        session: live("qchat-late"),
      },
    });
    expect(events).toEqual([]);
    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "work-visible",
    ]);
  });

  test("periodically refreshes the durable work catalog and observes external changes", async () => {
    const bridge = new FakeBridge();
    const catalog = pagedCatalog([disk("one")]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      catalogRefreshIntervalMs: 5,
      now: () => 3_000,
    });

    await aggregator.start();
    catalog.replace([disk("two", { updatedAt: 2_000 })]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "two",
    ]);
    aggregator.stop();
  });

  test("reads every disk page without spawning a worker and exposes only display workspace names", async () => {
    const bridge = new FakeBridge();
    const catalog = pagedCatalog([
      disk("one"),
      disk("two"),
      disk("three", { status: "completed" }),
    ]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      pageSize: 2,
      now: () => 3_000,
    });

    await aggregator.start();

    expect(bridge.snapshotRequests).toBe(0);
    expect(aggregator.getSnapshot()).toMatchObject({ workerState: "reclaimed", generation: 0 });
    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "one",
      "three",
      "two",
    ]);
    expect(aggregator.getSnapshot().sessions[0]).toMatchObject({
      runState: "dormant",
      workspaceDisplayName: "one",
    });
    expect(
      aggregator.getSnapshot().sessions.find((session) => session.agentSessionId === "three"),
    ).toMatchObject({ runState: "terminal", terminal: { status: "completed" } });
    expect(JSON.stringify(aggregator.getSnapshot())).not.toContain("/Users/me/work");
  });

  test("overlays a live snapshot and applies only ordered same-generation deltas", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    const generation = new PetWorkerProjectionGeneration();
    generation.beginWorker();
    bridge.snapshot = generation.normalizeSnapshot(workerSnapshot(8, [live("one")]));
    const catalog = pagedCatalog([disk("one"), disk("two")]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      now: () => 3_000,
    });
    await aggregator.start();

    expect(aggregator.getSnapshot()).toMatchObject({ workerState: "active", generation: 1 });
    expect(
      aggregator.getSnapshot().sessions.find((session) => session.agentSessionId === "one")
        ?.runState,
    ).toBe("running");
    expect(
      aggregator.getSnapshot().sessions.find((session) => session.agentSessionId === "one"),
    ).toMatchObject({ title: "Disk one", workspaceDisplayName: "one" });
    expect(JSON.stringify(aggregator.getSnapshot())).not.toContain("core-one");

    const delta: PetProjectionDelta = {
      workerGeneration: 1,
      version: 9,
      observedAt: 3_100,
      kind: "session-upsert",
      session: live("one", { runState: "idle" }),
    };
    await bridge.emit({ kind: "delta", delta });
    await bridge.emit({ kind: "delta", delta });
    expect(
      aggregator.getSnapshot().sessions.find((session) => session.agentSessionId === "one")
        ?.runState,
    ).toBe("idle");
    expect(
      aggregator.getSnapshot().sessions.find((session) => session.agentSessionId === "one"),
    ).toMatchObject({ title: "Disk one", workspaceDisplayName: "one" });
    expect(aggregator.getSnapshot().version).toBe(1);
  });

  test("reconciles a finalizing live event with the current durable terminal state", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = workerSnapshot(8, [live("one")]);
    const catalog = pagedCatalog([disk("one", { status: "active" })]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      now: () => 3_000,
    });
    await aggregator.start();
    catalog.replace([disk("one", { status: "completed", updatedAt: 2_500 })]);
    const events: DesktopPetProjectionEvent[] = [];
    aggregator.subscribe((event) => events.push(event));

    await bridge.emit({
      kind: "delta",
      delta: {
        workerGeneration: 1,
        version: 9,
        observedAt: 2_600,
        kind: "session-upsert",
        session: live("one", {
          runState: "idle",
          phase: "finalizing",
          summary: "turn closed",
          lastActivityAt: 2_400,
        }),
      },
    });

    expect(events.at(-1)).toMatchObject({
      kind: "session-upsert",
      observedAt: 3_000,
      session: {
        title: "Disk one",
        workspaceDisplayName: "one",
        runState: "terminal",
        phase: undefined,
        terminal: { status: "completed", at: 2_500 },
      },
    });
    expect(aggregator.getSnapshot().sessions[0]).toMatchObject({
      runState: "terminal",
      phase: undefined,
      terminal: { status: "completed", at: 2_500 },
    });
  });

  test("a disk-only filtered run retains its stop reason after a worker restart", async () => {
    const aggregator = new PetStateAggregator({
      bridge: new FakeBridge(),
      listDiskSessions: pagedCatalog([
        disk("one", { status: "completed", updatedAt: 2500, modelStop: "filtered" }),
      ]).list,
      now: () => 3000,
    });
    await aggregator.start();
    expect(aggregator.getSnapshot().sessions[0]).toMatchObject({
      runState: "terminal",
      summary: "模型提供方过滤了这次回复。",
      terminal: { status: "failed", at: 2500 },
    });
  });

  test("a disk session ended when it last ran, not when its directory was last touched", async () => {
    const aggregator = new PetStateAggregator({
      bridge: new FakeBridge(),
      // A bookkeeping write bumped the directory mtime (updatedAt) a week later.
      listDiskSessions: pagedCatalog([
        disk("one", { status: "completed", updatedAt: 900_000, activityAt: 2_500 }),
      ]).list,
      now: () => 1_000_000,
    });
    await aggregator.start();
    expect(aggregator.getSnapshot().sessions[0]).toMatchObject({
      lastActivityAt: 2_500,
      terminal: { status: "completed", at: 2_500 },
    });
  });

  test("preserves active work whose ordinary summary mentions a background wait", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = workerSnapshot(8, [
      live("one", {
        runState: "running",
        summary: "等待后台结果",
        lastActivityAt: 2_000,
      }),
    ]);
    const catalog = pagedCatalog([disk("one", { status: "completed", updatedAt: 2_500 })]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      now: () => 3_000,
    });

    await aggregator.start();

    expect(aggregator.getSnapshot().sessions[0]).toMatchObject({
      runState: "running",
      summary: "等待后台结果",
      terminal: undefined,
    });
  });

  test("replaces a stale background wait with the newer durable terminal state", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = workerSnapshot(8, [
      live("one", {
        runState: "idle",
        summary: "Waiting for a tool",
        completionKind: "background_wait",
        lastActivityAt: 2_000,
      }),
    ]);
    const catalog = pagedCatalog([disk("one", { status: "completed", updatedAt: 2_500 })]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      now: () => 3_000,
    });

    await aggregator.start();

    expect(aggregator.getSnapshot().sessions[0]).toEqual(
      expect.objectContaining({
        runState: "terminal",
        phase: undefined,
        summary: undefined,
        completionKind: undefined,
        terminal: { status: "completed", at: 2_500 },
        lastActivityAt: 2_500,
      }),
    );
  });

  test("keeps a newer background wait over an older durable terminal state", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = workerSnapshot(8, [
      live("one", {
        runState: "idle",
        summary: "等待后台结果",
        completionKind: "background_wait",
        lastActivityAt: 2_000,
      }),
    ]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: pagedCatalog([disk("one", { status: "completed", updatedAt: 1_500 })]).list,
      now: () => 3_000,
    });

    await aggregator.start();

    expect(aggregator.getSnapshot().sessions[0]).toEqual(
      expect.objectContaining({
        runState: "idle",
        summary: "等待后台结果",
        completionKind: "background_wait",
        terminal: undefined,
        lastActivityAt: 2_000,
      }),
    );
  });

  test("serializes deltas while an older finalizing event awaits disk reconciliation", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = workerSnapshot(8, [live("one")]);
    const finalizingRefreshStarted = deferred<void>();
    const releaseFinalizingRefresh = deferred<ListDiskSessionsResult>();
    let catalogCalls = 0;
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: async () => {
        catalogCalls += 1;
        if (catalogCalls === 1) return { sessions: [disk("one")], nextCursor: null };
        finalizingRefreshStarted.resolve();
        return releaseFinalizingRefresh.promise;
      },
    });
    await aggregator.start();
    const events: DesktopPetProjectionEvent[] = [];
    aggregator.subscribe((event) => events.push(event));

    const finalizing = bridge.emit({
      kind: "delta",
      delta: {
        workerGeneration: 1,
        version: 9,
        observedAt: 3_000,
        kind: "session-upsert",
        session: live("one", { phase: "finalizing", summary: "closing" }),
      },
    });
    await finalizingRefreshStarted.promise;
    const newer = bridge.emit({
      kind: "delta",
      delta: {
        workerGeneration: 1,
        version: 10,
        observedAt: 3_100,
        kind: "session-upsert",
        session: live("one", { phase: "tool", summary: "new turn" }),
      },
    });

    // The newer delta is queued at the aggregator boundary, not emitted while
    // version 9 is still awaiting its durable overlay.
    await Promise.resolve();
    expect(events).toEqual([]);
    releaseFinalizingRefresh.resolve({ sessions: [disk("one")], nextCursor: null });
    await Promise.all([finalizing, newer]);

    expect(
      events.map((event) => (event.kind === "session-upsert" ? event.session.phase : null)),
    ).toEqual(["finalizing", "tool"]);
    expect(aggregator.getSnapshot().sessions[0]).toMatchObject({
      phase: "tool",
      summary: "new turn",
    });
  });

  test("reconciles a new generation, discards old deltas and replaces live overlay", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    const generation = new PetWorkerProjectionGeneration();
    generation.beginWorker();
    bridge.snapshot = generation.normalizeSnapshot(workerSnapshot(3, [live("old")]));
    const aggregator = new PetStateAggregator({ bridge, listDiskSessions: pagedCatalog([]).list });
    await aggregator.start();

    const oldDelta = generation.normalizeDelta({
      workerGeneration: 1,
      version: 99,
      observedAt: 5_000,
      kind: "session-upsert",
      session: live("ghost"),
    });
    generation.beginWorker();
    bridge.snapshot = generation.normalizeSnapshot(workerSnapshot(1, [live("new")]));
    await bridge.emit({
      kind: "delta",
      delta: generation.normalizeDelta({
        workerGeneration: 1,
        version: 2,
        observedAt: 4_000,
        kind: "session-upsert",
        session: live("new"),
      }),
    });
    expect(bridge.snapshotRequests).toBe(2);
    expect(aggregator.getSnapshot()).toMatchObject({ generation: 2, workerState: "active" });
    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "new",
    ]);

    await bridge.emit({
      kind: "delta",
      delta: oldDelta,
    });
    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "new",
    ]);
  });

  test("fails a rejected live reconciliation closed instead of remaining reconciling", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshotError = new Error("worker snapshot failed");
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: pagedCatalog([disk("one")]).list,
      now: () => 4_000,
    });

    await expect(aggregator.start()).resolves.toBeUndefined();
    expect(aggregator.getSnapshot()).toMatchObject({
      workerState: "disconnected",
      pending: [],
      sessions: [
        {
          agentSessionId: "one",
          runState: "unknown",
          freshness: { workerState: "disconnected" },
        },
      ],
    });

    bridge.snapshotError = null;
    bridge.snapshot = workerSnapshot(1, [live("one")]);
    await bridge.emit({ kind: "lifecycle", state: "active" });
    expect(aggregator.getSnapshot()).toMatchObject({
      workerState: "active",
      sessions: [{ agentSessionId: "one", runState: "running" }],
    });

    const events: DesktopPetProjectionEvent[] = [];
    aggregator.subscribe((event) => events.push(event));
    bridge.snapshotError = new Error("worker snapshot failed again");
    await expect(bridge.emit({ kind: "lifecycle", state: "active" })).resolves.toBeUndefined();
    expect(events.map((event) => event.kind)).toEqual(["worker-state", "reset"]);
    expect(aggregator.getSnapshot()).toMatchObject({
      workerState: "disconnected",
      pending: [],
    });
  });

  test("distinguishes normal reclaim from disconnect and fails pending closed", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = {
      ...workerSnapshot(1, [live("one")]),
      pending: [
        {
          owner: "local-user",
          agentSessionId: "one",
          coreSessionId: "core-one",
          requestId: "req-1",
          workerGeneration: 1,
          kind: "ask_user",
          title: "Need input",
          createdAt: 2_000,
          status: "pending",
        },
      ],
    };
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: pagedCatalog([disk("one")]).list,
    });
    await aggregator.start();

    await bridge.emit({ kind: "lifecycle", state: "reclaimed" });
    expect(aggregator.getSnapshot()).toMatchObject({ workerState: "reclaimed", pending: [] });
    expect(aggregator.getSnapshot().sessions[0].runState).toBe("dormant");

    bridge.snapshot = workerSnapshot(1, [live("one")]);
    await bridge.emit({ kind: "lifecycle", state: "active" });
    await bridge.emit({ kind: "lifecycle", state: "disconnected" });
    expect(aggregator.getSnapshot()).toMatchObject({ workerState: "disconnected", pending: [] });
    expect(aggregator.getSnapshot().sessions[0].runState).toBe("unknown");
  });

  test("refreshes disk truth so closed or deleted sessions do not remain as ghosts", async () => {
    const bridge = new FakeBridge();
    const catalog = pagedCatalog([disk("gone"), disk("keep")]);
    const aggregator = new PetStateAggregator({ bridge, listDiskSessions: catalog.list });
    await aggregator.start();
    catalog.replace([disk("keep")]);

    // A full refresh is the delete-aware path: the mtime cursor cannot observe a
    // vanished session on its own, so removals are reconciled by rebuilding.
    await aggregator.refreshCatalog(true, { full: true });

    expect(aggregator.getSnapshot().sessions.map((session) => session.agentSessionId)).toEqual([
      "keep",
    ]);
  });

  test("incremental refresh only pages sessions newer than the last high-water mark", async () => {
    const bridge = new FakeBridge();
    // Three sessions at the low end (100) live in a later page; only the newest
    // matters after the first refresh establishes the high-water mark.
    const catalog = pagedCatalog([
      disk("a1", { updatedAt: 100 }),
      disk("a2", { updatedAt: 100 }),
      disk("b", { updatedAt: 200 }),
    ]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      pageSize: 1,
      now: () => 5_000,
    });
    await aggregator.start();
    catalog.callArgs.length = 0; // reset the recorded (limit,cursor) calls
    catalog.readSessionIds.length = 0;

    catalog.replace([
      disk("a1", { updatedAt: 100 }),
      disk("a2", { updatedAt: 100 }),
      disk("b", { updatedAt: 200 }),
      disk("c", { updatedAt: 300 }),
    ]);
    await aggregator.refreshCatalog(false);

    // Incremental refresh pages c (300) and b (200), then fetches the first
    // older page (a1 at 100 < 200) only to detect the boundary and halt. The
    // remaining older page holding a2 is never fetched.
    expect(aggregator.getSnapshot().sessions.some((s) => s.agentSessionId === "c")).toBe(true);
    expect(catalog.readSessionIds).not.toContain("a2");
    // The older sessions are retained from the prior refresh rather than rebuilt.
    expect(aggregator.getSnapshot().sessions.map((s) => s.agentSessionId)).toEqual([
      "a1",
      "a2",
      "b",
      "c",
    ]);
    // A full pass would have fetched all four pages; incremental stops earlier.
    expect(catalog.callArgs.length).toBeLessThan(4);
  });

  test("a session that jumps ahead in mtime (e.g. archival) is re-read incrementally", async () => {
    const bridge = new FakeBridge();
    const catalog = pagedCatalog([disk("a", { updatedAt: 100 }), disk("b", { updatedAt: 200 })]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      pageSize: 10,
      now: () => 5_000,
    });
    await aggregator.start();
    catalog.readSessionIds.length = 0;

    // "a" is rewritten (its mtime jumps past the prior high-water 200): it now
    // sorts to the front and its updated title must be picked up incrementally.
    catalog.replace([
      disk("a", { updatedAt: 300, title: "archived a" }),
      disk("b", { updatedAt: 200 }),
    ]);
    await aggregator.refreshCatalog(false);

    expect(catalog.readSessionIds).toContain("a");
    expect(aggregator.getSnapshot().sessions.find((s) => s.agentSessionId === "a")?.title).toBe(
      "archived a",
    );
  });

  test("a freshly archived session is evicted by a full refresh, not left as a ghost", async () => {
    const bridge = new FakeBridge();
    // "done" is a completed session held in the catalog; after auto-archive it
    // is filtered out of the default listDiskSessions result (modeled by
    // dropping it from the catalog). An INCREMENTAL refresh cannot observe the
    // absence — it would leave "done" as a ghost — so the auto-archive trigger
    // runs a FULL refresh, which rebuilds the held Map from disk truth.
    const catalog = pagedCatalog([
      disk("done", { status: "completed", updatedAt: 100 }),
      disk("keep", { status: "active", updatedAt: 200 }),
    ]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      pageSize: 10,
      now: () => 5_000,
    });
    await aggregator.start();
    expect(
      aggregator
        .getSnapshot()
        .sessions.map((s) => s.agentSessionId)
        .sort(),
    ).toEqual(["done", "keep"]);

    // Simulate the archive write: "done" now carries archivedAt and therefore
    // disappears from the default-filtered catalog.
    catalog.replace([disk("keep", { status: "active", updatedAt: 200 })]);

    // Incremental alone would NOT drop "done" (no page ever reports its removal).
    await aggregator.refreshCatalog(false);
    expect(aggregator.getSnapshot().sessions.some((s) => s.agentSessionId === "done")).toBe(true);

    // The full refresh the trigger issues after archiving evicts the ghost.
    await aggregator.refreshCatalog(true, { full: true });
    expect(aggregator.getSnapshot().sessions.map((s) => s.agentSessionId)).toEqual(["keep"]);
  });

  test("incremental refresh does not miss a new session sharing the high-water mtime", async () => {
    const bridge = new FakeBridge();
    // "dup" shares mtime 200 with the already-held "b" but is not yet in the
    // catalog: <= high-water alone must not stop paging when the id is unseen.
    const catalog = pagedCatalog([disk("a", { updatedAt: 100 }), disk("b", { updatedAt: 200 })]);
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      pageSize: 1,
      now: () => 5_000,
    });
    await aggregator.start();

    catalog.replace([
      disk("a", { updatedAt: 100 }),
      disk("b", { updatedAt: 200 }),
      disk("dup", { updatedAt: 200 }),
    ]);
    await aggregator.refreshCatalog(false);

    expect(aggregator.getSnapshot().sessions.some((s) => s.agentSessionId === "dup")).toBe(true);
  });

  test("observes a failed background refresh after session removal without rejecting the bridge", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = workerSnapshot(8, [live("one")]);
    let failRefresh = false;
    const backgroundErrors: Array<{ operation: string; error: unknown }> = [];
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: async () => {
        if (failRefresh) throw new Error("catalog unavailable");
        return { sessions: [disk("one")], nextCursor: null };
      },
      onBackgroundError: (operation, error) => backgroundErrors.push({ operation, error }),
    });
    await aggregator.start();
    failRefresh = true;

    await expect(
      bridge.emit({
        kind: "delta",
        delta: {
          workerGeneration: 1,
          version: 9,
          observedAt: 3_000,
          kind: "session-remove",
          sessionId: "one",
        },
      }),
    ).resolves.toBeUndefined();
    await Promise.resolve();

    expect(backgroundErrors).toHaveLength(1);
    expect(backgroundErrors[0]).toMatchObject({
      operation: "session-remove-refresh",
      error: expect.objectContaining({ message: "catalog unavailable" }),
    });
  });

  test("revalidates structured navigation against current disk and pending generations", async () => {
    const bridge = new FakeBridge();
    bridge.active = true;
    bridge.snapshot = {
      ...workerSnapshot(4, [live("one")]),
      pending: [
        {
          owner: "local-user",
          agentSessionId: "one",
          coreSessionId: "core-one",
          requestId: "req-1",
          routeGeneration: 3,
          workerGeneration: 1,
          kind: "tool_approval",
          title: "Approve Write",
          createdAt: 2_000,
          status: "pending",
        },
      ],
    };
    const catalog = pagedCatalog([disk("one")]);
    const aggregator = new PetStateAggregator({ bridge, listDiskSessions: catalog.list });
    await aggregator.start();

    expect(
      await aggregator.resolveNavigation({
        agentSessionId: "one",
        snapshotVersion: aggregator.getSnapshot().version,
        generation: 1,
        requestId: "req-1",
        routeGeneration: 3,
      }),
    ).toMatchObject({
      status: "ok",
      pendingStatus: "pending",
      target: { uiSessionId: "one", projectPath: "/Users/me/work/one" },
    });

    const pendingRequest = {
      agentSessionId: "one",
      snapshotVersion: aggregator.getSnapshot().version,
      generation: 1,
      requestId: "req-1",
      routeGeneration: 3,
    };
    // Catalog refreshes and unrelated Session updates advance the shared cursor,
    // but neither changes the identity of this still-pending question.
    await aggregator.refreshCatalog();
    await bridge.emit({
      kind: "delta",
      delta: {
        workerGeneration: 1,
        version: 5,
        observedAt: 3_000,
        kind: "session-upsert",
        session: live("other"),
      },
    });
    expect(aggregator.getSnapshot().version).toBeGreaterThan(pendingRequest.snapshotVersion);
    expect(await aggregator.resolveNavigation(pendingRequest)).toMatchObject({
      status: "ok",
      pendingStatus: "pending",
    });

    for (const mismatch of [{ routeGeneration: 4 }, { generation: 2 }]) {
      expect(await aggregator.resolveNavigation({ ...pendingRequest, ...mismatch })).toMatchObject({
        status: "stale",
        pendingStatus: "resolved",
      });
    }

    catalog.replace([disk("one"), disk("two")]);
    expect(
      await aggregator.resolveNavigation({ ...pendingRequest, agentSessionId: "two" }),
    ).toMatchObject({ status: "stale", pendingStatus: "resolved" });

    expect(
      await aggregator.resolveNavigation({
        agentSessionId: "one",
        snapshotVersion: 0,
        generation: 0,
        requestId: "resolved",
      }),
    ).toMatchObject({ status: "stale", pendingStatus: "resolved" });

    catalog.replace([disk("one", { archivedAt: 2_900 }), disk("other")]);
    expect(await aggregator.resolveNavigation(pendingRequest)).toEqual({
      status: "archived",
      pendingStatus: "pending",
    });

    await bridge.emit({
      kind: "delta",
      delta: {
        workerGeneration: 1,
        version: 6,
        observedAt: 3_100,
        kind: "pending-remove",
        sessionId: "one",
        requestId: "req-1",
        status: "resolved",
      },
    });
    expect(await aggregator.resolveNavigation(pendingRequest)).toEqual({
      status: "archived",
      pendingStatus: "resolved",
    });
    catalog.replace([disk("one")]);
    expect(await aggregator.resolveNavigation(pendingRequest)).toMatchObject({
      status: "stale",
      pendingStatus: "resolved",
    });

    catalog.replace([]);
    expect(
      await aggregator.resolveNavigation({
        agentSessionId: "one",
        snapshotVersion: 0,
        generation: 1,
      }),
    ).toEqual({ status: "not-found" });
  });

  test("carries the work-memory boundary history in every snapshot and pushes live changes", async () => {
    const bridge = new FakeBridge();
    const catalog = pagedCatalog([disk("one")]);
    let boundaries: { boundaryBeforeMessageId: string; brief?: string }[] = [];
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: catalog.list,
      now: () => 3_000,
      workMemorySegments: () => boundaries,
    });
    await aggregator.start();

    // Empty until the store records a boundary.
    expect(aggregator.getSnapshot().workMemorySegments).toEqual([]);

    const events: DesktopPetProjectionEvent[] = [];
    aggregator.subscribe((event) => events.push(event));

    // A new segment opens: the provider now yields one boundary, and the
    // aggregator both reflects it in the next snapshot and pushes it live.
    boundaries = [{ boundaryBeforeMessageId: "pet-a", brief: "未完成任务:\n- 重构 X" }];
    aggregator.notifyWorkMemorySegmentsChanged();

    expect(aggregator.getSnapshot().workMemorySegments).toEqual([
      { boundaryBeforeMessageId: "pet-a", brief: "未完成任务:\n- 重构 X" },
    ]);
    const pushed = events.find((event) => event.kind === "work-memory-segments");
    expect(pushed).toBeDefined();
    expect(pushed).toMatchObject({
      kind: "work-memory-segments",
      segments: [{ boundaryBeforeMessageId: "pet-a", brief: "未完成任务:\n- 重构 X" }],
    });
  });
});

function externalSession(id: string): Parameters<PetStateAggregator["upsertExternalSession"]>[0] {
  return {
    agentSessionId: id,
    title: `Codex ${id}`,
    workspaceDisplayName: "proj-a",
    runState: "running",
    phase: "tool",
    summary: "正在运行 Bash",
    queueDepth: 0,
    lastActivityAt: 5_000,
    pendingDecisionCount: 0,
    external: { cli: "codex", cwd: "/tmp/proj-a" },
    freshness: { source: "external-tail", observedAt: 5_000, workerState: "active" },
  };
}

describe("external session source", () => {
  test("upsert/remove merge into snapshot and emit projection events", async () => {
    const bridge: PetStateBridge = {
      hasLiveWorker: () => false,
      requestPetProjectionSnapshot: async () => null,
      subscribePetProjection: () => () => {},
    };
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: async () => ({ sessions: [], nextCursor: null }),
      catalogRefreshIntervalMs: 0,
    });
    await aggregator.start();
    const events: DesktopPetProjectionEvent[] = [];
    aggregator.subscribe((event) => events.push(event));

    aggregator.upsertExternalSession(externalSession("thread-a"));
    expect(events.at(-1)).toMatchObject({ kind: "session-upsert" });
    const snapshot = aggregator.getSnapshot();
    const found = snapshot.sessions.find((s) => s.agentSessionId === "thread-a");
    expect(found?.external?.cli).toBe("codex");
    expect(found?.runState).toBe("running");

    aggregator.removeExternalSession("thread-a");
    expect(events.at(-1)).toMatchObject({ kind: "session-remove", sessionId: "thread-a" });
    expect(aggregator.getSnapshot().sessions.some((s) => s.agentSessionId === "thread-a")).toBe(
      false,
    );
    aggregator.stop();
  });

  test("worker disconnect does not overwrite external sessions to unknown", async () => {
    let emitLifecycle: ((event: AgentBridgePetEvent) => void) | undefined;
    const bridge: PetStateBridge = {
      hasLiveWorker: () => false,
      requestPetProjectionSnapshot: async () => null,
      subscribePetProjection: (listener) => {
        emitLifecycle = listener;
        return () => {};
      },
    };
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: async () => ({ sessions: [], nextCursor: null }),
      catalogRefreshIntervalMs: 0,
    });
    await aggregator.start();
    aggregator.upsertExternalSession(externalSession("thread-a"));
    emitLifecycle!({ kind: "lifecycle", state: "disconnected" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const found = aggregator.getSnapshot().sessions.find((s) => s.agentSessionId === "thread-a");
    expect(found?.runState).toBe("running");
    expect(found?.freshness.workerState).toBe("active");
    aggregator.stop();
  });

  test("external and disk sessions coexist in the snapshot", async () => {
    const bridge: PetStateBridge = {
      hasLiveWorker: () => false,
      requestPetProjectionSnapshot: async () => null,
      subscribePetProjection: () => () => {},
    };
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: async () => ({ sessions: [disk("local-1")], nextCursor: null }),
      catalogRefreshIntervalMs: 0,
    });
    await aggregator.start();
    aggregator.upsertExternalSession(externalSession("thread-a"));
    const ids = aggregator.getSnapshot().sessions.map((s) => s.agentSessionId);
    expect(ids).toContain("local-1");
    expect(ids).toContain("thread-a");
    aggregator.stop();
  });

  test("removeExternalSessionsByCli drops only that CLI's external sessions", async () => {
    const bridge: PetStateBridge = {
      hasLiveWorker: () => false,
      requestPetProjectionSnapshot: async () => null,
      subscribePetProjection: () => () => {},
    };
    const aggregator = new PetStateAggregator({
      bridge,
      listDiskSessions: async () => ({ sessions: [], nextCursor: null }),
      catalogRefreshIntervalMs: 0,
    });
    await aggregator.start();
    aggregator.upsertExternalSession({ ...externalSession("codex-1"), external: { cli: "codex" } });
    aggregator.upsertExternalSession({
      ...externalSession("claude-1"),
      external: { cli: "claude" },
    });
    aggregator.removeExternalSessionsByCli("codex");
    const ids = aggregator.getSnapshot().sessions.map((s) => s.agentSessionId);
    expect(ids).not.toContain("codex-1");
    expect(ids).toContain("claude-1");
    aggregator.stop();
  });
});
