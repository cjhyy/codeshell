import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { SessionManager } from "./session-manager.js";

test("a wait held by a real process stops its clock when that process exits", () => {
  const root = mkdtempSync(join(tmpdir(), "goal-driver-"));
  try {
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        `const { SessionManager } = await import(${JSON.stringify(join(import.meta.dir, "session-manager.ts"))});
         const sessions = new SessionManager(${JSON.stringify(root)});
         const { state } = sessions.create("/repo", "model", "provider", "parked");
         const goal = { objective: "render", goalId: "g", revision: 1 };
         sessions.saveActiveGoal(state, goal);
         sessions.recordGoalProgress(state, "g", { rounds: 2, activeMs: 5000 });
         sessions.markGoalWaiting(state, goal, "background");
         console.log(JSON.stringify(sessions.readGoalProgress("parked")));`,
      ],
      { encoding: "utf8" },
    );
    expect(child.stderr).toBe("");
    expect(JSON.parse(child.stdout)).toMatchObject({ runningSinceMs: expect.any(Number) });
    expect(JSON.parse(readFileSync(join(root, "parked", "state.json"), "utf8"))).toMatchObject({
      goalLifecycle: { phase: "waiting", waitKind: "background" },
    });
    expect(new SessionManager(root).readGoalProgress("parked")).toEqual({
      goalId: "g",
      rounds: 2,
      activeMs: 5_000,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
