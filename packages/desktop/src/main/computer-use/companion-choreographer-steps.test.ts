import { describe, expect, test } from "bun:test";
import type { CuaStepCue } from "./batch-plan.js";
import { CompanionChoreographer, type CompanionPlacementScene } from "./companion-choreographer.js";
import type { CompanionNotice, CompanionOperation } from "./cua-activity-server.js";

type Placement = { x?: number; reserved: boolean; scene?: CompanionPlacementScene };

function stage() {
  let clock = 1_000;
  let sequence = 0;
  let suppressed = false;
  const timers = new Map<number, { at: number; run: () => void }>();
  const places: Placement[] = [];
  /** Every distinct picture, as [id, action, phase, where, at]. */
  const shown: Array<[string, string, string, number | undefined, number]> = [];
  const choreographer: CompanionChoreographer = new CompanionChoreographer({
    now: () => clock,
    setTimer: (run, ms) => {
      timers.set(++sequence, { at: clock + ms, run });
      return sequence;
    },
    clearTimer: (handle) => timers.delete(handle as number),
    suppressed: () => suppressed,
    place: (point, reserved, scene) => places.push({ x: point?.x, reserved: !!reserved, scene }),
    stand: () => {},
    roam: () => {},
    beginGesture: () => {},
    hideForCapture: async () => {},
    publish: () => {
      const { id, action, phase } = choreographer.activity;
      const last = shown.at(-1);
      if (last?.[0] === id && last[2] === phase) return;
      shown.push([id, action, phase, places.at(-1)?.x, clock - 1_000]);
    },
  });
  return {
    choreographer,
    places,
    shown,
    suppress: (value: boolean) => (suppressed = value),
    ids: () => shown.map(([id]) => id),
    /** Runs every timer at its own time, those set by other timers included. */
    advance(ms: number) {
      const until = clock + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, timer] = due[0]!;
        timers.delete(id);
        clock = Math.max(clock, timer.at);
        timer.run();
      }
      clock = until;
    },
    start: (event: CompanionOperation) =>
      choreographer.receive(event).then(() => choreographer.dispatched(event.id)),
  };
}

const step = (index: number, over: Partial<CuaStepCue> = {}): CuaStepCue => ({
  index,
  action: "click",
  element: "button",
  target: { x: 100 * (index + 1), y: 50 },
  targetSource: "element",
  avoidRect: { x: 100 * (index + 1) - 20, y: 40, width: 40, height: 20 },
  ms: 330,
  ...over,
});

/** A batch as the tracker announces it: the event is its first step. */
function batch(steps: CuaStepCue[], over: Partial<CompanionOperation> = {}): CompanionOperation {
  const {
    index: _index,
    waitMs,
    ms: _ms,
    drop: _drop,
    elsewhere: _elsewhere,
    ...first
  } = steps[0]!;
  return {
    id: "b",
    phase: "start",
    capture: false,
    pid: 7,
    windowId: 8,
    window: { x: 0, y: 0, width: 900, height: 600 },
    batch: { total: steps.length },
    ...(waitMs ? { action: "working" as const } : first),
    steps,
    stepDelayMs: 300,
    ...over,
  };
}
const three = () => [step(0), step(1, { action: "type", element: "text", ms: 700 }), step(2)];
const end = (over: Partial<CompanionOperation> = {}): CompanionOperation => ({
  ...batch(three()),
  steps: undefined,
  phase: "end",
  ...over,
});

