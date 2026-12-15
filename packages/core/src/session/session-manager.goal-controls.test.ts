import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "./session-manager.js";

describe("SessionManager goal controls", () => {
  let dir: string;
  let manager: SessionManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sm-goal-controls-"));
    manager = new SessionManager(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a competing process can win between the Goal read and the state CAS", () => {
    const id = "writer";
    const { state } = manager.create(dir, "fixture", "fixture", id);
    const base = { goalId: "old", revision: 1 };
    expect(manager.saveActiveGoal(state, { ...base, objective: "old" })).toBe(true);
    const condition = manager.captureGoalWrite(id, base);
    const boundary = manager as any;
    const commit = boundary.saveStateAttempt.bind(manager);
    let writes = 0;
    boundary.saveStateAttempt = (...args: unknown[]) => {
      if (++writes === 1) {
        execFileSync(process.execPath, [
          "-e",
          `
          import { SessionManager } from ${JSON.stringify(new URL("./session-manager.ts", import.meta.url).href)};
          const store = new SessionManager(${JSON.stringify(dir)});
          if (!store.clearActiveGoal("writer", { goalId: "old", revision: 1 })) throw Error("clear failed");
        `,
        ]);
      }
      return commit(...args);
    };
    expect(
      manager.saveActiveGoal(state, { objective: "stale" }, { condition, replaceCurrent: true }),
    ).toBe(false);
    expect(writes).toBe(1);
    expect(new SessionManager(dir).readSessionState(id)?.goalLifecycle).toMatchObject({
      ...base,
      phase: "terminal",
      terminal: { reason: "user_cleared" },
    });
  });

  test("empty consent survives metadata, but not a new tombstone or copied directory", () => {
    const id = "new";
    const { state } = manager.create(dir, "model", "test", id);
    const other = new SessionManager(dir);
    const oldEmpty = manager.captureGoalWrite(id, null);
    const first = { goalId: "first", revision: 1, objective: "first" };
    other.updateSessionState(id, { title: "desktop title" });
    expect(manager.saveActiveGoal(state, first, { condition: oldEmpty })).toBe(true);
    expect(other.readSessionState(id)?.title).toBe("desktop title");
    expect(other.clearActiveGoal(id, first)).toBe(true);
    const next = { ...first, goalId: "next" };
    expect(manager.saveActiveGoal(state, next, { condition: oldEmpty })).toBe(false);
    const condition = manager.captureGoalWrite(id, null);
    const path = join(dir, id);
    renameSync(path, path + "-previous");
    cpSync(path + "-previous", path, { recursive: true });
    const before = readFileSync(join(path, "state.json"));
    expect(manager.saveActiveGoal(state, next, { condition })).toBe(false);
    expect(readFileSync(join(path, "state.json"))).toEqual(before);
    expect(
      manager.saveActiveGoal(state, next, { condition: other.captureGoalWrite(id, null) }),
    ).toBe(true);
    expect(new SessionManager(dir).readActiveGoal(id)?.goalId).toBe("next");
  });

  test("re-registering a session does not transfer an old operation to the new generation", () => {
    const id = "reopened";
    const { state } = manager.create(dir, "model", "test", id);
    const condition = manager.captureGoalWrite(id, null);
    new SessionManager(dir).incrementSessionGeneration(id);
    manager.registerSessionGeneration(id);
    expect(manager.saveActiveGoal(state, { objective: "stale" }, { condition })).toBe(false);
    expect(new SessionManager(dir).readActiveGoal(id)).toBeUndefined();
  });

  test("a concurrent unrelated update is rebased without dropping the expected version", () => {
    const id = "rebase";
    const { state } = manager.create(dir, "model", "test", id);
    const condition = manager.captureGoalWrite(id, null);
    const boundary = manager as any;
    const commit = boundary.saveStateAttempt.bind(manager);
    let writes = 0;
    boundary.saveStateAttempt = (...args: unknown[]) => {
      if (++writes === 1) new SessionManager(dir).updateSessionState(id, { title: "desktop" });
      return commit(...args);
    };
    expect(manager.saveActiveGoal(state, { objective: "phone" }, { condition })).toBe(true);
    expect(writes).toBe(2);
    expect(new SessionManager(dir).readSessionState(id)).toMatchObject({
      title: "desktop",
      goalLifecycle: { config: { objective: "phone" } },
    });
  });

  function seedGoal(sessionId: string) {
    const { state } = manager.create("/Users/me/project", "model", "provider", sessionId);
    state.activeGoal = {
      objective: "original objective",
      goalId: "goal-1",
      revision: 7,
      setAtMs: 1,
    };
    expect(manager.saveState(state)).toBe(true);
  }

  test("edit preserves goalId, advances revision, and rejects a stale revision", () => {
    seedGoal("edit-goal");

    const edited = manager.updateActiveGoal("edit-goal", {
      objective: "  edited objective  ",
      expectedGoalId: "goal-1",
      expectedRevision: 7,
    });

    expect(edited?.goal).toMatchObject({
      objective: "edited objective",
      goalId: "goal-1",
      revision: 8,
    });
    expect(edited?.goal.setAtMs).toBeGreaterThan(1);

    expect(
      manager.updateActiveGoal("edit-goal", {
        objective: "stale overwrite",
        expectedGoalId: "goal-1",
        expectedRevision: 7,
      }),
    ).toBeUndefined();
    expect(manager.readActiveGoal("edit-goal")).toEqual(edited?.goal);
  });

  test("pause and resume are revision-fenced updates of the same goal", () => {
    seedGoal("pause-goal");

    const paused = manager.updateActiveGoal("pause-goal", {
      paused: true,
      expectedGoalId: "goal-1",
      expectedRevision: 7,
    });
    expect(paused?.goal).toMatchObject({
      objective: "original objective",
      goalId: "goal-1",
      revision: 8,
      paused: true,
    });

    expect(
      manager.updateActiveGoal("pause-goal", {
        paused: false,
        expectedGoalId: "goal-1",
        expectedRevision: 7,
      }),
    ).toBeUndefined();
    expect(manager.readActiveGoal("pause-goal")?.paused).toBe(true);

    const resumed = manager.updateActiveGoal("pause-goal", {
      paused: false,
      expectedGoalId: "goal-1",
      expectedRevision: 8,
    });
    expect(resumed?.goal).toMatchObject({
      objective: "original objective",
      goalId: "goal-1",
      revision: 9,
    });
    expect(resumed?.goal.paused).toBeUndefined();
  });

  test("delete requires the current goalId and revision and records that version", () => {
    seedGoal("delete-goal");
    const paused = manager.updateActiveGoal("delete-goal", {
      paused: true,
      expectedGoalId: "goal-1",
      expectedRevision: 7,
    });
    expect(paused?.goal.revision).toBe(8);

    expect(manager.clearActiveGoal("delete-goal", { goalId: "goal-1", revision: 7 })).toBe(false);
    expect(manager.clearActiveGoal("delete-goal", { goalId: "different-goal", revision: 8 })).toBe(
      false,
    );
    expect(manager.readActiveGoal("delete-goal")?.revision).toBe(8);

    expect(manager.clearActiveGoal("delete-goal", { goalId: "goal-1", revision: 8 })).toBe(true);
    expect(manager.readActiveGoal("delete-goal")).toBeUndefined();
    const lifecycle = manager.resume("delete-goal").state.goalLifecycle;
    expect(lifecycle?.phase).toBe("terminal");
    if (lifecycle?.phase !== "terminal") throw new Error("expected terminal Goal lifecycle");
    expect(lifecycle).toMatchObject({ goalId: "goal-1", revision: 8 });
    expect(lifecycle.terminal.reason).toBe("user_cleared");
  });

  test("a pause may name the run it ended; a resume or an edit drops the name", () => {
    seedGoal("pause-run");
    const paused = manager.updateActiveGoal("pause-run", {
      paused: true,
      pauseReason: "no_progress",
      pauseRunId: "run-7",
      expectedGoalId: "goal-1",
      expectedRevision: 7,
    })!;
    expect(manager.readSessionState("pause-run")?.goalLifecycle).toMatchObject({
      phase: "paused",
      pauseReason: "no_progress",
      runId: "run-7",
    });
    manager.updateActiveGoal("pause-run", {
      paused: false,
      pauseRunId: "ignored",
      expectedGoalId: "goal-1",
      expectedRevision: paused.goal.revision!,
    });
    expect(manager.readSessionState("pause-run")?.goalLifecycle).not.toHaveProperty("runId");
  });

  test("a user wait records its question, replaces it on request and keeps it otherwise", () => {
    seedGoal("wait-question");
    const state = manager.readSessionState("wait-question")!;
    const goal = manager.readActiveGoal("wait-question")!;
    const question = { text: "用哪个数据库？", detail: { level: "preference" } };
    expect(manager.markGoalWaiting(state, goal, "user", { runId: "run-1", question })).toBe(true);
    const waiting = manager.readSessionState("wait-question")!.goalLifecycle!;
    expect(waiting).toMatchObject({ phase: "waiting", waitKind: "user", runId: "run-1", question });
    // No detail: the open wait is left exactly as it is.
    expect(manager.markGoalWaiting(state, goal, "user")).toBe(true);
    expect(manager.readSessionState("wait-question")!.goalLifecycle).toEqual(waiting);
    // Detail given: recorded as given, without restarting the wait.
    expect(manager.markGoalWaiting(state, goal, "user", { runId: "run-2", question })).toBe(true);
    expect(manager.readSessionState("wait-question")!.goalLifecycle).toEqual({
      ...waiting,
      runId: "run-2",
    });
    expect(manager.markGoalWaiting(state, goal, "user", {})).toBe(true);
    const cleared = manager.readSessionState("wait-question")!.goalLifecycle;
    expect(cleared).toMatchObject({ phase: "waiting", waitKind: "user" });
    expect(cleared).not.toHaveProperty("question");
    // The goal stays readable and resumable through the compatibility view.
    expect(manager.readActiveGoal("wait-question")).toMatchObject({ goalId: "goal-1" });
  });
});
