import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MimiCompanionApi, MimiCompanionState } from "../../../shared/mimi-companion";
import { ensureMiniDom, flushMicrotasks } from "../../test-utils/renderHook";
import { MimiCompanionWindow } from "./MimiCompanionWindow";
import { PoseActor } from "./PoseActor";
import { baseWorkOverlays } from "./WorkStateLayer";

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

let root: Root | undefined;
let container: HTMLDivElement;
let body: HTMLButtonElement;
let hit: Element | null;
let captured: Set<number>;
let interactions: string[];
let moves: Array<{ x: number; y: number }>;
let chats: number;
let receipts: number;
let state: MimiCompanionState;
let receiveState: (state: MimiCompanionState) => void;
let originals: Array<[object, string, PropertyDescriptor | undefined]>;

function replace(object: object, key: string, value: unknown) {
  originals.push([object, key, Object.getOwnPropertyDescriptor(object, key)]);
  Object.defineProperty(object, key, { configurable: true, writable: true, value });
}

beforeEach(() => {
  ensureMiniDom();
  originals = [];
  interactions = [];
  moves = [];
  chats = 0;
  receipts = 0;
  captured = new Set();
  hit = document.body;
  replace(document, "visibilityState", "visible");
  replace(document, "hidden", false);
  replace(document, "elementFromPoint", () => hit);
  replace(window, "matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  replace(globalThis, "Image", class {});
  state = {
    enabled: true,
    visible: true,
    size: 200,
    appearance: "mimi-sprite",
    position: { x: 400, y: 200 },
    windowOrigin: { x: 0, y: 0 },
    activity: { id: "idle", action: "idle", phase: "end", startedAt: 0 },
    preview: false,
  };
  const api: MimiCompanionApi = {
    getState: async () => state,
    onState: (listener) => {
      receiveState = listener;
      return () => {};
    },
    ready() {},
    targetPainted() {},
    interaction: (phase) => interactions.push(phase),
    inputReceived: () => {
      receipts += 1;
    },
    move: (position) => moves.push(position),
    openChat: async () => {
      chats += 1;
    },
    openActivity: async () => {},
    handoff: async () => {},
    resumeFollowing() {},
    presence() {},
    resize() {},
    stopComputer() {},
    resumeComputer() {},
  };
  replace(window, "mimiCompanion", api);
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  if (container?.parentNode) container.parentNode.removeChild(container);
  for (const [object, key, original] of originals.reverse()) {
    if (original) Object.defineProperty(object, key, original);
    else Reflect.deleteProperty(object, key);
  }
});

async function mount() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<MimiCompanionWindow />);
    await flushMicrotasks();
  });
  body = elements(container).find(
    (node) => props(node).className === "mimi-companion__body",
  ) as HTMLButtonElement;
  expect(body).toBeDefined();
  replace(body, "getBoundingClientRect", () => ({
    x: 400,
    y: 200,
    left: 400,
    top: 200,
    right: 540,
    bottom: 400,
    width: 140,
    height: 200,
  }));
  replace(body, "setPointerCapture", (id: number) => captured.add(id));
  replace(body, "hasPointerCapture", (id: number) => captured.has(id));
  replace(body, "releasePointerCapture", (id: number) => captured.delete(id));
  replace(body, "matches", () => hit === body || body.contains(hit));
  // The mini DOM has tag-name-only closest(); model the interactive CSS target.
  replace(body, "closest", (selector: string) =>
    selector.includes(".mimi-companion__body") ? body : null,
  );
  hit = body;
  interactions.length = 0;
}

async function pointer(handler: string, extras: Record<string, unknown> = {}) {
  await act(async () => {
    props(body)[handler]({
      pointerId: 1,
      button: 0,
      buttons: 1,
      clientX: 420,
      clientY: 220,
      screenX: 420,
      screenY: 220,
      currentTarget: body,
      target: body,
      preventDefault() {},
      ...extras,
    });
  });
}

async function mouseMove(buttons = 0) {
  await act(async () => {
    const event = new Event("mousemove");
    Object.assign(event, { buttons, clientX: 20, clientY: 20, target: hit });
    window.dispatchEvent(event);
  });
}

async function drag() {
  await pointer("onPointerEnter");
  await pointer("onPointerDown");
  await pointer("onPointerMove", { screenX: 500, clientX: 500 });
  expect(moves).toHaveLength(1);
  expect(captured.has(1)).toBe(true);
}

