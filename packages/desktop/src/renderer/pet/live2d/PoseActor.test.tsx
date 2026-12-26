import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MimiCompanionState } from "../../../shared/mimi-companion";
import { hitsMimiRegion, type MimiPointerRegions } from "../../../shared/mimi-pointer-regions";
import { ensureMiniDom } from "../../test-utils/renderHook";
import { PoseActor } from "./PoseActor";

type Point = { x: number; y: number };

/** Where the character stood when the oscillation was recorded. */
const SIZE = 200;
const ANCHOR = { x: 200, y: 164 };
const HEAD = { x: 278, y: 90 };
const MIDDLE = { x: 270, y: 267 };
const CORNER = { x: 234, y: 90 };
const AWAY = { x: 20, y: 20 };

function props(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function elements(node: unknown): HTMLElement[] {
  const current = node as HTMLElement;
  return [
    ...(current.tagName ? [current] : []),
    ...Array.from(current.childNodes ?? []).flatMap(elements),
  ];
}

let root: Root;
let container: HTMLDivElement;
let restore: Array<() => void>;
let now: number;
let timers: Map<number, { at: number; run: () => void }>;

function replace(object: object, key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { configurable: true, writable: true, value });
  restore.push(() =>
    original ? Object.defineProperty(object, key, original) : Reflect.deleteProperty(object, key),
  );
}

beforeEach(() => {
  ensureMiniDom();
  restore = [];
  now = 0;
  timers = new Map();
  let nextTimer = 0;
  replace(window, "setTimeout", (run: () => void, ms = 0) => {
    timers.set(++nextTimer, { at: now + ms, run });
    return nextTimer;
  });
  replace(window, "clearTimeout", (id: number) => timers.delete(id));
  replace(globalThis, "Image", class {});
  replace(Math, "random", () => 0);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.parentNode?.removeChild(container);
  for (const undo of restore.reverse()) undo();
});

/** The outlines that take the pointer, laid out as the browser would. */
function drawnRegions(): MimiPointerRegions {
  return elements(container)
    .filter((node) => props(node).className === "mimi-pose-hit" && props(node)["data-hit"])
    .map((node) => {
      let box = node.parentNode;
      while (props(box).style?.bottom === undefined) box = box!.parentNode;
      const { left, bottom, width, height } = props(box).style;
      const clip = String(props(node).style.clipPath).slice("polygon(".length, -1);
      return clip.split(", ").flatMap((pair) => {
        const [x, y] = pair.split(" ").map((value) => parseFloat(value) / 100);
        return [ANCHOR.x + left + x! * width, ANCHOR.y + SIZE - bottom - height + y! * height];
      });
    });
}

const pose = () =>
  elements(container)
    .map((node) => props(node)["data-animation"])
    .find(Boolean);

/** The real actor against the Host's rule: outlines are reported every 125 ms,
 * the cursor is sampled every 100 ms and a hit makes a human active. */
function desk(cursor: Point, motion: "light" | "standard" | "rich" = "standard") {
  let humanActive = false;
  let regions: MimiPointerRegions = [];
  const switches: Array<{ at: number; humanActive: boolean }> = [];
  const poses: string[] = [];
  const render = () =>
    act(async () =>
      root.render(
        <PoseActor
          state={
            {
              enabled: true,
              visible: true,
              size: SIZE,
              appearance: "maki-sprite",
              position: ANCHOR,
              windowOrigin: { x: 0, y: 0 },
              activity: { id: "idle", action: "idle", phase: "end", startedAt: 0 },
              preview: false,
              preferences: { highlights: true, motion },
              humanActive,
            } satisfies MimiCompanionState
          }
          reducedMotion={false}
          moving={null}
          cueActive={false}
          onReady={() => {}}
          onError={() => {}}
        />,
      ),
    );
  return {
    switches,
    poses,
    async start() {
      await render();
      const stage = elements(container).find(
        (node) => props(node).className === "mimi-pose-stage",
      )!;
      replace(stage, "getBoundingClientRect", () => ({ left: ANCHOR.x, top: ANCHOR.y }));
      await this.moveTo(cursor);
    },
    async moveTo(point: Point) {
      cursor = point;
      await act(async () => {
        const event = new Event("mousemove");
        Object.assign(event, { clientX: point.x, clientY: point.y });
        window.dispatchEvent(event);
      });
    },
    async run(ms: number) {
      for (const end = now + ms; now < end; ) {
        now += 25;
        const due = [...timers].filter(([, timer]) => timer.at <= now);
        for (const [id, timer] of due) {
          timers.delete(id);
          await act(async () => timer.run());
        }
        if (pose() !== poses.at(-1)) poses.push(pose());
        if (now % 125 === 0) regions = drawnRegions();
        if (now % 100 === 0) {
          const hit = hitsMimiRegion(regions, cursor.x, cursor.y);
          if (hit !== humanActive) {
            humanActive = hit;
            switches.push({ at: now, humanActive });
            await render();
          }
        }
      }
    },
  };
}

