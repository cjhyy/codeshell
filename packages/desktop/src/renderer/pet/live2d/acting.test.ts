import { describe, expect, test } from "bun:test";
import {
  MIMI_APPEARANCES,
  MIMI_PERFORMANCES,
  type MimiCompanionState,
} from "../../../shared/mimi-companion";
import {
  gestureKind,
  GesturePicker,
  lifeMood,
  LifeScript,
  performance,
  targetOnLeft,
  type ActingStyle,
} from "./acting";
import { IKUN_ACTING } from "./character-acting";
import { posePick } from "./pose-library";
import type { SpriteAct } from "./sprite-act";
import { spriteCharacter } from "./sprite-characters";

const act = (row: number, ms = 200): SpriteAct => ({ cells: [[row, 0, ms]] });
const style: ActingStyle = {
  base: { columns: 8, rows: 11, feetY: 203 },
  acts: { a: act(1), b: act(2), c: act(3), read: act(4), oops: act(5), wave: act(6), nap: act(7) },
  stand: "a",
  run: { left: "a", right: "a" },
  gestures: { click: ["a", "b", "c"], type: ["b"], drag: ["nap"] },
  life: {
    between: [{ act: "b", weight: 3, times: [2, 2] }, { act: "c" }],
    reading: [{ act: "read" }],
    puzzled: [{ act: "oops" }],
    resting: [{ act: "wave" }],
  },
};

const state = (patch: Partial<MimiCompanionState> = {}, activity = {}): MimiCompanionState => ({
  enabled: true,
  visible: true,
  size: 200,
  appearance: "ikun-sprite",
  position: { x: 100, y: 100 },
  target: { x: 262, y: 260 },
  preview: false,
  ...patch,
  activity: { id: "a:1", action: "click", phase: "start", startedAt: 0, ...activity },
});

describe("choosing a gesture", () => {
  test("the control and the distance decide the kind", () => {
    expect(gestureKind(state())).toBe("click");
    expect(gestureKind(state({ element: "text" }))).toBe("field");
    expect(gestureKind(state({ element: "menu" }))).toBe("pick");
    // Out of reach, so something has to fly there.
    expect(gestureKind(state({ target: { x: 262, y: 640 } }))).toBe("far");
    expect(gestureKind(state({ element: "text", target: { x: 600, y: 200 } }))).toBe("far");
    expect(gestureKind(state({}, { action: "type" }))).toBe("type");
    // An agent's cursor move only points something out.
    expect(gestureKind(state({}, { action: "working" }))).toBe("show");
    expect(gestureKind(state({ target: undefined }, { action: "working" }))).toBe("working");
    expect(gestureKind(state({}, { action: "idle" }))).toBeUndefined();
  });

  test("she turns toward a target on the left", () => {
    expect(targetOnLeft(state({ target: { x: 40, y: 200 } }))).toBe(true);
    expect(targetOnLeft(state({ target: { x: 400, y: 200 } }))).toBe(false);
    expect(targetOnLeft(state({ target: undefined }))).toBe(false);
  });

  test("one activity keeps its gesture; the next one never repeats it", () => {
    const picker = new GesturePicker();
    const names = Array.from({ length: 40 }, (_, step) => {
      const first = picker.pick(style, "click", `op#${step}`)!;
      expect(picker.pick(style, "click", `op#${step}`)).toBe(first);
      return first;
    });
    expect(new Set(names)).toEqual(new Set(["a", "b", "c"]));
    expect(names.some((name, index) => name === names[index + 1])).toBe(false);
    // Typing in between does not bring the last click back.
    for (let step = 0; step < 12; step++) {
      const click = picker.pick(style, "click", `click-${step}`);
      picker.pick(style, "drag", `drag-${step}`);
      expect(picker.pick(style, "click", `again-${step}`)).not.toBe(click);
    }
    // The only gesture for a kind may repeat; a kind without one has none.
    expect([picker.pick(style, "type", "x"), picker.pick(style, "type", "y")]).toEqual(["b", "b"]);
    expect(picker.pick(style, "scroll", "z")).toBeUndefined();
  });
});

