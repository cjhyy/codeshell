import { spawnSync } from "node:child_process";
import { describe, expect, spyOn, test } from "bun:test";
import { currentGoalDriver, decodeGoalDriver, goalDriverAlive } from "./driver.js";
import {
  armGoalLifecycle,
  createGoalLifecycle,
  decodeGoalLifecycle,
  driveGoalLifecycle,
  goalProgressSnapshot,
  isGoalCutOff,
  isGoalWaitAbandoned,
  releaseGoalDriver,
  settleGoalWait,
  waitGoalLifecycle,
  type GoalLifecycleV1,
} from "./lifecycle.js";

const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const DAY_MS = 86_400_000;

/** The same record as a process that has exited left it. */
function left(lifecycle: GoalLifecycleV1): GoalLifecycleV1 {
  return decodeGoalLifecycle({
    ...lifecycle,
    driver: { ...lifecycle.driver!, pid: deadPid() },
  })!;
}

describe("Goal driver", () => {
  test("only a missing record, a dead pid or an earlier boot proves the process gone", () => {
    expect(goalDriverAlive(currentGoalDriver())).toBe(true);
    expect(goalDriverAlive(undefined)).toBe(false);
    expect(goalDriverAlive({ pid: deadPid(), atMs: Date.now() })).toBe(false);
    expect(goalDriverAlive({ pid: process.pid, atMs: 1 })).toBe(false);
    const kill = spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("fixture"), { code: "EPERM" });
    });
    try {
      expect(goalDriverAlive({ pid: 1, atMs: Date.now() })).toBe(true);
    } finally {
      kill.mockRestore();
    }
    for (const bad of [null, 1, {}, { pid: 0, atMs: 1 }, { pid: 2, atMs: "1" }])
      expect(decodeGoalDriver(bad)).toBeUndefined();
  });

  test("a later process with the same pid does not keep a Goal going", () => {
    const { start, ...driver } = currentGoalDriver(true);
    const left = (change: object) =>
      decodeGoalDriver({ ...driver, start, atMs: driver.atMs + 0.5, ...change });
    expect(goalDriverAlive(left({}))).toBe(true);
    if (start) expect(goalDriverAlive(left({ start: `${start}0` }))).toBe(false);
    // An older record has no start value: this process started after it was written.
    expect(goalDriverAlive(left({ start: undefined, atMs: driver.atMs - DAY_MS }))).toBe(false);
  });

  test("a wait left by an exited process counts only to its last record and never runs again", () => {
    const active = { ...createGoalLifecycle({ objective: "render", goalId: "g" }) };
    const parkedAt = Date.now() - 46 * 3_600_000;
    const waiting = waitGoalLifecycle(
      { ...active, progress: { rounds: 129, activeMs: 60_000 } },
      parkedAt,
    )!;
    expect(goalProgressSnapshot(waiting)).toEqual({
      rounds: 129,
      activeMs: 60_000,
      runningSinceMs: parkedAt,
    });
    expect(isGoalWaitAbandoned(waiting)).toBe(false);

    // The process settled 30 s of waiting when it quit.
    const quit = left(settleGoalWait(waiting, parkedAt + 30_000));
    expect(goalProgressSnapshot(quit)).toEqual({ rounds: 129, activeMs: 90_000 });
    expect(isGoalWaitAbandoned(quit)).toBe(true);
    expect(armGoalLifecycle(quit)?.progress).toEqual({ rounds: 129, activeMs: 90_000 });
    // A crash settled nothing: the wait it never recorded is not invented.
    expect(goalProgressSnapshot(left(waiting))?.activeMs).toBe(60_000);
    // A record of an older version names no process.
    const { driver: _driver, ...older } = waiting;
    expect(goalProgressSnapshot(older as GoalLifecycleV1)).toEqual({
      rounds: 129,
      activeMs: 60_000,
    });
  });

  test("only a goal its interactive process died under is cut off; a stop leaves nothing", () => {
    const active = createGoalLifecycle({ objective: "render", goalId: "g" });
    const driven = driveGoalLifecycle(active);
    expect(isGoalCutOff(driven)).toBe(false);
    expect(isGoalCutOff(left(driven))).toBe(true);
    const parked = waitGoalLifecycle(driven)!;
    expect(isGoalCutOff(left(parked))).toBe(true);
    // Stopped by the user, ended, never driven, or driven by a one-shot run.
    expect(isGoalCutOff(releaseGoalDriver(left(driven)))).toBe(false);
    expect(isGoalCutOff(releaseGoalDriver(left(parked)))).toBe(false);
    expect(isGoalCutOff(active)).toBe(false);
    expect(isGoalCutOff(left(waitGoalLifecycle(active)!))).toBe(false);
    const asking = waitGoalLifecycle(driven, Date.now(), "user")!;
    expect(asking.driver).toBeUndefined();
    expect(isGoalCutOff(asking)).toBe(false);
  });
});

test("a clock set forward does not make this process look like one from before a reboot", () => {
  const written = currentGoalDriver(true);
  const later = written.atMs + 100 * 365 * 24 * 60 * 60_000;
  const clock = spyOn(Date, "now").mockImplementation(() => later);
  try {
    expect(goalDriverAlive(decodeGoalDriver(JSON.parse(JSON.stringify(written))))).toBe(true);
    // The same pid in a record from before this process is still another one's.
    expect(goalDriverAlive({ pid: written.pid, atMs: written.atMs - DAY_MS })).toBe(false);
  } finally {
    clock.mockRestore();
  }
});
