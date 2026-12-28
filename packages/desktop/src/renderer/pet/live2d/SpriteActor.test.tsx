import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MimiCompanionState } from "../../../shared/mimi-companion";
import { ensureMiniDom } from "../../test-utils/renderHook";
import type { CharacterActorProps } from "./character-renderer";
import type { BallFlight } from "./sprite-act";
import { SpriteActor } from "./SpriteActor";
import { spriteCharacter } from "./sprite-characters";

let root: Root;
let container: HTMLDivElement;
let originals: Array<[object, string, PropertyDescriptor | undefined]>;
let now: number;
let timers: Map<number, { at: number; run: () => void }>;
let seen: Array<{ at: number; name: string; cell: string }>;
let contacts: number[];
let touched: string[];
let throws: Array<{ at: number; flight: BallFlight }>;

function replace(object: object, key: string, value: unknown) {
  originals.push([object, key, Object.getOwnPropertyDescriptor(object, key)]);
  Object.defineProperty(object, key, { configurable: true, writable: true, value });
}

beforeEach(() => {
  ensureMiniDom();
  originals = [];
  [now, timers, seen, contacts, throws] = [1_000, new Map(), [], [], []];
  touched = [];
  let id = 0;
  replace(performance, "now", () => now);
  replace(globalThis, "Image", class {});
  replace(window, "setTimeout", (run: () => void, ms = 0) => {
    timers.set(++id, { at: now + ms, run });
    return id;
  });
  replace(window, "clearTimeout", (timer: number) => timers.delete(timer));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.parentNode?.removeChild(container);
  for (const [object, key, original] of originals.reverse()) {
    if (original) Object.defineProperty(object, key, original);
    else Reflect.deleteProperty(object, key);
  }
});

const base: MimiCompanionState = {
  enabled: true,
  visible: true,
  size: 200,
  appearance: "ikun-sprite",
  position: { x: 100, y: 100 },
  target: { x: 262, y: 280 },
  activity: { id: "op", action: "click", phase: "start", startedAt: 0 },
  preview: false,
};
const idle: MimiCompanionState = {
  ...base,
  target: undefined,
  activity: { id: "idle", action: "idle", phase: "end", startedAt: 0 },
};

let props: CharacterActorProps;
function reactProps(index: number): Record<string, any> {
  const node = container.childNodes[index] as unknown as Record<string, any>;
  return node[Object.keys(node).find((name) => name.startsWith("__reactProps$"))!];
}
function look() {
  const { "data-animation": name, style } = reactProps(0);
  const last = seen.at(-1);
  const cell = `${name} ${style.backgroundPosition}`;
  if (last?.cell !== cell) seen.push({ at: now, name, cell });
  return { name, style };
}

async function show(patch: Partial<CharacterActorProps>) {
  props = {
    reducedMotion: false,
    moving: null,
    cueActive: false,
    onReady() {},
    onError() {},
    onContact: (id) => {
      contacts.push(now);
      touched.push(id);
    },
    onThrow: (flight) => throws.push({ at: now, flight }),
    state: base,
    ...patch,
  };
  await act(async () => root.render(<SpriteActor {...props} />));
  return look();
}

/** Let time pass, one timer at a time, noting every new drawing. */
async function pass(ms: number) {
  const end = now + ms;
  for (;;) {
    const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
    if (!next || next[1].at > end) break;
    timers.delete(next[0]);
    now = Math.max(now, next[1].at);
    await act(async () => next[1].run());
    look();
  }
  now = end;
}

const names = () => [...new Set(seen.map(({ name }) => name))];
/** The longest time without a new drawing. */
const longestStill = () =>
  Math.max(...seen.map(({ at }, index) => (seen[index + 1]?.at ?? now) - at));

