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
  const win = { x: 10, y: 20, width: 400, height: 300 };
  const field = { x: 50, y: 60, width: 120, height: 24 };
  const base = {
    visible: true,
    target: { x: 60, y: 70 },
    stage: { window: win, element: field },
    activity: { id: "a1", action: "type", phase: "start", startedAt: 0 },
  } as const;
  const kinds = (state: Parameters<typeof baseWorkOverlays>[0], highlights?: boolean) =>
    baseWorkOverlays(state, "waiting", { highlights }).map((overlay) => overlay.kind);

  test("typing highlights only the field across consecutive actions", () => {
    const overlays = baseWorkOverlays(base, "waiting");
    expect(overlays.map((o) => o.kind)).toEqual(["lock-on", "focus-glow"]);
    expect(overlays[0]!.rect).toEqual(field);
  });

  test("a click ripples at the target; element effects end with the operation", () => {
    const click = { ...base, activity: { ...base.activity, action: "click" } } as const;
    expect(kinds(click)).toEqual(["lock-on", "ripple"]);
    expect(kinds({ ...click, activity: { ...click.activity, phase: "end" } })).toEqual([]);
  });

  test("waiting for the user keeps only the amber outline and its pill", () => {
    const overlays = baseWorkOverlays({ ...base, work: { held: true } }, "waiting");
    expect(overlays.map((o) => [o.kind, o.tone, o.text])).toEqual([
      ["outline", "wait", undefined],
      ["pill", "wait", "waiting"],
    ]);
  });

  test("nothing is drawn on whatever is in front of a window out of sight", () => {
    expect(kinds({ ...base, work: { visibility: "hidden" } })).toEqual([]);
    expect(kinds({ ...base, work: { visibility: "closed" } })).toEqual([]);
  });

  test("idle and highlights-off draw nothing", () => {
    const idle = { ...base, activity: { ...base.activity, action: "idle", phase: "end" } } as const;
    expect(kinds(idle)).toEqual([]);
    expect(kinds(base, false)).toEqual([]);
  });
});

test("a gesture that stopped for the user resumes only while its operation is active", async () => {
  await mount();
  const edit: MimiCompanionState = {
    ...state,
    activity: { id: "edit", action: "type", phase: "start", startedAt: Date.now() },
  };
  const waiting: MimiCompanionState = { ...edit, work: { held: true } };
  const hasKeyboard = () =>
    elements(container).some((node) => props(node).className?.startsWith("mimi-keyboard"));

  await act(async () => receiveState(edit));
  expect(hasKeyboard()).toBe(true);
  await act(async () => receiveState(waiting));
  expect(hasKeyboard()).toBe(false);
  await act(async () => receiveState(edit));
  expect(hasKeyboard()).toBe(true);

  await act(async () => receiveState(waiting));
  await act(async () => receiveState({ ...edit, activity: { ...edit.activity, phase: "end" } }));
  expect(hasKeyboard()).toBe(false);
  await act(async () => receiveState({ ...edit, activity: { ...edit.activity, id: "next-edit" } }));
  expect(hasKeyboard()).toBe(true);
});