function isHeld() {
  return elements(container).some((node) =>
    String(props(node).className).includes("mimi-companion--held"),
  );
}

describe("moving pet mouse release", () => {
  test("tells the host that pointer input arrives, at most every 500 ms", async () => {
    let now = 10_000;
    replace(performance, "now", () => now);
    await mount();
    const move = () => window.dispatchEvent(new Event("pointermove"));
    move();
    move();
    expect(receipts).toBe(1);
    now += 500;
    move();
    expect(receipts).toBe(2);
    await act(async () => root?.unmount());
    root = undefined;
    now += 500;
    move();
    expect(receipts).toBe(2);
  });

  test("the animation keeps the dropped position until the next computer action", async () => {
    let frame: FrameRequestCallback;
    replace(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    replace(globalThis, "cancelAnimationFrame", () => {});
    const tick = () => act(async () => frame(performance.now()));

    await mount();
    await tick();
    await drag();
    await act(async () => receiveState({ ...state, position: moves[0]!, pinned: true }));
    const character = body.parentNode as HTMLElement;
    expect(character.style.transform).toBe("translate3d(480px, 200px, 0)");

    await pointer("onPointerUp", { buttons: 0 });
    expect(character.style.transform).toBe("translate3d(480px, 200px, 0)");
    await tick();
    expect(character.style.transform).toBe("translate3d(480px, 200px, 0)");

    await act(async () =>
      receiveState({
        ...state,
        position: { x: 250, y: 100 },
        pinned: false,
        activity: { id: "click", action: "click", phase: "start", startedAt: 0 },
      }),
    );
    await tick();
    expect(character.style.transform).toBe("translate3d(250px, 100px, 0)");
  });

  test("a captured drop outside the body immediately restores click-through", async () => {
    await mount();
    await drag();
    hit = document.body;
    await pointer("onPointerUp", { buttons: 0, clientX: 20, clientY: 20 });
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
    expect(isHeld()).toBe(false);
    expect(captured.size).toBe(0);
    expect(chats).toBe(0);
  });

  test("movement outside recovers a missing pointerleave after drop without repeated IPC", async () => {
    await mount();
    await drag();
    await pointer("onPointerUp", { buttons: 0 });
    hit = document.body;
    await mouseMove();
    expect(interactions.at(-1)).toBe("leave");
    const count = interactions.length;
    await mouseMove();
    expect(interactions).toHaveLength(count);
    expect(chats).toBe(0);
  });

  test("released buttons recover a missing pointerup and cannot move the pet again", async () => {
    await mount();
    await drag();
    hit = document.body;
    await mouseMove();
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
    expect(isHeld()).toBe(false);
    expect(captured.size).toBe(0);
    await pointer("onPointerMove", { buttons: 0, screenX: 800 });
    expect(moves).toHaveLength(1);
    expect(chats).toBe(0);
  });

  test("a captured pointer move with released buttons cancels before moving", async () => {
    await mount();
    await drag();
    await pointer("onPointerMove", { buttons: 0, screenX: 800 });
    expect(moves).toHaveLength(1);
    expect(isHeld()).toBe(false);
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
    expect(chats).toBe(0);
  });

  test("held buttons keep an active drag captured outside the body", async () => {
    await mount();
    await drag();
    hit = document.body;
    const count = interactions.length;
    await mouseMove(1);
    expect(interactions).toHaveLength(count);
    expect(isHeld()).toBe(true);
    expect(captured.has(1)).toBe(true);
    const character = elements(container).find((node) =>
      String(props(node).className).includes("mimi-companion--held"),
    );
    expect(props(character).style.transition).toBe("none");
  });

  for (const interruption of ["blur", "hidden"] as const) {
    test(`${interruption} cancels the gesture and restores click-through`, async () => {
      await mount();
      await drag();
      await act(async () => {
        if (interruption === "blur") window.dispatchEvent(new Event("blur"));
        else {
          replace(document, "visibilityState", "hidden");
          replace(document, "hidden", true);
          document.dispatchEvent(new Event("visibilitychange"));
        }
      });
      expect(interactions.slice(-2)).toEqual(["end", "leave"]);
      expect(isHeld()).toBe(false);
      expect(captured.size).toBe(0);
      expect(chats).toBe(0);
    });
  }

  test("cancel and lost capture finish once without opening chat", async () => {
    await mount();
    await pointer("onPointerDown");
    await pointer("onPointerCancel", { buttons: 0 });
    const count = interactions.length;
    await pointer("onLostPointerCapture", { buttons: 0 });
    expect(interactions).toHaveLength(count);
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
    expect(captured.size).toBe(0);
    expect(chats).toBe(0);
  });

  test("withdrawing the presence releases the gesture before the renderer is hidden", async () => {
    await mount();
    await drag();
    await act(async () => receiveState({ ...state, visible: false }));
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
    expect(isHeld()).toBe(false);
    expect(captured.size).toBe(0);
  });

  test("losing focus closes a menu and releases its native interaction hold", async () => {
    await mount();
    await pointer("onContextMenu");
    expect(props(body)["aria-expanded"]).toBe(true);
    await act(async () => window.dispatchEvent(new Event("blur")));
    expect(props(body)["aria-expanded"]).toBe(false);
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
  });

  for (const control of ["badge", "handoff"] as const) {
    test(`${control} stays clickable while the pointer is over its content`, async () => {
      state = {
        ...state,
        ...(control === "badge"
          ? { attention: { running: 1, needsAction: 1, unread: 0 } }
          : { handoff: { app: "Example" } }),
      };
      await mount();
      const className = `mimi-companion__${control}`;
      const target = elements(container).find((node) => props(node).className === className)!;
      hit = control === "handoff" ? target.children[0] : target;
      replace(hit, "closest", (selector: string) =>
        selector.includes(`.${className}`) ? target : null,
      );
      await act(async () => props(target).onPointerEnter());
      const count = interactions.length;
      await mouseMove();
      expect(interactions).toHaveLength(count);
      expect(interactions.at(-1)).toBe("hover");
      hit = document.body;
      await mouseMove();
      expect(interactions.at(-1)).toBe("leave");
    });
  }

  test("outside movement keeps an open menu interactive until explicit dismissal", async () => {
    await mount();
    await pointer("onContextMenu");
    const count = interactions.length;
    hit = document.body;
    await mouseMove();
    expect(interactions).toHaveLength(count);
    expect(props(body)["aria-expanded"]).toBe(true);
    await act(async () => {
      const event = new Event("keydown");
      Object.assign(event, { key: "Escape" });
      window.dispatchEvent(event);
    });
    expect(props(body)["aria-expanded"]).toBe(false);
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
  });

  test("unmount releases pointer capture and removes global recovery listeners", async () => {
    await mount();
    await drag();
    await act(async () => root!.unmount());
    root = undefined;
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
    expect(captured.size).toBe(0);
    const count = interactions.length;
    await mouseMove();
    await act(async () => window.dispatchEvent(new Event("blur")));
    expect(interactions).toHaveLength(count);
  });

  test("an ordinary body tap still opens chat", async () => {
    await mount();
    await pointer("onPointerDown");
    await pointer("onPointerUp", { buttons: 0 });
    expect(chats).toBe(1);
    expect(captured.size).toBe(0);
    expect(interactions).toContain("end");
  });
});

describe("pointer on the character", () => {
  test("a tap that opens the chat keeps her clickable while the pointer rests on her", async () => {
    await mount();
    await pointer("onPointerDown");
    await pointer("onPointerUp", { buttons: 0 });
    await act(async () => flushMicrotasks());
    expect(chats).toBe(1);
    // Opening the chat makes her window click-through again; without a fresh
    // hover the next click on the same spot would land on the app below.
    expect(interactions.slice(-2)).toEqual(["end", "hover"]);
  });

  test("a tap that ends off her does not claim the mouse again", async () => {
    await mount();
    await pointer("onPointerDown");
    hit = document.body;
    await pointer("onPointerUp", { buttons: 0 });
    await act(async () => flushMicrotasks());
    expect(chats).toBe(1);
    expect(interactions.slice(-2)).toEqual(["end", "leave"]);
  });

  test("hovering lights up her outline until the pointer leaves", async () => {
    await mount();
    const lit = () =>
      elements(container).some((node) =>
        String(props(node).className).includes("mimi-companion--hover"),
      );
    expect(lit()).toBe(false);
    await pointer("onPointerEnter");
    expect(lit()).toBe(true);
    hit = document.body;
    await pointer("onPointerLeave");
    expect(lit()).toBe(false);
  });

  test("a key-pose character takes the pointer by her outline, except mid-strike", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const show = async (cueActive: boolean, activity: MimiCompanionState["activity"]) => {
      await act(async () => {
        root!.render(
          <PoseActor
            state={{ ...state, appearance: "maki-sprite", activity }}
            reducedMotion
            moving={null}
            cueActive={cueActive}
            onReady={() => {}}
            onError={() => {}}
          />,
        );
        await flushMicrotasks();
      });
      const outline = elements(container).find((node) => props(node).className === "mimi-pose-hit");
      const poseBody = elements(container).find((node) =>
        String(props(node).className).startsWith("mimi-pose-body"),
      );
      expect(outline).toBeDefined();
      const image = elements(container).find((node) => props(node).className === "mimi-pose");
      expect(image?.parentNode).toBe(outline?.parentNode);
      // The image rectangle itself never takes the pointer once there is an outline.
      expect(props(poseBody)["data-hit"]).toBeUndefined();
      expect(props(outline).style.clipPath).toStartWith("polygon(");
      return props(outline)["data-hit"];
    };
    expect(await show(false, { id: "idle", action: "idle", phase: "end", startedAt: 0 })).toBe(
      true,
    );
    // Working: her head stays clickable, so the pointer can reach her from above.
    expect(await show(true, { id: "r:1", action: "type", phase: "start", startedAt: 1 })).toBe(
      true,
    );
    // Striking a control: the pose sits on that control and must not take its click.
    expect(
      await show(true, { id: "r:2", action: "click", phase: "start", startedAt: 2 }),
    ).toBeUndefined();
  });
});