describe("living between the steps", () => {
  const random = () => 0.5;

  test("standing and doing something take turns, and the same thing never comes twice", () => {
    let seed = 0;
    const script = new LifeScript(style, () => (seed = (seed + 0.37) % 1));
    const beats = Array.from({ length: 12 }, () => script.next("between"));
    expect(beats.map(({ name }) => name === "stand")).toEqual(
      beats.map((_, index) => index % 2 === 0),
    );
    const acts = beats.filter(({ name }) => name !== "stand").map(({ name }) => name);
    expect(acts.some((name, index) => name === acts[index + 1])).toBe(false);
    // Repeated within its beat, not started over by hand.
    const b = beats.find(({ name }) => name === "b")!;
    expect(b).toMatchObject({ ms: 400, act: { loop: true } });
    for (const beat of beats.filter(({ name }) => name === "stand"))
      expect(beat.ms).toBeLessThanOrEqual(900);
  });

  test("a new look at the screen comes at once, then life goes on as before", () => {
    const script = new LifeScript(style, random);
    script.enter();
    expect(script.next("reading").name).toBe("read");
    expect(script.next("reading").name).toBe("stand");
    expect(["b", "c"]).toContain(script.next("reading").name);
    script.enter();
    expect(script.next("puzzled").name).toBe("oops");
  });

  test("at rest she stirs every few seconds, neither frozen nor fidgeting", () => {
    for (const luck of [0, 0.999]) {
      const script = new LifeScript(style, () => luck);
      const [stand, wave] = [script.next("resting"), script.next("resting")];
      expect(stand.name).toBe("stand");
      expect(stand.ms).toBeGreaterThanOrEqual(2_000);
      expect(stand.ms).toBeLessThanOrEqual(5_000);
      expect(wave.name).toBe("wave");
    }
    // A mood the character has nothing for is spent standing.
    const quiet = new LifeScript({ ...style, life: {} }, random);
    expect([quiet.next("between").name, quiet.next("between").name]).toEqual(["stand", "stand"]);
  });

  test("asleep she keeps waking up, is about for a while and lies down again", () => {
    let seed = 0;
    const script = new LifeScript({ ...style, nap: "nap" }, () => (seed = (seed + 0.37) % 1));
    script.enter();
    const beats = Array.from({ length: 60 }, () => script.next("asleep"));
    expect(beats[0]!.name).toBe("nap");
    for (const nap of beats.filter(({ name }) => name === "nap")) {
      expect(nap.ms).toBeGreaterThanOrEqual(20_000);
      expect(nap.ms).toBeLessThanOrEqual(45_000);
    }
    const awake = beats
      .map(({ name }) => name)
      .join(" ")
      .split("nap")
      .slice(1, -1)
      .map((beat) => beat.trim());
    expect(awake.length).toBeGreaterThan(5);
    for (const beat of awake)
      expect(["wave stand wave", "wave stand wave stand wave"]).toContain(beat);
    // Who cannot lie down goes on as at rest.
    const upright = new LifeScript(style, random);
    expect(upright.next("asleep")).toMatchObject({ name: "stand", ms: 3_500 });
    expect(upright.next("asleep").name).toBe("wave");
  });

  test("she looks where the work is, when the character can", () => {
    const looks = Array.from({ length: 8 }, (_, column) => [9, column] as const);
    const script = new LifeScript({ ...style, look: looks }, random);
    const beat = script.next("between", 6);
    expect(beat.name).toBe("look");
    expect(beat.act.cells[0]!.slice(0, 2)).toEqual([9, 6]);
    script.next("between", 6);
    expect(script.next("between").name).toBe("stand");
  });

  test("a pointer only passing by is not greeted", () => {
    const script = new LifeScript({ ...style, life: { greeting: [{ act: "wave" }] } }, random);
    script.enter();
    const [dwell, wave, after] = [1, 2, 3].map(() => script.next("greeting"));
    expect([dwell!.name, dwell!.ms]).toEqual(["stand", 450]);
    expect(wave!.name).toBe("wave");
    expect(after!.name).toBe("stand");
    expect(after!.ms).toBeGreaterThanOrEqual(2_000);
  });

  test("the situation decides the mood", () => {
    const ended = { phase: "end" as const };
    expect(lifeMood(state({}, ended), 1_000)).toBe("between");
    // Nothing for a while: the run is probably over, whoever ran it.
    expect(lifeMood(state({}, ended), 60_000)).toBe("resting");
    expect(lifeMood(state({}, { ...ended, failed: true }), 1_000)).toBe("puzzled");
    expect(lifeMood(state({ work: { held: true } }), 1_000)).toBe("waiting");
    expect(lifeMood(state({}, { action: "idle", ...ended }), 1_000)).toBe("resting");
    // A read is the first sign of a run, or shows that it goes on.
    expect(lifeMood(state({}, { action: "idle", ...ended }), 300_000, 1_000)).toBe("between");
    expect(lifeMood(state({}, ended), 60_000, 5_000)).toBe("between");
    expect(lifeMood(state({}, { action: "complete", ...ended }), 1_000)).toBe("resting");
    expect(lifeMood(state({}, { action: "idle", ...ended }), 300_000)).toBe("asleep");
    const control = { stopped: true, foregroundHeld: false, userActive: false };
    expect(lifeMood(state({ control }), 1_000)).toBe("resting");
    expect(lifeMood(state({ humanActive: true }), 1_000)).toBe("greeting");
  });
});

test("every character has something for every act a user can ask for", () => {
  for (const id of MIMI_APPEARANCES) {
    const { acting, poses } = spriteCharacter(id);
    for (const name of MIMI_PERFORMANCES) {
      const act = performance(acting, name);
      expect(act.act.cells.length).toBeGreaterThan(1);
      expect(act.act.loop).toBe(true);
      const activity = { id: "show-1", action: "working", act: name, phase: "start" };
      if (poses)
        expect(
          posePick(poses.library, { activity } as MimiCompanionState, true, null),
        ).toBeDefined();
    }
  }
  expect(performance(IKUN_ACTING, "shoot").act.cells.some(([row]) => row === 4)).toBe(true);
});
