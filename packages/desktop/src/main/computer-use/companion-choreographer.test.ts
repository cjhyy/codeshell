import { describe, expect, test } from "bun:test";
import {
  COMPLETE_DWELL_MS,
  CompanionChoreographer,
  ERROR_DWELL_MS,
  GESTURE_DWELL_MS,
  REFUSAL_SHOW_MS,
} from "./companion-choreographer.js";
import type { CompanionOperation } from "./cua-activity-server.js";

function fixture() {
  let clock = 1_000;
  let suppressed = false;
  const timers = new Map<number, { at: number; run: () => void }>();
  let nextTimer = 0;
  const placed: Array<[{ x: number; y: number } | undefined, unknown]> = [];
  const log: string[] = [];
  let releaseCapture: () => void = () => {};
  const choreographer = new CompanionChoreographer({
    now: () => clock,
    setTimer: (run, ms) => {
      timers.set(++nextTimer, { at: clock + ms, run });
      return nextTimer;
    },
    clearTimer: (handle) => timers.delete(handle as number),
    suppressed: () => suppressed,
    place: (point, reserved) => placed.push([point, reserved]),
    beginGesture: () => log.push("begin"),
    hideForCapture: () =>
      new Promise<void>((resolve) => {
        log.push("hide");
        releaseCapture = resolve;
      }),
    publish: () => log.push("publish"),
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > clock) continue;
      timers.delete(id);
      timer.run();
    }
  };
  return {
    choreographer,
    placed,
    log,
    advance,
    timers,
    suppress: (value: boolean) => (suppressed = value),
    releaseCapture: () => releaseCapture(),
  };
}

const op = (patch: Partial<CompanionOperation> & Pick<CompanionOperation, "id">) =>
  ({ action: "click", phase: "start", capture: false, ...patch }) as CompanionOperation;