describe("work state overlays", () => {
  const label = (key: string) => key;
  const win = { x: 10, y: 20, width: 400, height: 300 };
  const field = { x: 50, y: 60, width: 120, height: 24 };
  const base = {
    visible: true,
    target: { x: 60, y: 70 },
    stage: { window: win, element: field },
    activity: { id: "a1", action: "type", phase: "start", startedAt: 0 },
  } as const;
  const kinds = (state: Parameters<typeof baseWorkOverlays>[0], highlights?: boolean) =>
    baseWorkOverlays(state, label, { highlights }).map((overlay) => overlay.kind);

  test("typing highlights only the field across consecutive actions", () => {
    const overlays = baseWorkOverlays(base, label);
    expect(overlays.map((o) => o.kind)).toEqual(["lock-on", "focus-glow"]);
    expect(overlays[0]!.rect).toEqual(field);
  });

  test("a click ripples at the target; element effects end with the operation", () => {
    const click = { ...base, activity: { ...base.activity, action: "click" } } as const;
    expect(kinds(click)).toEqual(["lock-on", "ripple"]);
    expect(kinds({ ...click, activity: { ...click.activity, phase: "end" } })).toEqual([]);
  });

  test("waiting for the user keeps only the amber outline and its pill", () => {
    const overlays = baseWorkOverlays({ ...base, work: { held: true } }, label);
    expect(overlays.map((o) => [o.kind, o.tone])).toEqual([
      ["outline", "wait"],
      ["pill", "wait"],
    ]);
  });

  test("a window out of sight shows only the background card", () => {
    expect(kinds({ ...base, work: { visibility: "hidden" } })).toEqual(["card"]);
    expect(baseWorkOverlays({ ...base, work: { visibility: "closed" } }, label)[0]!.text).toBe(
      "background",
    );
  });

  test("idle and highlights-off draw nothing", () => {
    const idle = { ...base, activity: { ...base.activity, action: "idle", phase: "end" } } as const;
    expect(kinds(idle)).toEqual([]);
    expect(kinds(base, false)).toEqual([]);
  });
});