describe("a batch on stage", () => {
  test("she performs every step in turn, at its own place", async () => {
    const f = stage();
    await f.choreographer.receive(batch(three()));
    // Nothing runs ahead of the input: the driver does not have the batch yet.
    f.advance(5_000);
    expect(f.ids()).toEqual(["b"]);
    f.choreographer.dispatched("b");
    f.advance(5_000);
    expect(f.shown.map(([id, action, , x]) => [id, action, x])).toEqual([
      ["b", "click", 100],
      ["b#1", "type", 200],
      ["b#2", "click", 300],
    ]);
    expect(f.places.at(-1)).toMatchObject({
      reserved: true,
      scene: { element: "button", elementFrame: { x: 280 }, window: { width: 900 } },
    });
    await f.choreographer.receive(end());
    expect(f.choreographer.activity).toMatchObject({ id: "b#2", phase: "end" });
    expect(f.choreographer.activity.failed).toBeUndefined();
  });

  test("each step carries the time there is for the trip and for the gesture", async () => {
    const f = stage();
    await f.start(batch(three()));
    expect(f.choreographer.activity.tempo?.arriveMs).toBeUndefined();
    expect(f.choreographer.activity.tempo?.performMs).toBeGreaterThan(200);
    f.advance(400);
    const { tempo } = f.choreographer.activity;
    expect(tempo?.arriveMs).toBeGreaterThan(100);
    expect(tempo?.contactMs).toBeGreaterThan(0);
    expect(tempo?.performMs).toBeGreaterThan(700);
    f.advance(5_000);
    expect(f.choreographer.activity.tempo?.performMs).toBeUndefined();
  });

  test("she knows where she goes next", async () => {
    const f = stage();
    await f.start(batch(three()));
    expect(f.choreographer.upcoming).toEqual({ x: 200, y: 50 });
    f.advance(5_000);
    expect(f.choreographer.activity.id).toBe("b#2");
    expect(f.choreographer.upcoming).toBeUndefined();
  });

  test("a driver that is done first does not rob her of the rest", async () => {
    const f = stage();
    await f.start(batch(three()));
    f.advance(120);
    await f.choreographer.receive(end());
    expect(f.choreographer.activity).toMatchObject({ id: "b", phase: "start" });
    f.advance(1_500);
    expect(f.ids()).toEqual(["b", "b#1", "b#2", "b#2"]);
    expect(f.shown.at(-1)!.slice(0, 4)).toEqual(["b#2", "click", "end", 300]);
    expect(f.choreographer.activity.failed).toBeUndefined();
    const started = f.shown.map(([, , , , at]) => at);
    expect(started[1]! - started[0]!).toBeGreaterThan(300);
    expect(started[2]! - started[1]!).toBeLessThan(600);
  });

  test("she stops at the step the driver could not do", async () => {
    // Behind: she still goes there, and no further.
    const behind = stage();
    await behind.start(batch(three()));
    behind.advance(120);
    await behind.choreographer.receive(end({ failed: true, failedStep: 1 }));
    behind.advance(3_000);
    expect(behind.ids()).toEqual(["b", "b#1", "b#1"]);
    expect(behind.choreographer.activity).toMatchObject({ phase: "end", failed: true });
    // There already.
    const there = stage();
    await there.start(batch(three()));
    there.advance(900);
    await there.choreographer.receive(end({ failed: true, failedStep: 1 }));
    there.advance(3_000);
    expect(there.ids()).toEqual(["b", "b#1", "b#1"]);
    expect(there.choreographer.activity).toMatchObject({ phase: "end", failed: true });
    // Ahead: a control was looked for longer than expected. What she is showing
    // never happened: she turns back at once and points at the one that failed.
    const ahead = stage();
    await ahead.start(batch(three()));
    ahead.advance(2_000);
    expect(ahead.choreographer.activity.id).toBe("b#2");
    await ahead.choreographer.receive(end({ failed: true, failedStep: 1 }));
    ahead.advance(3_000);
    // A picture of its own: the first visit's must not count as already shown.
    expect(ahead.shown.slice(3)).toEqual([
      ["b#1!", "working", "start", 200, 2_000],
      ["b#1!", "working", "end", undefined, 2_480],
    ]);
    expect(ahead.choreographer.activity.failed).toBe(true);
    // The very first one as well, although the batch goes by its name.
    const early = stage();
    await early.start(batch(three()));
    early.advance(900);
    await early.choreographer.receive(end({ failed: true, failedStep: 0 }));
    early.advance(3_000);
    expect(early.ids()).toEqual(["b", "b#1", "b#0!", "b#0!"]);
    // Nobody knows where the failed one is: she just stops.
    const lost = stage();
    const nowhere = { target: undefined, targetSource: undefined, avoidRect: undefined };
    await lost.start(batch([step(0), step(1, nowhere), step(2)]));
    lost.advance(2_000);
    await lost.choreographer.receive(end({ failed: true, failedStep: 1 }));
    expect(lost.choreographer.activity).toMatchObject({ id: "b#2", phase: "end", failed: true });
  });

  test("a failed check or a lost driver ends the show at the last step that ran", async () => {
    const check = stage();
    await check.start(batch([step(0), step(2, { waitMs: 250 }), step(3)]));
    check.advance(100);
    await check.choreographer.receive(end({ failed: true, failedStep: 1 }));
    check.advance(3_000);
    expect(check.ids()).toEqual(["b", "b"]);
    expect(check.choreographer.activity).toMatchObject({ phase: "end", failed: true });
    const lost = stage();
    await lost.start(batch(three()));
    lost.advance(900);
    await lost.choreographer.receive(end({ failed: true }));
    lost.advance(3_000);
    expect(lost.ids()).toEqual(["b", "b#1", "b#1"]);
  });

  test("the next action cuts in on whatever is left to show", async () => {
    const f = stage();
    await f.start(batch(three()));
    f.advance(120);
    await f.choreographer.receive(end());
    await f.start({ ...batch([step(4)]), id: "next", steps: undefined });
    f.advance(3_000);
    expect(f.ids()).toEqual(["b", "next"]);
  });

  test("the finale waits for the last step, and a cancelled run ends in calm", async () => {
    const f = stage();
    await f.start(batch(three()));
    f.advance(120);
    await f.choreographer.receive(end());
    f.choreographer.run({ sessionId: "s", outcome: "completed" });
    expect(f.choreographer.activity.id).toBe("b");
    f.advance(1_500);
    expect(f.ids().slice(0, 4)).toEqual(["b", "b#1", "b#2", "b#2"]);
    expect(f.choreographer.activity.action).toBe("complete");
    const stopped = stage();
    await stopped.start(batch(three()));
    stopped.advance(120);
    await stopped.choreographer.receive(end());
    stopped.choreographer.run({ sessionId: "s", outcome: "cancelled" });
    stopped.advance(3_000);
    expect(stopped.choreographer.activity.action).toBe("idle");
    expect(stopped.ids()).toEqual(["b", "idle"]);
  });

  test("a step nobody could place is performed where she stands", async () => {
    const f = stage();
    const nowhere = { target: undefined, targetSource: undefined, avoidRect: undefined };
    await f.start(batch([step(0), step(1, { ...nowhere, action: "key" }), step(2, nowhere)]));
    f.advance(5_000);
    expect(f.shown.map(([id, action, , x]) => [id, action, x])).toEqual([
      ["b", "click", 100],
      ["b#1", "key", undefined],
      ["b#2", "click", undefined],
    ]);
  });

  test("a batch that starts by waiting announces no place until its first action", async () => {
    const f = stage();
    await f.start(batch([step(1, { waitMs: 1_000 }), step(2)]));
    expect(f.shown[0]!.slice(0, 4)).toEqual(["b", "working", "start", undefined]);
    f.advance(5_000);
    expect(f.shown.map(([id, action, , x]) => [id, action, x])).toEqual([
      ["b", "working", undefined],
      ["b#0", "click", 200],
      ["b#1", "click", 300],
    ]);
  });

  test("text that is in early stops the typing before she moves on", async () => {
    const f = stage();
    await f.start(batch(three(), { stepDelayMs: 1_500 }));
    f.advance(9_000);
    expect(f.shown.map(([id, , phase]) => [id, phase])).toEqual([
      ["b", "start"],
      ["b#1", "start"],
      ["b#1", "end"],
      ["b#2", "start"],
    ]);
  });

  test("a drag picks up at one place and lets go at the other", async () => {
    const f = stage();
    const drop = { x: 700, y: 50 };
    await f.start(
      batch([
        step(0),
        step(1, { action: "drag", targetSource: "pixel", avoidRect: undefined, drop, dropMs: 500 }),
        step(2),
      ]),
    );
    f.advance(5_000);
    expect(f.places.map(({ x }) => x)).toEqual([100, 200, 700, 300]);
    const dragging = stage();
    await dragging.start(
      batch([step(0, { action: "drag", targetSource: "pixel", drop, dropMs: 500 }), step(1)]),
    );
    dragging.advance(150);
    expect(dragging.choreographer.activity).toMatchObject({ id: "b", dragDurationMs: 500 });
  });
});

