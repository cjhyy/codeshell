import { describe, expect, test } from "bun:test";
import { CompanionChoreographer, SHOW_ACT_MS } from "./companion-choreographer.js";
import { parseCompanionNotice, type CompanionOperation } from "./cua-activity-server.js";
import { performAnswer, performTool, requestedActs } from "./perform-tool.js";

function stage() {
  let clock = 1_000;
  let nextTimer = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const roamed: number[] = [];
  const choreographer = new CompanionChoreographer({
    now: () => clock,
    setTimer: (run, ms) => {
      timers.set(++nextTimer, { at: clock + ms, run });
      return nextTimer;
    },
    clearTimer: (handle) => timers.delete(handle as number),
    suppressed: () => false,
    place: () => {},
    stand: () => {},
    roam: (distance) => roamed.push(distance),
    beginGesture: () => {},
    hideForCapture: async () => {},
    publish: () => {},
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const [id, timer] of [...timers]) {
      if (timer.at > clock || !timers.delete(id)) continue;
      timer.run();
    }
  };
  return { choreographer, roamed, advance };
}
const op = (patch: Partial<CompanionOperation>) =>
  ({ id: "o", action: "click", phase: "start", capture: false, ...patch }) as CompanionOperation;

describe("a show the user asked for", () => {
  test("plays one act after another and then she is at rest", () => {
    const { choreographer, advance, roamed } = stage();
    choreographer.notice({ kind: "show", acts: ["dribble", "run", "shoot"] });
    const seen = [choreographer.activity];
    for (let i = 0; i < 3; i++) {
      advance(SHOW_ACT_MS);
      seen.push(choreographer.activity);
    }
    expect(seen.map(({ act }) => act)).toEqual(["dribble", "run", "shoot", undefined]);
    expect(new Set(seen.map(({ id }) => id)).size).toBe(4);
    expect(seen.at(-1)!.action).toBe("idle");
    expect(roamed).toHaveLength(1);
  });

  test("the end of the run does not cut it short; work and a stop do", async () => {
    const { choreographer, advance } = stage();
    choreographer.notice({ kind: "show", acts: ["dance", "wave"] });
    choreographer.run({ sessionId: "s", outcome: "completed" });
    expect(choreographer.activity.act).toBe("dance");
    await choreographer.receive(op({}));
    advance(SHOW_ACT_MS);
    expect(choreographer.activity).toMatchObject({ id: "o", action: "click" });
    await choreographer.receive(op({ phase: "end" }));
    choreographer.notice({ kind: "show", acts: ["dance"] });
    choreographer.run({ sessionId: "s", outcome: "cancelled" });
    expect(choreographer.activity.action).toBe("idle");
  });

  test("work out of sight has her run about, not at every step", async () => {
    const { choreographer, advance, roamed } = stage();
    const covered = { pid: 1, windowId: 2, visibility: "hidden" } as const;
    for (let i = 0; i < 10; i++) {
      await choreographer.receive(op({ id: `o${i}`, ...covered }));
      await choreographer.receive(op({ id: `o${i}`, phase: "end" }));
      advance(700);
    }
    expect(roamed.length).toBeGreaterThanOrEqual(2);
    expect(roamed.length).toBeLessThanOrEqual(4);
    expect(new Set(roamed.map(Math.sign)).size).toBe(2);
  });
});

describe("the perform tool", () => {
  test("takes known acts only, in a program of bounded length", () => {
    expect(requestedActs({ acts: ["dribble", "shoot"] })).toEqual(["dribble", "shoot"]);
    for (const acts of [undefined, [], ["fly"], "dance", Array(9).fill("dance")])
      expect(requestedActs({ acts })).toBeUndefined();
    expect(performTool.annotations.readOnlyHint).toBe(true);
  });

  test("the answer never claims a show nobody could see", () => {
    const text = (onStage: boolean) =>
      (performAnswer(1, ["dance"], onStage) as any).result.content[0].text as string;
    expect(text(true)).toContain("dance");
    expect(text(false)).toContain("not on screen");
  });

  test("the notice carries the program and nothing else gets through", () => {
    expect(parseCompanionNotice({ kind: "show", acts: ["dance"], text: "x" })).toEqual({
      kind: "show",
      acts: ["dance"],
    });
    expect(parseCompanionNotice({ kind: "show", acts: ["fly"] })).toBeNull();
    expect(parseCompanionNotice({ kind: "show" })).toBeNull();
  });
});