describe("work behind another window", () => {
  const behind = (
    id: string,
    action: MimiCompanionState["activity"]["action"],
    visibility: "hidden" | "closed" = "hidden",
  ): MimiCompanionState => ({
    ...state,
    appearance: "ikun-sprite",
    activity: { id, action, phase: "start", startedAt: Date.now() },
    work: { visibility },
  });
  const shownBy = async (next: MimiCompanionState, shown: string[], pass: (ms: number) => void) => {
    shown.length = 0;
    await act(async () => receiveState(next));
    await pass(400);
    return new Set(shown);
  };

  test("she does every step of it where she stands", async () => {
    const { pass, shown, at, painted } = stageClock();
    await mount();
    const clicks = await shownBy(behind("batch", "click"), shown, pass);
    expect([...clicks].some((name) => ["kick", "press", "shoot"].includes(name))).toBe(true);
    expect(await shownBy(behind("batch#1", "type"), shown, pass)).toContain("typing");
    expect(await shownBy(behind("batch#2", "scroll"), shown, pass)).toContain("balance");
    expect(at()).toEqual(state.position);
    // Nothing is pointed out on the window in front, and no input waits for her.
    const names = elements(container).map((node) => props(node).className ?? "");
    expect(names.filter((name) => /mimi-target|lock-on|ripple/.test(name))).toEqual([]);
    expect(painted).toEqual([]);
    // She says it once, herself.
    const notices = elements(container).filter((node) => props(node)["data-notice"] === "true");
    expect(notices.length).toBe(1);
    expect(names.filter((name) => name.startsWith("mimi-work"))).toEqual([]);
  });

  test("each step gets its share of the batch's time, though she has no way to go", async () => {
    const { pass, shown } = stageClock();
    await mount();
    const step = behind("batch#1", "click");
    const tempo = { arriveMs: 120, contactMs: 100, performMs: 180 };
    await act(async () => receiveState({ ...step, activity: { ...step.activity, tempo } }));
    await pass(250);
    const press = ["kick", "press", "shoot"];
    expect(press).toContain(shown.at(-1)!);
    await pass(80);
    expect(press).not.toContain(shown.at(-1)!);
  });

  test("covered on her way, she runs on to where she was going", async () => {
    const { pass, shown, at } = stageClock();
    await mount();
    const step = { ...acrossTheWindow("batch", "click"), appearance: "ikun-sprite" as const };
    await act(async () => receiveState(step));
    await pass(130);
    shown.length = 0;
    const { target: _, stage: __, ...covered } = step;
    await act(async () => receiveState({ ...covered, work: { visibility: "hidden" } }));
    const strides: number[] = [];
    for (let i = 0; i < 6; i++) {
      const { x } = at();
      await pass(16);
      strides.push(at().x - x);
    }
    expect(Math.min(...strides)).toBeGreaterThan(4);
    expect(shown.filter((name) => name !== "run-right" && name !== "leap")).toEqual([]);
    await pass(700);
    expect(at()).toEqual(step.position);
  });

  test("when it is back in sight she runs to the control and works there", async () => {
    const { pass, shown, at } = stageClock();
    await mount();
    expect(await shownBy(behind("batch#1", "type"), shown, pass)).toContain("typing");
    const step = { ...acrossTheWindow("batch#1", "type"), appearance: "ikun-sprite" as const };
    shown.length = 0;
    await act(async () => receiveState(step));
    await pass(120);
    expect(["run-right", "leap"]).toContain(shown.at(-1)!);
    await pass(600);
    expect(shown.at(-1)).toBe("typing");
    expect(at()).toEqual(step.position);
  });

  test("she stops when the window is gone", async () => {
    const { pass, shown } = stageClock();
    await mount();
    expect(await shownBy(behind("batch", "type", "closed"), shown, pass)).not.toContain("typing");
  });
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

/** Frames, timers and the clock move together. */
function stageClock() {
  const { step, painted } = frameClock();
  // The mini DOM lacks the two members the drawn effects need.
  const create = document.createElement.bind(document);
  replace(document, "createElement", (tag: string) => {
    const node = create(tag);
    replace(node, "dataset", {});
    replace(node, "remove", () => node.parentNode?.removeChild(node));
    return node;
  });
  let id = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  replace(window, "setTimeout", (run: () => void, ms = 0) => {
    timers.set(++id, { at: performance.now() + ms, run });
    return id;
  });
  replace(window, "clearTimeout", (timer: number) => timers.delete(timer));
  const sprite = () =>
    elements(container).find((node) => props(node).className === "mimi-companion__sprite");
  const shown: string[] = [];
  const pass = async (ms: number) => {
    const end = performance.now() + ms;
    while (performance.now() < end) {
      await step();
      for (const [timer, { at, run }] of [...timers])
        if (at <= performance.now() && timers.delete(timer)) await act(async () => run());
      shown.push(props(sprite())["data-animation"]);
    }
  };
  const at = () => {
    const character = elements(container).find((node) => props(node)["data-segment"])!;
    const match = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(character.style.transform)!;
    return { x: Number(match[1]), y: Number(match[2]) };
  };
  const balls = () => elements(container).filter((node) => node.className === "mimi-ball");
  return { pass, painted, shown, at, balls };
}

/** A control across the window from where she stands. */
const acrossTheWindow = (id: string, action: "click" | "type" | "key"): MimiCompanionState => ({
  ...state,
  position: { x: 780, y: 210 },
  target: { x: 910, y: 280 },
  stage: { element: { x: 880, y: 265, width: 60, height: 30 } },
  activity: { id, action, phase: "start", startedAt: Date.now() },
});
const onStage = () =>
  elements(container).find((node) => props(node)["data-segment"] !== undefined)!;

test.each(["click", "type", "key"] as const)(
  "the input of a %s waits until she is there to do it",
  async (action) => {
    const { pass, painted, at } = stageClock();
    await mount();
    const input = acrossTheWindow("known-target", action);
    await act(async () => receiveState(input));
    await pass(200);
    expect(painted).toEqual([]);
    expect(props(onStage())["data-segment"]).toBe("travel");
    // She hurries, for the model is waiting too.
    await pass(350);
    expect(painted).toEqual(["known-target"]);
    expect(props(onStage())["data-gesture-id"]).toBe("known-target");
    expect(Math.abs(at().x - input.position.x)).toBeLessThan(9);
  },
);

test("a field that moves takes her along before its input is released", async () => {
  const { pass, painted, at } = stageClock();
  await mount();
  const input = acrossTheWindow("moving-field", "type");
  await act(async () => receiveState(input));
  await pass(130);
  const moved = {
    ...input,
    position: { x: 380, y: 210 },
    target: { x: 510, y: 280 },
    stage: { element: { x: 480, y: 265, width: 60, height: 30 } },
  };
  await act(async () => receiveState(moved));
  await pass(130);
  expect(painted).toEqual([]);
  // An incidental host update with identical coordinates does not restart the wait.
  await act(async () => receiveState({ ...moved, target: { ...moved.target } }));
  await pass(600);
  expect(painted).toEqual(["moving-field"]);
  expect(Math.abs(at().x - moved.position.x)).toBeLessThan(9);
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
    for (let i = 0; i < 6 && !painted.length; i++) await step();
    expect(painted).toEqual(["next"]);
  },
);

test("the keyboard is added only for a character whose own typing has none", async () => {
  await mount();
  const keyboards = async (appearance: MimiCompanionState["appearance"]) => {
    const activity = { id: appearance, action: "type", phase: "start", startedAt: Date.now() };
    await act(async () => receiveState({ ...state, appearance, activity } as MimiCompanionState));
    return elements(container).filter((node) => props(node).className === "mimi-keyboard").length;
  };
  expect(await keyboards("mimi-sprite")).toBe(1);
  expect(await keyboards("maki-sprite")).toBe(1);
  expect(await keyboards("ikun-sprite")).toBe(0);
});

test("a pose is decoded before its first appearance, and may fail to be", async () => {
  const decoded: string[] = [];
  class Picture {
    src = "";
    onload?: () => void;
    decode() {
      decoded.push(this.src);
      return Promise.reject(new Error("no memory"));
    }
  }
  const pictures: Picture[] = [];
  replace(globalThis, "Image", function () {
    const picture = new Picture();
    pictures.push(picture);
    return picture;
  });
  let ready = 0;
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <PoseActor
        state={{ ...state, appearance: "maki-sprite" }}
        reducedMotion={false}
        moving={null}
        cueActive={false}
        onReady={() => ready++}
        onError={() => {}}
      />,
    ),
  );
  expect(pictures.length).toBeGreaterThan(5);
  expect(decoded).toEqual([]);
  await act(async () => {
    for (const picture of pictures) picture.onload?.();
    await flushMicrotasks();
  });
  expect(decoded).toEqual(pictures.map(({ src }) => src));
  expect(ready).toBe(1);
});