describe("a gesture", () => {
  test("touches its target on the beat, plays once, and gives way to life", async () => {
    // Every id picks its own gesture; what they share is the contact.
    for (const id of ["a", "b", "c", "d", "e", "f"]) {
      seen = [];
      contacts = [];
      const began = now;
      const activity = { ...base.activity, id };
      await show({
        state: { ...base, activity },
        cueActive: true,
        tempo: { contactMs: 200 },
      });
      const gesture = seen[0]!.name;
      expect(["kick", "press", "shoot"]).toContain(gesture);
      await pass(2_500);
      expect(contacts).toEqual([began + 200]);
      // The cue is still on, yet she does not freeze in the last drawing.
      expect(names().length).toBeGreaterThan(1);
      expect(longestStill()).toBeLessThanOrEqual(900);
    }
    expect(new Set(throws.map(({ flight }) => flight.to.y))).toEqual(new Set([280]));
    for (const { at, flight } of throws) expect((at + flight.ms) % 2_500).toBe(1_200);
  });

  test("a gesture that ends late does not use up the next operation's", async () => {
    await show({ cueActive: true, tempo: { contactMs: 200 } });
    await pass(150);
    const activity = { ...base.activity, id: "op2", action: "type" as const };
    const typing = { ...base, activity };
    // Announced, but she has not turned to it yet.
    await show({ state: typing, approaching: true });
    await pass(1_000);
    expect(names()).toHaveLength(1);
    expect(touched).toEqual(["op"]);
    await show({ state: typing, cueActive: true });
    expect(look().name).toBe("typing");
  });

  test("a loop follows its operation", async () => {
    const typing = { ...base, activity: { ...base.activity, action: "type" as const } };
    await show({ state: typing, cueActive: true });
    await pass(3_000);
    expect(names()).toEqual(["typing"]);
    expect(seen.length).toBeGreaterThan(30);
    await show({ state: typing, cueActive: false });
    expect(look().name).not.toBe("typing");
  });

  test("faces a target on the other side", async () => {
    await show({ cueActive: true, tempo: { contactMs: 200 } });
    expect(look().style.transform).toMatch(/scale\(\d/);
    const left = { ...base, target: { x: 80, y: 280 }, activity: { ...base.activity, id: "op2" } };
    await show({ state: left, cueActive: true, tempo: { contactMs: 200 } });
    expect(look().style.transform).toMatch(/scale\(-/);
  });
});

test("both atlases stay on stage, so neither has to be decoded when its act begins", async () => {
  const { atlas, performer } = spriteCharacter("ikun-sprite");
  const images = () => [0, 1].map((index) => reactProps(index).style.backgroundImage);
  await show({ state: idle });
  expect(images()).toEqual([`url(${atlas})`, `url(${performer!.atlas})`]);
  expect(reactProps(1)["aria-hidden"]).toBe("true");
  const typing = { ...base, activity: { ...base.activity, action: "type" as const } };
  await show({ state: typing, cueActive: true });
  expect(images()).toEqual([`url(${performer!.atlas})`, `url(${atlas})`]);
  // Drawn at the size it has on stage: a smaller copy would be another picture.
  expect(reactProps(1).style.backgroundSize).toBe("800% 1100%");
  // A character with a single atlas needs no second element.
  await show({ state: { ...idle, appearance: "shiro-sprite" } });
  expect(container.childNodes).toHaveLength(1);
});

describe("a trip", () => {
  const trip = { id: 1, ms: 300, distance: 300, toLeft: true, vertical: false };

  test("she runs with feet as quick as the ground, or leaps", async () => {
    await show({ trip });
    await pass(290);
    expect(names()).toEqual(["run-left"]);
    expect(seen.length).toBeGreaterThanOrEqual(6);
    seen = [];
    await show({ trip: { ...trip, id: 2, curve: "arc" } });
    await pass(290);
    expect(names()).toEqual(["leap"]);
    // Crouches, flies and lands within the trip, looking where she goes.
    expect(seen).toHaveLength(3);
    expect(look().style.transform).toMatch(/scale\(-/);
    // Straight up or down there is nothing to run on.
    await show({ trip: { ...trip, id: 3, vertical: true } });
    expect(look().name).toBe("leap");
  });

  test("the user dragging her keeps her feet moving", async () => {
    await show({ state: idle, moving: "right" });
    await pass(500);
    expect(names()).toEqual(["run-right"]);
    expect(seen.length).toBeGreaterThan(3);
  });
});

describe("between operations", () => {
  const ended = { ...base, activity: { ...base.activity, phase: "end" as const } };

  test("she keeps doing something for as long as the run is on", async () => {
    await show({ state: ended });
    await pass(20_000);
    expect(names().length).toBeGreaterThanOrEqual(4);
    expect(longestStill()).toBeLessThanOrEqual(1_000);
    expect(names()).not.toContain("nap");
  });

  test("the animation setting makes her calmer or livelier", async () => {
    const acts = async (motion: "light" | "standard" | "rich") => {
      // Compare the pace settings with the same sequence of gesture choices.
      let seed = 42;
      replace(Math, "random", () => {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return seed / 2 ** 32;
      });
      seen = [];
      const preferences = { highlights: true, motion };
      const activity = { ...ended.activity, id: motion };
      await show({ state: { ...ended, activity, preferences } });
      await pass(40_000);
      return seen.filter(
        ({ name }, index) => !["stand", "look"].includes(name) && name !== seen[index - 1]?.name,
      ).length;
    };
    const [light, standard, rich] = [
      await acts("light"),
      await acts("standard"),
      await acts("rich"),
    ];
    expect(light).toBeGreaterThan(2);
    expect(light * 1.5).toBeLessThan(standard);
    expect(standard).toBeLessThan(rich);
  });

  test("another operation in between does not bring the same act back", async () => {
    const first: string[] = [];
    for (let step = 0; step < 12; step++) {
      seen = [];
      await show({ state: { ...ended, activity: { ...ended.activity, id: `step-${step}` } } });
      await pass(1_000);
      first.push(names().find((name) => !["stand", "look"].includes(name))!);
    }
    expect(first).not.toContain(undefined);
    expect(first.some((name, index) => name === first[index + 1])).toBe(false);
  });

  test("she looks to where the batch goes next", async () => {
    await show({ state: { ...ended, next: { x: 170, y: 900 } } });
    const down = look();
    expect(down.name).toBe("look");
    await show({
      state: {
        ...ended,
        next: { x: 900, y: 170 },
        activity: { ...ended.activity, id: "op3" },
      },
    });
    expect(look().style.backgroundPosition).not.toBe(down.style.backgroundPosition);
  });

  test("a new read is acted out at once, even before the first operation", async () => {
    await show({ state: idle });
    await pass(1_000);
    expect(names()).toEqual(["stand"]);
    await show({ state: { ...idle, glance: "read-1" } });
    expect(look().name).toBe("read");
    await pass(6_000);
    // The run has begun: she does not go back to standing around.
    expect(names().length).toBeGreaterThanOrEqual(4);
    expect(names().filter((name) => name === "read")).toHaveLength(1);
  });

  test("at rest she stirs now and then, and sleeps when nothing happens for long", async () => {
    await show({ state: idle });
    await pass(1_500);
    expect(names()).toEqual(["stand"]);
    await pass(60_000);
    expect(names().length).toBeGreaterThanOrEqual(4);
    // Nobody who looks at her sees the same drawing for longer than this.
    expect(longestStill()).toBeLessThanOrEqual(5_000);
    await pass(250_000);
    seen = [];
    await pass(180_000);
    // Hours without work are not one long nap: she keeps waking up.
    const acts = seen.filter(({ name }, index) => name !== seen[index - 1]?.name);
    expect(acts.filter(({ name }) => name === "nap").length).toBeGreaterThanOrEqual(2);
    expect(acts.filter(({ name }) => !["nap", "stand"].includes(name)).length).toBeGreaterThan(4);
    expect(longestStill()).toBeLessThanOrEqual(5_000);
    await show({ state: { ...idle, glance: "read-2" } });
    expect(look().name).toBe("read");
  });

  test("she waves back when the pointer stays on her", async () => {
    await show({ state: { ...idle, humanActive: true } });
    await pass(300);
    expect(look().name).toBe("stand");
    await pass(300);
    expect(look().name).toBe("wave");
    await pass(2_000);
    expect(look().name).toBe("stand");
  });

  test("nothing moves, and nothing runs, when it must not or cannot be seen", async () => {
    for (const patch of [
      { reducedMotion: true },
      { state: { ...ended, visible: false } },
      { state: { ...ended, enabled: false } },
      { state: { ...ended, appearance: "shiro-sprite" as const } },
    ]) {
      await show(patch);
      expect(look().name).toBe("stand");
      expect(timers.size).toBe(0);
    }
    await show({ reducedMotion: true, cueActive: true });
    expect(["kick", "press", "shoot"]).toContain(look().name);
    expect(timers.size).toBe(0);
  });
});
