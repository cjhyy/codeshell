// packages/desktop/src/main/agent-bridge.nochild.test.ts
//
// When the worker subprocess is not live (aborted / recycled between sessions),
// the bridge must still ANSWER read-only / disk-backed JSON-RPC requests, or
// the renderer's rpc() promise hangs (30s timeout) and the UI never updates.
//
// The regression this guards: agent/goalClear and agent/goalGet were dropped
// silently with no reply, so the "Clear goal" button did nothing for an
// aborted goal session (worker already exited) — the persistent goal lives
// only in state.json and could never be cleared from the UI.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { createBunTestEnvironment } from "../../../../scripts/bun-test-completion.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  buildNoChildFallbackReply,
  compactQuerySessionId,
  forkSourceSessionId,
  goalResumeSessionId,
  quickChatForkRequest,
  quickChatRunRequest,
  quickChatRunSessionId,
} from "./agent-bridge-fallback.js";
import {
  forgetHostSessionMaps,
  reserveHostSessionMaps,
  type HostReservation,
} from "./agent-run-metadata.js";

describe("buildNoChildFallbackReply — no live worker", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bridge-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function sm(): SessionManager {
    return new SessionManager(dir);
  }

  test("agent/goalClear on a session WITH a goal clears it and replies cleared:true", () => {
    const m = sm();
    const { state } = m.create("/p", "gpt-5.5", "openai", "s-1");
    state.activeGoal = { objective: "干到4点" };
    m.saveState(state);

    const reply = buildNoChildFallbackReply(
      { id: 9, method: "agent/goalClear", params: { sessionId: "s-1" } },
      m,
    );
    expect(reply).not.toBeNull();
    const parsed = JSON.parse(reply!);
    expect(parsed.id).toBe(9);
    expect(parsed.result).toEqual({ ok: true, cleared: true });
    // And the goal is actually gone from disk.
    expect(m.readActiveGoal("s-1")).toBeUndefined();
  });

  test("agent/goalClear on a session with NO goal replies cleared:false", () => {
    const m = sm();
    m.create("/p", "gpt-5.5", "openai", "s-2");
    const reply = buildNoChildFallbackReply(
      { id: 10, method: "agent/goalClear", params: { sessionId: "s-2" } },
      m,
    );
    expect(JSON.parse(reply!).result).toEqual({ ok: true, cleared: false });
  });

  test("agent/goalGet returns the goal identity and control revision off disk", () => {
    const m = sm();
    const { state } = m.create("/p", "gpt-5.5", "openai", "s-3");
    state.activeGoal = { objective: "找问题挖细节" };
    m.saveState(state);
    const reply = buildNoChildFallbackReply(
      { id: 11, method: "agent/goalGet", params: { sessionId: "s-3" } },
      m,
    );
    const result = JSON.parse(reply!).result;
    expect(result).toMatchObject({
      ok: true,
      goal: "找问题挖细节",
      paused: false,
      revision: 1,
    });
    expect(result.goalId).toMatch(/^legacy-[a-f0-9]{64}$/);
  });

  test("agent/goalGet with no goal replies goal:null", () => {
    const m = sm();
    m.create("/p", "gpt-5.5", "openai", "s-4");
    const reply = buildNoChildFallbackReply(
      { id: 12, method: "agent/goalGet", params: { sessionId: "s-4" } },
      m,
    );
    expect(JSON.parse(reply!).result).toEqual({ ok: true, goal: null, paused: false });
  });

  test("existing background-work fallback still answers empty", () => {
    const reply = buildNoChildFallbackReply(
      { id: 13, method: "agent/backgroundWork", params: {} },
      sm(),
    );
    expect(JSON.parse(reply!).result).toEqual({ items: [] });
  });

  test("a request with no id is not answered (notification-style)", () => {
    const reply = buildNoChildFallbackReply(
      { method: "agent/goalClear", params: { sessionId: "s-1" } },
      sm(),
    );
    expect(reply).toBeNull();
  });

  test("methods that legitimately drop (cancel/approve) return null", () => {
    expect(
      buildNoChildFallbackReply({ id: 1, method: "agent/cancel", params: {} }, sm()),
    ).toBeNull();
    expect(
      buildNoChildFallbackReply({ id: 2, method: "agent/approve", params: {} }, sm()),
    ).toBeNull();
  });

  test("goalClear without a sessionId returns null (nothing to clear)", () => {
    expect(
      buildNoChildFallbackReply({ id: 3, method: "agent/goalClear", params: {} }, sm()),
    ).toBeNull();
  });

  test("resuming a paused goal needs a worker; the disk fallback refuses and keeps it paused", () => {
    const m = sm();
    const { state } = m.create("/p", "gpt-5.5", "openai", "s-goal");
    state.activeGoal = { objective: "finish the migration", paused: true };
    m.saveState(state);
    const goal = m.readActiveGoal("s-goal")!;
    const resume = {
      id: 5,
      method: "agent/goalUpdate",
      params: {
        sessionId: "s-goal",
        paused: false,
        expectedGoalId: goal.goalId,
        expectedRevision: goal.revision,
      },
    };

    expect(goalResumeSessionId(resume)).toBe("s-goal");
    const reply = JSON.parse(buildNoChildFallbackReply(resume, m)!);
    expect(reply.result).toBeUndefined();
    expect(reply.error.message).toBeTruthy();
    expect(m.readActiveGoal("s-goal")?.paused).toBe(true);

    const pause = { ...resume, id: 6, params: { ...resume.params, paused: true } };
    expect(goalResumeSessionId(pause)).toBeNull();
    const edit = {
      ...resume,
      id: 7,
      params: { ...resume.params, paused: undefined, objective: "finish it" },
    };
    expect(goalResumeSessionId(edit)).toBeNull();
    expect(JSON.parse(buildNoChildFallbackReply(edit, m)!).result.updated).toBe(true);
  });

  test("compact query is recognized as worker-spawning, not no-child fallback", () => {
    const parsed = {
      id: 4,
      method: "agent/query",
      params: { type: "compact", sessionId: "s-compact" },
    };

    expect(compactQuerySessionId(parsed)).toBe("s-compact");
    expect(buildNoChildFallbackReply(parsed, sm())).toBeNull();
  });
});