describe("a batch on stage", () => {
  const batchStep = (
    id: string,
    x: number,
    tempo: NonNullable<MimiCompanionState["activity"]["tempo"]>,
    action: MimiCompanionState["activity"]["action"] = "click",
  ): MimiCompanionState => ({
    ...state,
    appearance: "ikun-sprite",
    position: { x, y: 300 },
    target: { x: x + 164, y: 460 },
    element: action === "type" ? "text" : "button",
    stage: { element: { x: x + 140, y: 445, width: 96, height: 30 } },
    activity: { id, action, tempo, phase: "start", startedAt: Date.now() },
  });
  const runs = (shown: string[]) => shown.filter((name, index) => name !== shown[index - 1]);
  const GESTURES = ["kick", "press", "shoot"];
  const TRIPS = ["run-left", "run-right", "leap"];

  test("she goes to every step, acts on it, and never stands still in between", async () => {
    const { pass, shown, at } = stageClock();
    await mount();
    await act(async () => receiveState(batchStep("op", 200, { contactMs: 95, performMs: 225 })));
    await pass(330);
    expect(at().x).toBeCloseTo(200, 0);
    const pace = { arriveMs: 200, contactMs: 200, performMs: 330 };
    await act(async () => receiveState(batchStep("op#1", 520, pace)));
    await pass(530);
    expect(at().x).toBeCloseTo(520, 0);
    await act(async () => receiveState(batchStep("op#2", 200, pace)));
    await pass(530);
    await act(async () =>
      receiveState(batchStep("op#3", 500, { arriveMs: 200, contactMs: 95 }, "type")),
    );
    await pass(900);
    const acts = runs(shown);
    const gestures = acts.filter((name) => GESTURES.includes(name));
    expect(gestures).toHaveLength(3);
    expect(gestures[0]).not.toBe(gestures[1]);
    expect(gestures[1]).not.toBe(gestures[2]);
    expect(acts.filter((name) => TRIPS.includes(name)).length).toBeGreaterThanOrEqual(4);
    expect(acts.at(-1)).toBe("typing");
    // From the first step on, every frame belongs to a trip or a gesture.
    const first = shown.findIndex((name) => TRIPS.includes(name));
    const between = shown.slice(first).filter((name) => ["stand", "look"].includes(name));
    expect(between.length / shown.length).toBeLessThan(0.05);
  });

  test("straight up or down she keeps facing the control", async () => {
    const { pass, shown } = stageClock();
    await mount();
    const facing = () =>
      /scale\((-?)/.exec(
        props(elements(container).find((node) => props(node)["data-animation"])).style.transform,
      )![1]
        ? "left"
        : "right";
    await act(async () => receiveState(batchStep("op", 400, { contactMs: 95, performMs: 200 })));
    await pass(330);
    for (const [index, x] of [380, 700].entries()) {
      const below = batchStep(`op#${index + 1}`, 400, { arriveMs: 200, contactMs: 200 });
      below.position = { x: 400, y: index ? 100 : 420 };
      below.target = { x, y: below.position.y + 150 };
      await act(async () => receiveState(below));
      await pass(100);
      expect([shown.at(-1), facing()]).toEqual(["leap", index ? "right" : "left"]);
      await pass(500);
    }
  });

  test("a thrown ball reaches the control on the beat and comes back to her", async () => {
    const { pass, shown, balls } = stageClock();
    await mount();
    const centre = () => {
      const [ball] = balls();
      if (!ball) return undefined;
      const match = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(ball.style.transform)!;
      const radius = Number.parseFloat(ball.style.width) / 2;
      return { x: Number(match[1]) + radius, y: Number(match[2]) + radius };
    };
    const impacts = () =>
      elements(container).filter((node) => props(node).className === "mimi-impact").length;
    // Far out of reach of her hand and foot, so the ball has to do it.
    const far = batchStep("op", 200, { contactMs: 260 });
    far.target = { x: 520, y: 460 };
    await act(async () => receiveState(far));
    const path: Array<{ x: number; y: number }> = [];
    let atImpact: { x: number; y: number } | undefined;
    for (let frame = 0; frame < 70; frame++) {
      await pass(1);
      const now = centre();
      if (now) path.push(now);
      if (!atImpact && impacts()) atImpact = now;
    }
    expect(shown.some((name) => name === "kick" || name === "shoot")).toBe(true);
    expect(path.length).toBeGreaterThan(15);
    expect(Math.hypot(atImpact!.x - 520, atImpact!.y - 460)).toBeLessThan(40);
    // One smooth flight: no jumps, one ball, and none left behind.
    const jumps = path.slice(1).map((p, i) => Math.hypot(p.x - path[i]!.x, p.y - path[i]!.y));
    expect(Math.max(...jumps)).toBeLessThan(70);
    expect(path.at(-1)!.x).toBeLessThan(400);
    expect(balls()).toHaveLength(0);
  });

  test("a stop takes the ball out of the air", async () => {
    const { pass, balls } = stageClock();
    await mount();
    const far = batchStep("op", 200, { contactMs: 260 });
    far.target = { x: 520, y: 460 };
    await act(async () => receiveState(far));
    for (let frame = 0; frame < 70 && !balls().length; frame++) await pass(1);
    expect(balls()).toHaveLength(1);
    await act(async () => receiveState({ ...far, control: { stopped: true, notice: "" } as any }));
    await pass(34);
    expect(balls()).toHaveLength(0);
  });

  test("a batch and a single click both start when she is there", async () => {
    const { pass, painted } = stageClock();
    await mount();
    await act(async () => receiveState(batchStep("batch", 100, { contactMs: 95 })));
    await pass(50);
    expect(painted).toEqual([]);
    await pass(300);
    expect(painted).toEqual(["batch"]);
    const single = batchStep("single", 600, { contactMs: 95 });
    delete single.activity.tempo;
    await act(async () => receiveState(single));
    await pass(50);
    expect(painted).toEqual(["batch"]);
    await pass(500);
    expect(painted).toEqual(["batch", "single"]);
  });

  test("she walks off a field she covers when the batch leaves her the time", async () => {
    const { pass, at } = stageClock();
    await mount();
    await act(async () => receiveState(batchStep("op", 200, { contactMs: 95, performMs: 225 })));
    await pass(560);
    const covered = {
      ...batchStep("op#1", 320, { arriveMs: 300, contactMs: 200 }, "type"),
      avoidInput: true,
      stage: { element: { x: 180, y: 440, width: 300, height: 30 } },
    };
    await act(async () => receiveState(covered));
    await pass(34);
    expect(at().x).toBeLessThan(260);
    await pass(400);
    expect(at().x).toBeCloseTo(320, 0);
    // Without a pace of its own the input may be there already: out of its way.
    const single = { ...covered, position: { x: 480, y: 300 } };
    single.activity = { ...covered.activity, id: "single" };
    delete single.activity.tempo;
    await act(async () => receiveState(single));
    await pass(34);
    expect(at().x).toBeCloseTo(480, 0);
  });
});