test("a covered edit resumes its keyboard only while the same edit is active", async () => {
  await mount();
  const edit: MimiCompanionState = {
    ...state,
    activity: { id: "edit", action: "type", phase: "start", startedAt: Date.now() },
  };
  const covered: MimiCompanionState = { ...edit, work: { visibility: "hidden" } };
  const hasKeyboard = () =>
    elements(container).some((node) => props(node).className?.startsWith("mimi-keyboard"));

  await act(async () => receiveState(edit));
  expect(hasKeyboard()).toBe(true);
  await act(async () => receiveState(covered));
  expect(hasKeyboard()).toBe(false);
  await act(async () => receiveState(edit));
  expect(hasKeyboard()).toBe(true);

  await act(async () => receiveState(covered));
  await act(async () => receiveState({ ...edit, activity: { ...edit.activity, phase: "end" } }));
  expect(hasKeyboard()).toBe(false);
  await act(async () => receiveState({ ...edit, activity: { ...edit.activity, id: "next-edit" } }));
  expect(hasKeyboard()).toBe(true);
});

test.each([
  ["type", false],
  ["type", true],
  ["click", false],
  ["click", true],
] as const)("a %s cue only lingers after success (failed: %s)", async (action, failed) => {
  await mount();
  const input: MimiCompanionState = {
    ...state,
    activity: { id: "input", action, phase: "start", startedAt: Date.now() },
  };
  const cueShown = () => elements(container).some((node) => props(node)["data-action"] === action);
  await act(async () => receiveState(input));
  expect(cueShown()).toBe(true);
  await act(async () =>
    receiveState({
      ...input,
      activity: { ...input.activity, phase: "end", ...(failed ? { failed: true } : {}) },
    }),
  );
  expect(cueShown()).toBe(!failed);
});

