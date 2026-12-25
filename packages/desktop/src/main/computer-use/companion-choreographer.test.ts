import { describe, expect, test } from "bun:test";
import {
  CompanionChoreographer,
  REFUSAL_SHOW_MS,
  RUN_END_RESET_MS,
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
    // She goes there, but nothing is marked as the target.
    stand: () => placed.push([undefined, undefined]),
    roam: () => {},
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
  test("a pointer gesture is placed at its trusted target and stays current after it ends", async () => {
    const f = fixture();
    await f.choreographer.receive(
      op({ id: "c1", target: { x: 10, y: 20 }, targetSource: "native-cursor" }),
    );
    expect(f.log).toEqual(["begin", "publish"]);
    expect(f.placed).toEqual([[{ x: 10, y: 20 }, undefined]]);
    expect(f.choreographer.activity).toMatchObject({ id: "c1", action: "click", phase: "start" });
    await f.choreographer.receive(op({ id: "c1", phase: "end" }));
    expect(f.choreographer.activity).toMatchObject({ id: "c1", phase: "end" });
    // No presentation timer in main: the renderer decides when she rests.
    expect(f.timers.size).toBe(0);
    f.advance(60_000);
    expect(f.choreographer.activity).toMatchObject({ id: "c1", phase: "end" });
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

  test.each([
    ["type", false],
    ["type", true],
    ["key", false],
    ["key", true],
    ["click", false],
    ["click", true],
    ["drag", false],
    ["drag", true],
    ["scroll", false],
    ["scroll", true],
    ["working", false],
    ["working", true],
  ] as const)("a %s cue clears its own target on failure (failed: %s)", async (action, failed) => {
    const f = fixture();
    const target = { x: 50, y: 60 };
    await f.choreographer.receive(op({ id: "input", action, target, targetSource: "element" }));
    await f.choreographer.receive(op({ id: "input", action, phase: "end", failed }));
    expect(f.choreographer.activity).toMatchObject({ id: "input", action, phase: "end" });
    expect(f.choreographer.activity.failed).toBe(failed ? true : undefined);
    expect(f.placed.at(-1)?.[0]).toEqual(failed ? undefined : target);
  });

  test("an untargeted shortcut drops the old field while it waits for the cursor", async () => {
    const f = fixture();
    const target = { x: 50, y: 60 };
    await f.choreographer.receive(
      op({
        id: "edit",
        action: "type",
        target,
        targetSource: "element",
        avoidRect: { x: 10, y: 40, width: 80, height: 40 },
      }),
    );
    await f.choreographer.receive(op({ id: "edit", action: "type", phase: "end" }));
    await f.choreographer.receive(op({ id: "shortcut", action: "key" }));
    expect(f.placed.at(-1)?.[0]).toBeUndefined();

    await f.choreographer.receive(
      op({ id: "shortcut", action: "key", phase: "update", target, targetSource: "native-cursor" }),
    );
    expect(f.placed.at(-1)).toEqual([target, undefined]);
  });

  test("a key targeted at a new control leaves the preceding pointer position", async () => {
    const f = fixture();
    await f.choreographer.receive(
      op({ id: "click", target: { x: 10, y: 20 }, targetSource: "native-cursor" }),
    );
    await f.choreographer.receive(op({ id: "click", phase: "end" }));
    const target = { x: 120, y: 180 };
    await f.choreographer.receive(
      op({ id: "key", action: "key", target, targetSource: "element" }),
    );
    expect(f.placed.at(-1)?.[0]).toEqual(target);
    expect(f.choreographer.activity).toMatchObject({ id: "key", phase: "start" });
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
    await f.choreographer.receive(
      op({ id: "k1", action: "key", target: { x: 5, y: 5 }, targetSource: "element", avoidRect }),
    );
    await f.choreographer.receive(
      op({ id: "k1", action: "key", phase: "update", target: { x: 5, y: 5 } }),
    );
    expect(f.placed.at(-1)).toEqual([{ x: 5, y: 5 }, avoidRect]);
    await f.choreographer.receive(
      op({ id: "v1", action: "type", phase: "update", target: { x: 9, y: 9 } }),
    );
    expect(f.placed.at(-1)).toEqual([{ x: 5, y: 5 }, avoidRect]);
  });

  test("when a gesture ends the newest unfinished one resumes at once", async () => {
    const f = fixture();
    await f.choreographer.receive(
      op({ id: "a", target: { x: 1, y: 1 }, targetSource: "native-cursor" }),
    );
    await f.choreographer.receive(
      op({ id: "b", action: "scroll", target: { x: 2, y: 2 }, targetSource: "native-cursor" }),
    );
    await f.choreographer.receive(op({ id: "b", phase: "end" }));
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
    f.advance(RUN_END_RESET_MS);
    expect(f.choreographer.activity.action).toBe("idle");
    f.choreographer.run({ sessionId: "s", outcome: "failed" });
    expect(f.choreographer.activity.action).toBe("error");
    f.advance(RUN_END_RESET_MS);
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
    expect(f.choreographer.work).toBeUndefined();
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

  test.each([false, true])(
    "a late close only removes its own target (retargeted: %s)",
    async (retargeted) => {
      const f = fixture();
      const owner = { pid: 3, windowId: 4 };
      await f.choreographer.receive(
        op({
          id: "edit",
          action: "type",
          target: { x: 50, y: 60 },
          targetSource: "element",
          ...owner,
        }),
      );
      await f.choreographer.receive(op({ id: "edit", phase: "end", failed: true }));
      if (retargeted)
        await f.choreographer.receive(
          op({
            id: "next",
            target: { x: 200, y: 220 },
            targetSource: "element",
            pid: 3,
            windowId: 5,
          }),
        );
      f.choreographer.notice({ kind: "window", visibility: "closed", ...owner });
      expect(f.placed.at(-1)?.[0]).toEqual(retargeted ? { x: 200, y: 220 } : undefined);
      expect(f.choreographer.work?.visibility).toBe(retargeted ? undefined : "closed");
    },
  );

  test("covering a finished click hides its placement without restoring the old target", async () => {
    const f = fixture();
    const owner = { pid: 3, windowId: 4 };
    const initial = op({
      id: "tap",
      action: "click",
      target: { x: 50, y: 60 },
      targetSource: "element",
      ...owner,
    });
    await f.choreographer.receive(initial);
    await f.choreographer.receive({ ...initial, phase: "end" });
    f.choreographer.notice({ kind: "window", pid: 3, windowId: 5, visibility: "hidden" });
    expect(f.placed.at(-1)?.[0]).toEqual(initial.target);
    f.choreographer.notice({ kind: "window", ...owner, visibility: "hidden" });
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
    expect(f.choreographer.work?.visibility).toBe("hidden");
    f.choreographer.notice({ kind: "window", ...owner, visibility: "visible" });
    expect(f.choreographer.work?.visibility).toBeUndefined();
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
    expect(f.timers.size).toBe(0);
  });

  test.each([false, true])(
    "a covered placement expires only after its operation ends (covered before end: %s)",
    async (coveredBeforeEnd) => {
      const f = fixture();
      const owner = { pid: 3, windowId: 4 };
      const click = op({ id: "tap", target: { x: 50, y: 60 }, targetSource: "element", ...owner });
      await f.choreographer.receive(click);
      const hide = () => f.choreographer.notice({ kind: "window", ...owner, visibility: "hidden" });
      if (coveredBeforeEnd) {
        hide();
        f.advance(RUN_END_RESET_MS * 2);
        expect(f.choreographer.work?.visibility).toBe("hidden");
        expect(f.timers.size).toBe(0);
      }
      await f.choreographer.receive({ ...click, phase: "end" });
      if (!coveredBeforeEnd) hide();
      f.advance(RUN_END_RESET_MS - 1);
      expect(f.choreographer.work?.visibility).toBe("hidden");
      f.advance(1);
      expect(f.choreographer.work?.visibility).toBeUndefined();
      expect(f.placed.at(-1)?.[0]).toBeUndefined();
    },
  );

  test("a covered placement timeout leaves the next action's target alone", async () => {
    const f = fixture();
    const owner = { pid: 3, windowId: 4 };
    const click = op({ id: "tap", target: { x: 50, y: 60 }, targetSource: "element", ...owner });
    await f.choreographer.receive(click);
    await f.choreographer.receive({ ...click, phase: "end" });
    f.choreographer.notice({ kind: "window", ...owner, visibility: "hidden" });
    const next = { x: 70, y: 90 };
    await f.choreographer.receive(
      op({
        id: "next",
        pid: 3,
        windowId: 5,
        target: next,
        targetSource: "element",
      }),
    );
    f.advance(RUN_END_RESET_MS);
    expect(f.placed.at(-1)?.[0]).toEqual(next);
    expect(f.choreographer.work?.visibility).toBeUndefined();
  });

  test("moving a finished edit's window clears its lingering field outline", async () => {
    const f = fixture();
    const owner = { pid: 3, windowId: 4 };
    const edit = op({
      id: "finished",
      action: "type",
      ...owner,
      window: { x: 0, y: 0, width: 500, height: 400 },
      targetSource: "element",
      target: { x: 50, y: 20 },
      avoidRect: { x: 10, y: 10, width: 80, height: 20 },
    });
    await f.choreographer.receive(edit);
    await f.choreographer.receive({ ...edit, phase: "end" });
    const count = f.placed.length;
    f.choreographer.notice({ kind: "window", ...owner, windowId: 5, visibility: "moved" });
    expect(f.placed).toHaveLength(count);
    f.choreographer.notice({
      kind: "window",
      ...owner,
      visibility: "moved",
      frame: { x: 300, y: 0, width: 500, height: 400 },
    });
    expect(f.placed.at(-1)).toEqual([undefined, undefined]);
    expect(f.choreographer.activity).toMatchObject({ id: "finished", phase: "end" });
  });

  test("a field that returns to view mid-edit restores its translated target", async () => {
    const f = fixture();
    const owner = { pid: 3, windowId: 4 };
    const frame = { x: 0, y: 0, width: 500, height: 400 };
    const point = { x: 110, y: 220 };
    const field = { x: 100, y: 210, width: 40, height: 20 };
    f.choreographer.notice({ kind: "window", ...owner, visibility: "hidden", frame });
    await f.choreographer.receive(
      op({
        id: "v1",
        action: "type",
        target: point,
        targetSource: "element",
        window: frame,
        avoidRect: field,
        ...owner,
      }),
    );
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
    f.choreographer.notice({
      kind: "window",
      ...owner,
      visibility: "visible",
      frame: { ...frame, x: 20 },
    });
    expect(f.placed.at(-1)).toEqual([
      { x: 130, y: 220 },
      { ...field, x: 120 },
    ]);
  });

  test("the dispatched drop follows a translated pickup but not a resized one", async () => {
    const f = fixture();
    const owner = { pid: 3, windowId: 4 };
    const window = { x: -500, y: 0, width: 400, height: 400 };
    const drag = {
      id: "drop",
      action: "drag" as const,
      targetSource: "pixel" as const,
      window,
      ...owner,
    };
    await f.choreographer.receive(op({ ...drag, target: { x: -450, y: 10 } }));
    const moved = { ...window, x: -420, y: 40 };
    f.choreographer.notice({ ...owner, kind: "window", visibility: "moved", frame: moved });
    const update = op({
      ...drag,
      phase: "update",
      target: { x: -450, y: 90 },
      dragDurationMs: 850,
    });
    await f.choreographer.receive(update);
    expect(f.placed.at(-1)?.[0]).toEqual({ x: -370, y: 130 });
    expect(f.choreographer.activity.dragDurationMs).toBe(850);
    await f.choreographer.receive({
      ...update,
      targetSource: "native-cursor",
      dragDurationMs: undefined,
    });
    expect(f.choreographer.activity.dragDurationMs).toBeUndefined();
    f.choreographer.notice({
      ...owner,
      kind: "window",
      visibility: "moved",
      frame: { ...moved, width: 360 },
    });
    await f.choreographer.receive(update);
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
  });

  test("a drag that returns to view waits for a fresh cursor sample", async () => {
    const f = fixture();
    const owner = { pid: 3, windowId: 4 };
    const frame = { x: 0, y: 0, width: 500, height: 400 };
    const drag = { id: "drag", action: "drag" as const, ...owner };
    await f.choreographer.receive(
      op({ ...drag, window: frame, target: { x: 100, y: 100 }, targetSource: "pixel" }),
    );
    const sample = (y: number) =>
      f.choreographer.receive(
        op({ ...drag, phase: "update", target: { x: 100, y }, targetSource: "native-cursor" }),
      );
    await sample(140);
    expect(f.placed.at(-1)?.[0]).toEqual({ x: 100, y: 140 });

    f.choreographer.notice({ kind: "window", ...owner, visibility: "hidden", frame });
    await sample(200);
    expect(f.choreographer.work?.visibility).toBe("hidden");
    expect(f.placed.at(-1)?.[0]).toBeUndefined();

    f.choreographer.notice({ kind: "window", ...owner, visibility: "visible", frame });
    expect(f.choreographer.work?.visibility).toBeUndefined();
    expect(f.placed.at(-1)?.[0]).toBeUndefined();

    await sample(260);
    expect(f.placed.at(-1)?.[0]).toEqual({ x: 100, y: 260 });
    expect(f.choreographer.activity).toMatchObject({ id: drag.id, phase: "start" });
  });

  test("resuming an overlapping action cannot place it over a covered window", async () => {
    const f = fixture();
    const owner = { pid: 3, windowId: 4 };
    await f.choreographer.receive(
      op({
        id: "under",
        target: { x: 1, y: 1 },
        targetSource: "element",
        ...owner,
      }),
    );
    await f.choreographer.receive(op({ id: "over", pid: 5, windowId: 6 }));
    f.choreographer.notice({ kind: "window", ...owner, visibility: "hidden" });
    await f.choreographer.receive(op({ id: "over", phase: "end" }));
    expect(f.choreographer.work?.visibility).toBe("hidden");
    expect(f.placed.at(-1)?.[0]).toBeUndefined();
  });

  test.each(["move", "resize"] as const)(
    "an overlapping operation resumes after a window %s with current field geometry",
    async (change) => {
      const f = fixture();
      const owner = { pid: 3, windowId: 4 };
      const window = { x: 0, y: 0, width: 500, height: 400 };
      const field = { x: 100, y: 210, width: 40, height: 20 };
      await f.choreographer.receive(
        op({
          id: "edit",
          action: "type",
          targetSource: "element",
          ...owner,
          window,
          target: { x: 120, y: 220 },
          avoidRect: field,
        }),
      );
      await f.choreographer.receive(
        op({
          id: "click",
          pid: 5,
          windowId: 6,
          targetSource: "element",
          target: { x: 10, y: 20 },
        }),
      );
      const placements = f.placed.length;
      f.choreographer.notice({
        kind: "window",
        ...owner,
        visibility: "moved",
        frame: { ...window, x: -100, width: change === "resize" ? 350 : 500 },
      });
      expect(f.placed).toHaveLength(placements);
      await f.choreographer.receive(op({ id: "click", phase: "end" }));
      expect(f.choreographer.activity.id).toBe("edit");
      expect(f.placed.at(-1)).toEqual(
        change === "resize"
          ? [undefined, undefined]
          : [
              { x: 20, y: 220 },
              { ...field, x: 0 },
            ],
      );
    },
  );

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

  test("resizing clears stale control geometry until a new input target arrives", async () => {
    const f = fixture();
    const edit = op({
      id: "edit",
      action: "type",
      pid: 3,
      windowId: 4,
      target: { x: 110, y: 220 },
      targetSource: "element",
      avoidRect: { x: 100, y: 210, width: 40, height: 20 },
      window: { x: 0, y: 0, width: 500, height: 400 },
    });
    await f.choreographer.receive(edit);
    const smaller = { x: 0, y: 0, width: 380, height: 400 };
    f.choreographer.notice({
      kind: "window",
      pid: 3,
      windowId: 4,
      visibility: "moved",
      frame: smaller,
    });
    expect(f.placed.at(-1)).toEqual([undefined, undefined]);
    expect(f.choreographer.activity).toMatchObject({ id: "edit", action: "type", phase: "start" });

    const translated = { ...smaller, x: 20 };
    f.choreographer.notice({
      kind: "window",
      pid: 3,
      windowId: 4,
      visibility: "moved",
      frame: translated,
    });
    expect(f.placed.at(-1)).toEqual([undefined, undefined]);
    await f.choreographer.receive({ ...edit, phase: "end" });
    const relocated = { x: 220, y: 210, width: 40, height: 20 };
    await f.choreographer.receive({
      ...edit,
      id: "next",
      window: translated,
      target: { x: 240, y: 220 },
      avoidRect: relocated,
    });
    expect(f.placed.at(-1)).toEqual([{ x: 240, y: 220 }, relocated]);
  });
});