describe("CompanionChoreographer", () => {
  test("a pointer gesture is placed at its trusted target and dwells before idle", async () => {
    const f = fixture();
    await f.choreographer.receive(
      op({ id: "c1", target: { x: 10, y: 20 }, targetSource: "native-cursor" }),
    );
    expect(f.log).toEqual(["begin", "publish"]);
    expect(f.placed).toEqual([[{ x: 10, y: 20 }, undefined]]);
    expect(f.choreographer.activity).toMatchObject({ id: "c1", action: "click", phase: "start" });
    await f.choreographer.receive(op({ id: "c1", phase: "end" }));
    expect(f.choreographer.activity).toMatchObject({ id: "c1", phase: "end" });
    f.advance(GESTURE_DWELL_MS - 1);
    expect(f.choreographer.activity.id).toBe("c1");
    f.advance(1);
    expect(f.choreographer.activity).toMatchObject({ id: "idle", action: "idle" });
  });

  test("untrusted coordinates are never a placement; keys wait for the cursor", async () => {
    const f = fixture();
    await f.choreographer.receive(op({ id: "c1", target: { x: 1, y: 2 } }));
    expect(f.placed).toEqual([[undefined, undefined]]);
    await f.choreographer.receive(op({ id: "k1", action: "key", target: { x: 1, y: 2 } }));
    expect(f.placed).toHaveLength(1);
    expect(f.choreographer.activity.action).toBe("key");
  });

  test("a value write keeps its element frame clear", async () => {
    const f = fixture();
    const avoidRect = { x: 0, y: 0, width: 50, height: 20 };
    await f.choreographer.receive(
      op({ id: "v1", action: "type", target: { x: 5, y: 5 }, targetSource: "element", avoidRect }),
    );
    expect(f.placed).toEqual([[{ x: 5, y: 5 }, avoidRect]]);
  });

  test("observation never interrupts the gesture in progress", async () => {
    const f = fixture();
    await f.choreographer.receive(op({ id: "c1" }));
    await f.choreographer.receive(op({ id: "o1", action: "observe" }));
    expect(f.choreographer.activity.id).toBe("c1");
    expect(f.log.filter((entry) => entry === "begin")).toHaveLength(1);
  });

  test("a capture hides the character until the host confirms", async () => {
    const f = fixture();
    let settled = false;
    const pending = f.choreographer
      .receive(op({ id: "s1", action: "observe", capture: true }))
      .then(() => (settled = true));
    expect(f.choreographer.capturing).toBe(true);
    expect(f.log).toEqual(["hide"]);
    await Promise.resolve();
    expect(settled).toBe(false);
    f.releaseCapture();
    await pending;
    await f.choreographer.receive(op({ id: "s1", phase: "end" }));
    expect(f.choreographer.capturing).toBe(false);
  });

  test("updates refine only the current gesture and keep a key's input frame", async () => {
    const f = fixture();
    const avoidRect = { x: 0, y: 0, width: 50, height: 20 };
    await f.choreographer.receive(
      op({ id: "v1", action: "type", target: { x: 5, y: 5 }, targetSource: "element", avoidRect }),
    );
    await f.choreographer.receive(op({ id: "k1", action: "key" }));
    await f.choreographer.receive(
      op({ id: "k1", action: "key", phase: "update", target: { x: 5, y: 5 } }),
    );
    expect(f.placed.at(-1)).toEqual([{ x: 5, y: 5 }, avoidRect]);
    await f.choreographer.receive(
      op({ id: "v1", action: "type", phase: "update", target: { x: 9, y: 9 } }),
    );
    expect(f.placed.at(-1)).toEqual([{ x: 5, y: 5 }, avoidRect]);
  });

  test("after a dwell the newest unfinished gesture resumes", async () => {
    const f = fixture();
    await f.choreographer.receive(
      op({ id: "a", target: { x: 1, y: 1 }, targetSource: "native-cursor" }),
    );
    await f.choreographer.receive(
      op({ id: "b", action: "scroll", target: { x: 2, y: 2 }, targetSource: "native-cursor" }),
    );
    await f.choreographer.receive(op({ id: "b", phase: "end" }));
    f.advance(GESTURE_DWELL_MS);
    expect(f.choreographer.activity).toMatchObject({ id: "a", action: "click", phase: "start" });
    expect(f.placed.at(-1)).toEqual([{ x: 1, y: 1 }, undefined]);
  });

  test("run outcomes show only when nothing is in flight; cancel shows nothing", async () => {
    const f = fixture();
    f.choreographer.run({ sessionId: "s", outcome: "cancelled" });
    expect(f.choreographer.activity.action).toBe("idle");
    await f.choreographer.receive(op({ id: "c1" }));
    f.choreographer.run({ sessionId: "s", outcome: "completed" });
    expect(f.choreographer.activity.action).toBe("click");
    await f.choreographer.receive(op({ id: "c1", phase: "end" }));
    f.choreographer.run({ sessionId: "s", outcome: "completed" });
    expect(f.choreographer.activity.action).toBe("complete");
    f.advance(COMPLETE_DWELL_MS);
    expect(f.choreographer.activity.action).toBe("idle");
    f.choreographer.run({ sessionId: "s", outcome: "failed" });
    expect(f.choreographer.activity.action).toBe("error");
    f.advance(ERROR_DWELL_MS);
    expect(f.choreographer.activity.action).toBe("idle");
  });

  test("while the human is present nothing new is shown, and interrupt clears all", async () => {
    const f = fixture();
    f.suppress(true);
    await f.choreographer.receive(op({ id: "c1" }));
    expect(f.choreographer.activity.action).toBe("idle");
    f.choreographer.run({ sessionId: "s", outcome: "completed" });
    expect(f.choreographer.activity.action).toBe("idle");
    f.suppress(false);
    await f.choreographer.receive(op({ id: "c2" }));
    await f.choreographer.receive(op({ id: "c2", phase: "end" }));
    f.choreographer.interrupt();
    expect(f.choreographer.activity).toMatchObject({ id: "human", action: "idle" });
    expect(f.timers.size).toBe(0);
  });

  test("dispose stops every pending presentation", async () => {
    const f = fixture();
    await f.choreographer.receive(op({ id: "c1" }));
    await f.choreographer.receive(op({ id: "c1", phase: "end" }));
    f.choreographer.dispose();
    expect(f.timers.size).toBe(0);
    await f.choreographer.receive(op({ id: "c2" }));
    expect(f.choreographer.activity.id).toBe("c1");
  });

  test("the action's window and control category reach placement", async () => {
    const scenes: unknown[] = [];
    const choreographer = new CompanionChoreographer({
      now: () => 0,
      setTimer: () => 0,
      clearTimer: () => {},
      suppressed: () => false,
      place: (_point, _reserved, scene) => scenes.push(scene),
      beginGesture: () => {},
      hideForCapture: async () => {},
      publish: () => {},
    });
    const window = { x: 0, y: 25, width: 800, height: 600 };
    await choreographer.receive(
      op({
        id: "c1",
        target: { x: 10, y: 60 },
        targetSource: "native-cursor",
        window,
        element: "button",
      }),
    );
    await choreographer.receive(
      op({ id: "c1", phase: "update", target: { x: 12, y: 62 }, targetSource: "native-cursor" }),
    );
    expect(scenes).toEqual([
      { window, element: "button" },
      { window, element: "button" },
    ]);
  });

  test("a pixel target is trusted at once, unless its window is out of sight", async () => {
    const f = fixture();
    await f.choreographer.receive(
      op({ id: "p1", target: { x: 5, y: 6 }, targetSource: "pixel", pid: 3, windowId: 4 }),
    );
    expect(f.placed.at(-1)?.[0]).toEqual({ x: 5, y: 6 });
    expect(f.choreographer.work).toEqual({ steps: 1 });
    // The tracker says the window is covered: she stays where she is.
    f.choreographer.notice({ kind: "window", pid: 3, windowId: 4, visibility: "hidden" });
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
    expect(f.choreographer.work).toMatchObject({ visibility: "hidden" });
    // Later actions in that window are not drawn on whatever is in front.
    await f.choreographer.receive(
      op({ id: "p2", target: { x: 7, y: 8 }, targetSource: "pixel", pid: 3, windowId: 4 }),
    );
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
    await f.choreographer.receive(
      op({ id: "p2", phase: "update", target: { x: 9, y: 9 }, targetSource: "native-cursor" }),
    );
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
    f.choreographer.notice({ kind: "window", pid: 3, windowId: 4, visibility: "visible" });
    expect(f.choreographer.work?.visibility).toBeUndefined();
  });

  test("held, released and refused notices reach the work state", () => {
    const f = fixture();
    f.choreographer.notice({ kind: "held", pid: 3, windowId: 4 });
    expect(f.choreographer.work).toEqual({ held: true });
    f.choreographer.notice({ kind: "released", pid: 3, windowId: 4 });
    expect(f.choreographer.work).toBeUndefined();
    f.choreographer.notice({ kind: "refused", reason: "user-active" });
    expect(f.choreographer.work).toEqual({ refused: "user-active" });
    f.advance(REFUSAL_SHOW_MS);
    expect(f.choreographer.work).toBeUndefined();
    expect(f.log.filter((entry) => entry === "publish")).toHaveLength(4);
  });

  test("a moved window carries the character and the control with it", async () => {
    const f = fixture();
    await f.choreographer.receive(
      op({
        id: "m1",
        target: { x: 110, y: 220 },
        targetSource: "element",
        avoidRect: { x: 100, y: 210, width: 40, height: 20 },
        pid: 3,
        windowId: 4,
        window: { x: 0, y: 0, width: 500, height: 400 },
      }),
    );
    f.choreographer.notice({
      kind: "window",
      pid: 3,
      windowId: 4,
      visibility: "moved",
      frame: { x: 30, y: -10, width: 500, height: 400 },
    });
    expect(f.placed.at(-1)).toEqual([
      { x: 140, y: 210 },
      { x: 130, y: 200, width: 40, height: 20 },
    ]);
    // Another window moving changes nothing.
    const count = f.placed.length;
    f.choreographer.notice({
      kind: "window",
      pid: 9,
      windowId: 9,
      visibility: "moved",
      frame: { x: 0, y: 0, width: 10, height: 10 },
    });
    expect(f.placed).toHaveLength(count);
  });
});