test("a scroll without a target shows its direction on the character", async () => {
  await mount();
  const scrolling: MimiCompanionState = {
    ...state,
    appearance: "maki-sprite",
    activity: {
      id: "wheel",
      action: "scroll",
      scrollDirection: "up",
      phase: "start",
      startedAt: Date.now(),
    },
  };
  const badge = () => elements(container).find((node) => props(node).role === "status");
  const marker = () =>
    elements(container).some((node) => props(node).className === "mimi-target mimi-target--scroll");
  await act(async () => receiveState(scrolling));
  expect(props(badge())["data-scroll-direction"]).toBe("up");

  const targeted = { ...scrolling, target: { x: 200, y: 300 } };
  await act(async () => receiveState(targeted));
  expect(props(badge())["data-scroll-direction"]).toBeUndefined();
  expect(marker()).toBe(true);

  await act(async () => receiveState({ ...targeted, preferences: { highlights: false } }));
  expect(props(badge())["data-scroll-direction"]).toBeUndefined();
  expect(marker()).toBe(false);
  expect(elements(container).some((node) => props(node)["data-action"] === "scroll")).toBe(true);

  await act(async () => receiveState(targeted));
  expect(marker()).toBe(true);
});

test("stopping control clears the gesture before the tool finishes", async () => {
  await mount();
  const edit: MimiCompanionState = {
    ...state,
    activity: { id: "edit", action: "type", phase: "start", startedAt: Date.now() },
  };
  const hasKeyboard = () =>
    elements(container).some((node) => props(node).className?.startsWith("mimi-keyboard"));

  await act(async () => receiveState(edit));
  expect(hasKeyboard()).toBe(true);
  await act(async () =>
    receiveState({ ...edit, control: { stopped: true, foregroundHeld: false, userActive: false } }),
  );
  const status = elements(container).find((node) => props(node).role === "status");
  expect(props(status)["data-notice"]).toBe("true");
  expect(hasKeyboard()).toBe(false);

  await act(async () => receiveState(edit));
  expect(hasKeyboard()).toBe(false);
  await act(async () => receiveState({ ...edit, activity: { ...edit.activity, id: "next-edit" } }));
  expect(hasKeyboard()).toBe(true);
});

describe("motion loop in a half-browser environment", () => {
  test("frames without cancelAnimationFrame never start the engine loop", async () => {
    const { useCompanionMotion } = await import("./useCompanionMotion");
    expect(typeof useCompanionMotion).toBe("function");
    const g = globalThis as { requestAnimationFrame?: unknown; cancelAnimationFrame?: unknown };
    const saved = g.requestAnimationFrame;
    g.requestAnimationFrame = () => 1;
    const hadCancel = "cancelAnimationFrame" in g;
    const savedCancel = g.cancelAnimationFrame;
    delete g.cancelAnimationFrame;
    try {
      // Mounting and unmounting must not throw when only one of the pair exists.
      const host = document.createElement("div");
      const root = createRoot(host);
      function Probe() {
        const ref = React.useRef<HTMLDivElement>(null);
        useCompanionMotion({
          state: null,
          visible: false,
          humanActive: false,
          reducedMotion: false,
          dragging: false,
          root: ref,
          lock: ref,
          pose: ref,
          effects: ref,
        });
        return null;
      }
      await act(async () => root.render(<Probe />));
      await act(async () => root.unmount());
    } finally {
      g.requestAnimationFrame = saved;
      if (hadCancel) g.cancelAnimationFrame = savedCancel;
    }
  });
});