describe("forkSourceSessionId", () => {
  test("extracts only agent/forkSession source ids for cold-start routing", () => {
    expect(
      forkSourceSessionId({
        method: "agent/forkSession",
        params: { sourceSessionId: "source-session" },
      }),
    ).toBe("source-session");
    expect(
      forkSourceSessionId({ method: "agent/run", params: { sourceSessionId: "source-session" } }),
    ).toBeNull();
    expect(forkSourceSessionId({ method: "agent/forkSession", params: {} })).toBeNull();
  });

  test("extracts a quick-chat claim generation only from a tracked fork request", () => {
    expect(
      quickChatForkRequest(
        {
          id: 42,
          method: "agent/forkSession",
          params: {
            sourceSessionId: "source-session",
            targetSessionId: "qchat-target-1",
            quickChatClaimId: "generation-1",
          },
        },
        101,
      ),
    ).toEqual({
      requestId: 42,
      sessionId: "qchat-target-1",
      sourceSessionId: "source-session",
      ownerId: 101,
      claimId: "generation-1",
    });
    expect(
      quickChatForkRequest(
        {
          id: 43,
          method: "agent/forkSession",
          params: { targetSessionId: "normal-session", quickChatClaimId: "generation-1" },
        },
        101,
      ),
    ).toBeNull();
    expect(
      quickChatForkRequest(
        { id: 44, method: "agent/forkSession", params: { targetSessionId: "qchat-target-2" } },
        101,
      ),
    ).toBeNull();
  });
});

describe("quick-chat run ownership parsing", () => {
  test("requires a claim on process-local runs and ignores ordinary runs", () => {
    const parsed = {
      id: 45,
      method: "agent/run",
      params: { sessionId: "qchat-run-1", quickChatClaimId: "generation-1" },
    };
    expect(quickChatRunSessionId(parsed)).toBe("qchat-run-1");
    expect(quickChatRunRequest(parsed, 101)).toEqual({
      requestId: 45,
      sessionId: "qchat-run-1",
      ownerId: 101,
      claimId: "generation-1",
    });
    expect(
      quickChatRunRequest(
        { id: 46, method: "agent/run", params: { sessionId: "qchat-run-2" } },
        101,
      ),
    ).toBeNull();
    expect(
      quickChatRunSessionId({ id: 47, method: "agent/run", params: { sessionId: "regular" } }),
    ).toBeNull();
  });
});

describe("AgentBridge host reservation maps", () => {
  test("host reserve writes both maps while ordinary runs write only session cwd", () => {
    const sessionCwd = new Map<string, string>();
    const reservations = new Map<string, HostReservation>();

    sessionCwd.set("renderer", "/renderer");
    expect(reservations.has("renderer")).toBe(false);
    reserveHostSessionMaps(sessionCwd, reservations, "host", "/host", "panel", 123);
    expect(sessionCwd.get("host")).toBe("/host");
    expect(reservations.get("host")).toEqual({
      cwd: "/host",
      producer: "panel",
      reservedAt: 123,
    });

    forgetHostSessionMaps(sessionCwd, reservations, "host");
    expect(sessionCwd.has("host")).toBe(false);
    expect(reservations.has("host")).toBe(false);
    expect(sessionCwd.get("renderer")).toBe("/renderer");
  });

  test("host reserve retains the authorized main root separately from the execution cwd", () => {
    const sessionCwd = new Map<string, string>();
    const reservations = new Map<string, HostReservation>();
    reserveHostSessionMaps(
      sessionCwd,
      reservations,
      "isolated-task",
      "/worktree",
      "panel-agent-task",
      123,
      "/project",
    );

    expect(sessionCwd.get("isolated-task")).toBe("/worktree");
    expect(reservations.get("isolated-task")).toEqual({
      cwd: "/worktree",
      mainRoot: "/project",
      producer: "panel-agent-task",
      reservedAt: 123,
    });
    forgetHostSessionMaps(sessionCwd, reservations, "isolated-task");
    expect(reservations.has("isolated-task")).toBe(false);
  });
});