describe("at rest", () => {
  test("she changes her pose every few seconds, as often as the setting says", async () => {
    const flourishes: number[] = [];
    for (const motion of ["light", "standard", "rich"] as const) {
      const scene = desk(AWAY, motion);
      await scene.start();
      await scene.run(60_000);
      flourishes.push(scene.poses.filter((name) => name !== "stand").length);
      await act(async () => root.render(null));
    }
    const [light, standard, rich] = flourishes as [number, number, number];
    expect(light).toBeGreaterThanOrEqual(1);
    expect(standard).toBeGreaterThanOrEqual(5);
    expect(light).toBeLessThan(standard);
    expect(standard).toBeLessThan(rich);
  });
});

describe("hovering a character whose reaction has another silhouette", () => {
  test("a cursor resting on the top of her head stays on her", async () => {
    const scene = desk(HEAD);
    await scene.start();
    await scene.run(5_000);
    expect(scene.switches.map((entry) => entry.humanActive)).toEqual([true]);
    // Her reaction is lower than her standing head: it would step off the cursor.
    expect(scene.poses).toEqual(["stand"]);
  });

  test("a cursor resting on her middle gets the reaction once", async () => {
    const scene = desk(MIDDLE);
    await scene.start();
    await scene.run(5_000);
    expect(scene.switches.map((entry) => entry.humanActive)).toEqual([true]);
    expect(scene.poses).toEqual(["stand", "shy"]);
  });

  test("moving from the reaction to her head stands her up without letting go", async () => {
    const scene = desk(MIDDLE);
    await scene.start();
    await scene.run(1_000);
    await scene.moveTo(HEAD);
    await scene.run(3_000);
    expect(scene.switches.map((entry) => entry.humanActive)).toEqual([true]);
    expect(scene.poses).toEqual(["stand", "shy", "stand"]);
  });

  test("an idle flourish due while the cursor rests on her waits until it has left", async () => {
    const scene = desk(HEAD);
    await scene.start();
    // Idle flourishes come after 5 s and are held 3.6 s.
    await scene.run(17_000);
    expect(scene.switches.map((entry) => entry.humanActive)).toEqual([true]);
    expect(scene.poses).toEqual(["stand"]);
  });

  test("leaving her lets go at the next sample", async () => {
    for (const from of [HEAD, MIDDLE]) {
      const scene = desk(from);
      await scene.start();
      await scene.run(1_000);
      expect(scene.switches.at(-1)?.humanActive).toBe(true);
      const left = now;
      await scene.moveTo(AWAY);
      await scene.run(1_000);
      expect(scene.switches.at(-1)?.humanActive).toBe(false);
      expect(scene.switches.at(-1)!.at - left).toBeLessThanOrEqual(100);
      expect(pose()).toBe("stand");
    }
  });

  test("a transparent corner beside her head never takes the pointer", async () => {
    const scene = desk(CORNER);
    await scene.start();
    await scene.run(3_000);
    expect(scene.switches).toEqual([]);
    await scene.moveTo(MIDDLE);
    await scene.run(1_000);
    await scene.moveTo(CORNER);
    await scene.run(1_000);
    expect(scene.switches.map((entry) => entry.humanActive)).toEqual([true, false]);
  });
});