function frameClock(reducedMotion = false) {
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  let now = 0;
  const painted: string[] = [];
  replace(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  replace(globalThis, "cancelAnimationFrame", (id: number) => frames.delete(id));
  replace(performance, "now", () => now);
  replace(window, "setInterval", setInterval);
  replace(window, "clearInterval", clearInterval);
  replace(window, "matchMedia", () => ({
    matches: reducedMotion,
    addEventListener() {},
    removeEventListener() {},
  }));
  replace(window.mimiCompanion, "targetPainted", (id: string) => painted.push(id));
  const step = () =>
    act(async () => {
      now += 1000 / 60;
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((callback) => callback(now));
    });
  return { step, painted, frames };
}

test.each([
  ["click", undefined, true],
  ["type", true, true],
  ["type", undefined, false],
] as const)(
  "a painted outline for %s (valueWrite %s) releases input early: %s",
  async (action, valueWrite, early) => {
    const { step, painted } = frameClock();
    await mount();
    const input: MimiCompanionState = {
      ...state,
      position: { x: 980, y: 210 },
      target: { x: 1110, y: 280 },
      stage: { element: { x: 1080, y: 265, width: 60, height: 30 } },
      activity: { id: "known-target", action, valueWrite, phase: "start", startedAt: Date.now() },
    };
    await act(async () => receiveState(input));
    await step();
    expect(painted).toEqual([]);
    await step();
    expect(painted).toEqual(early ? ["known-target"] : []);
    const character = elements(container).find((node) => props(node)["data-segment"] === "travel");
    expect(character).toBeDefined();
    expect(props(character)["data-gesture-id"]).toBeUndefined();
    await step();
    expect(painted).toEqual(early ? ["known-target"] : []);
  },
);

test("a moving field must paint at its new location before a whole-value write is released", async () => {
  const { step, painted } = frameClock();
  await mount();
  const input: MimiCompanionState = {
    ...state,
    position: { x: 980, y: 210 },
    target: { x: 1110, y: 280 },
    stage: { element: { x: 1080, y: 265, width: 60, height: 30 } },
    activity: {
      id: "moving-field",
      action: "type",
      valueWrite: true,
      phase: "start",
      startedAt: Date.now(),
    },
  };
  await act(async () => receiveState(input));
  await step();
  const moved = {
    ...input,
    target: { x: 1010, y: 280 },
    stage: { element: { x: 980, y: 265, width: 60, height: 30 } },
  };
  await act(async () => receiveState(moved));
  await step();
  expect(painted).toEqual([]);
  // An incidental host update with identical coordinates does not restart the wait.
  await act(async () =>
    receiveState({
      ...moved,
      target: { ...moved.target },
      stage: { element: { ...moved.stage.element } },
    }),
  );
  await step();
  expect(painted).toEqual(["moving-field"]);
});

test.each([
  ["type", true],
  ["type", false],
  ["scroll", true],
  ["scroll", false],
  ["drag", true],
  ["drag", false],
] as const)(
  "reduced motion parks a static %s and wakes on the next cue (highlights: %s)",
  async (action, highlights) => {
    const { step, painted, frames } = frameClock(true);
    await mount();
    const input: MimiCompanionState = {
      ...state,
      target: { x: 100, y: 120 },
      stage: { element: { x: 90, y: 110, width: 20, height: 20 } },
      preferences: { ...state.preferences, highlights },
      activity: { id: "static", action, phase: "start", startedAt: Date.now() },
    };
    await act(async () => receiveState(input));
    for (let i = 0; i < 120 && frames.size; i++) await step();
    expect(frames.size).toBe(0);
    expect(painted).toEqual(highlights ? ["static"] : []);
    painted.length = 0;
    await act(async () =>
      receiveState({
        ...input,
        preferences: { ...input.preferences, highlights: true },
        activity: { ...input.activity, id: "next", action: "click" },
      }),
    );
    expect(frames.size).toBeGreaterThan(0);
    await step();
    await step();
    expect(painted).toEqual(["next"]);
  },
);