describe("a batch while things change around it", () => {
  const moved = (over: Partial<CompanionNotice> = {}): CompanionNotice => ({
    kind: "window",
    pid: 7,
    windowId: 8,
    visibility: "moved",
    frame: { x: 40, y: 0, width: 900, height: 600 },
    ...over,
  });

  test("the steps still to come move with their window, those elsewhere do not", async () => {
    const f = stage();
    await f.start(batch([step(0), step(1), step(2, { elsewhere: true })]));
    f.choreographer.notice(moved());
    f.advance(5_000);
    expect(f.places.map(({ x }) => x)).toEqual([100, 140, 240, 300]);
    expect(f.places.at(-1)!.scene?.window).toBeUndefined();
  });

  test("a covered window takes the places away, not the actions", async () => {
    const f = stage();
    await f.start(batch(three()));
    f.choreographer.notice(moved({ visibility: "hidden" }));
    f.advance(1_000);
    expect(f.choreographer.activity).toMatchObject({ id: "b#1", action: "type" });
    expect(f.places.at(-1)!.x).toBeUndefined();
    expect(f.choreographer.upcoming).toBeUndefined();
    f.choreographer.notice(moved({ visibility: "visible" }));
    f.advance(5_000);
    expect(f.places.at(-1)!.x).toBe(340);
  });

  test("while the user has hold of her nothing is shown; then she is where the work is", async () => {
    const f = stage();
    await f.start(batch([step(0), step(1), step(2), step(3)]));
    f.suppress(true);
    f.choreographer.interrupt();
    f.advance(1_000);
    expect(f.choreographer.activity.action).toBe("idle");
    f.suppress(false);
    f.advance(5_000);
    expect(f.ids().filter((id) => id.startsWith("b"))).toEqual(["b", "b#3"]);
  });

  test("input held for the user holds the show as well", async () => {
    const f = stage();
    await f.start(batch(three()));
    f.advance(100);
    f.choreographer.notice({ kind: "held", pid: 7, windowId: 8 });
    f.advance(10_000);
    expect(f.choreographer.activity.id).toBe("b");
    f.choreographer.notice({ kind: "released", pid: 7, windowId: 8 });
    f.advance(100);
    expect(f.choreographer.activity.id).toBe("b");
    f.advance(5_000);
    expect(f.choreographer.activity.id).toBe("b#2");
  });

  test("after another action the batch goes on from where the driver is by then", async () => {
    const f = stage();
    await f.start(batch([step(0), step(1), step(2), step(3)]));
    await f.start({ ...batch([step(8)]), id: "other", steps: undefined });
    f.advance(1_000);
    await f.choreographer.receive({ ...end(), id: "other" });
    // One second in, the driver is at the third step.
    expect(f.choreographer.activity).toMatchObject({ id: "b#2", phase: "start" });
    expect(f.places.at(-1)!.x).toBe(300);
    f.advance(5_000);
    expect(f.ids()).toEqual(["b", "other", "b#2", "b#3"]);
  });

  test("a read is noted without taking the stage", async () => {
    const f = stage();
    await f.start(batch(three()));
    expect(f.choreographer.glance).toBeUndefined();
    await f.choreographer.receive({
      id: "read",
      action: "observe",
      phase: "start",
      capture: false,
    });
    expect(f.choreographer.activity.id).toBe("b");
    expect(f.choreographer.glance).toBe("read");
  });
});