test("native ingress fences offline and buffered Goal controls with the current authority", () => {
  const directory = mkdtempSync(join(tmpdir(), "offline-goal-child-"));
  try {
    const child = spawnSync(
      process.execPath,
      [join(import.meta.dir, "__fixtures__/agent-bridge-offline-goal.mjs")],
      {
        env: createBunTestEnvironment(process.env, directory),
        encoding: "utf8",
        timeout: 20000,
      },
    );
    if (child.status !== 0) throw new Error(`Offline ingress fixture failed: ${child.stderr}`);
    expect(JSON.parse(child.stdout)).toEqual({
      cleared: true,
      workerSpawned: false,
      coldResume: true,
      staleRejected: true,
      delayedCommandRejected: true,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20000);

test("Goal acceptance rechecks authority, deadline and frame identity at consumption", async () => {
  const {
    openGoalControlAdmission,
    bindGoalControlWorker,
    handleGoalControlClaim,
    claimColdGoalControl,
  } = await import("./goal-control-admission.js");
  const owner = {};
  const results: boolean[] = [];
  for (const mode of ["close", "expire", "legacy", "body", "restart", "cold", "once"]) {
    let revoke: () => unknown = () => {};
    const realNow = Date.now;
    const request = { requestId: mode, method: "agent/goalUpdate", sessionId: "current" };
    const admission = openGoalControlAdmission(
      owner,
      {
        ...request,
        assertCurrent: () => {
          if (mode === "close") revoke();
          if (mode === "expire") Date.now = () => realNow() + 11_000;
        },
      },
      10_000,
    );
    revoke = admission.close;
    const frame = {
      id: mode,
      method: "agent/admittedGoalControl",
      params: {
        goalControlMethod: request.method,
        sessionId: request.sessionId,
        goalControlAdmission: admission.ticket,
        paused: true,
        expectedGoalId: "a",
        expectedRevision: 1,
      },
    };
    bindGoalControlWorker(owner, frame, 1);
    const params: Record<string, unknown> = { ...request, ...admission.ticket };
    if (mode === "legacy") delete params.intent;
    if (mode === "body") params.intent = "another revision";
    const claim = () =>
      handleGoalControlClaim(
        mode === "restart" ? {} : owner,
        { id: "goal-control-claim-test", method: "desktop/goalControlClaim", params },
        1,
        (line) => results.push(JSON.parse(line).result),
      );
    try {
      if (mode === "cold") {
        frame.params.expectedRevision++;
        results.push(claimColdGoalControl(owner, frame, 1));
      } else claim();
      if (mode === "once") claim();
    } finally {
      Date.now = realNow;
      admission.close();
    }
  }
  expect(results).toEqual([false, false, false, false, false, false, true, false]);
});

test("Goal admission races at stdin, Stop, CAS and lost replies use the real native ingress", () => {
  const directory = mkdtempSync(join(tmpdir(), "offline-goal-races-"));
  try {
    const child = spawnSync(
      process.execPath,
      [join(import.meta.dir, "__fixtures__/agent-bridge-offline-goal.mjs"), "races"],
      { env: createBunTestEnvironment(process.env, directory), encoding: "utf8", timeout: 20000 },
    );
    if (child.status !== 0) throw new Error(`Goal races fixture failed: ${child.stderr}`);
    expect(JSON.parse(child.stdout)).toEqual({ fenced: true, calls: 1, reads: 1 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20000);

test("Goal claims and plugin withdrawals stay independent for the lifetime of their worker", () => {
  const directory = mkdtempSync(join(tmpdir(), "goal-plugin-"));
  try {
    const child = spawnSync(
      process.execPath,
      [join(import.meta.dir, "__fixtures__/agent-bridge-goal-lifetime.mjs")],
      { env: createBunTestEnvironment(process.env, directory), encoding: "utf8", timeout: 15000 },
    );
    if (child.status !== 0) throw new Error(child.stderr);
    expect(JSON.parse(child.stdout)).toEqual({
      calls: 9,
      outcomes: {
        exit: false,
        failed: false,
        error: false,
        disconnect: false,
        replace: false,
        kill: false,
        plugin: true,
        stop: false,
        accepted: true,
      },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 20000);
