import { describe, expect, test } from "bun:test";
import {
  CuaActivityTracker,
  cuaElementKind,
  hasInputTargetCue,
  targetCueTimeoutMs,
} from "./cua-activity.js";
import {
  CompanionWindowTracker,
  coveredShare,
  frontWindow,
  holdWhileUserActive,
  holdWhileUserInTarget,
  parseDriverWindows,
  windowVisibility,
  type DriverWindow,
  type WindowChange,
} from "./companion-window-tracker.js";

const request = (id: string | number, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const response = (id: string | number, structuredContent: unknown = {}) => ({
  jsonrpc: "2.0",
  id,
  result: { structuredContent, content: [] },
});

test("a visible scroll only waits for its short paint cue when the target is known", () => {
  const cue = {
    phase: "start",
    action: "scroll",
    windowId: 20,
    capture: false,
    target: { x: 90, y: 80 },
  } as const;
  expect(hasInputTargetCue(cue)).toBe(true);
  expect(targetCueTimeoutMs(cue.action)).toBeLessThan(targetCueTimeoutMs("click"));
  expect(hasInputTargetCue({ ...cue, target: undefined })).toBe(false);
  expect(hasInputTargetCue({ ...cue, visibility: "hidden" })).toBe(false);
  expect(hasInputTargetCue({ ...cue, phase: "end" })).toBe(false);
});

test("a window drag with observed pixel geometry can wait at its starting point", () => {
  const tracker = new CuaActivityTracker("drag");
  observe(tracker);
  const drag = tracker.begin(
    request(2, "drag", {
      pid: 10,
      window_id: 20,
      from_x: 40,
      from_y: 50,
      to_x: 150,
      to_y: 60,
    }),
  )!;
  expect(drag.target).toEqual({ x: 180, y: 300 });
  expect(hasInputTargetCue(drag)).toBe(true);
  expect(tracker.dispatched(2)).toMatchObject({
    id: drag.id,
    phase: "update",
    targetSource: "pixel",
    target: { x: 400, y: 320 },
    dragDurationMs: 500,
    window: { x: 100, y: 200, width: 800, height: 600 },
  });
  tracker.finish(response(2, {}));
  expect(tracker.dispatched(2)).toBeUndefined();
});

test("a key waits for a painted cue only at an observed element", () => {
  const tracker = new CuaActivityTracker("key");
  const window = { pid: 10, window_id: 20 };
  observe(tracker);
  const anchored = tracker.begin(
    request(2, "press_key", { ...window, key: "right", element_token: "s12345678:1" }),
  )!;
  expect(anchored.targetSource).toBe("element");
  expect(hasInputTargetCue(anchored)).toBe(true);
  expect(hasInputTargetCue({ ...anchored, visibility: "hidden" })).toBe(false);
  const shortcut = tracker.begin(request(3, "press_key", { ...window, key: "escape" }))!;
  expect(hasInputTargetCue(shortcut)).toBe(false);
});

function observe(tracker: CuaActivityTracker, id: string | number = 1, overrides = {}) {
  tracker.begin(request(id, "get_window_state", { pid: 10, window_id: 20 }));
  tracker.finish(
    response(id, {
      pid: 10,
      window_id: 20,
      screenshot_frame_valid: true,
      window_bounds: { x: 100, y: 200, width: 800, height: 600 },
      screenshot_width: 400,
      screenshot_height: 300,
      screenshot_scale: 2,
      capture_id: "capture-1",
      elements: [
        {
          element_token: "s12345678:1",
          frame: { x: 180, y: 280, w: 40, h: 20 },
          label: "secret document",
          value: "private typed text",
        },
      ],
      ...overrides,
    }),
  );
}

describe("CuaActivityTracker", () => {
  test("a thin AX frame cannot place a click cue, but a fresh visible frame can", () => {
    const tracker = new CuaActivityTracker("clipped");
    const target = { pid: 10, window_id: 20 };
    const args = { element_token: "s12345678:1" };
    observe(tracker, 1, {
      elements: [{ ...args, role: "AXCheckBox", frame: { x: 180, y: 280, w: 13, h: 1 } }],
    });
    const direct = tracker.begin(request(2, "click", { ...target, ...args }))!;
    expect(direct).toMatchObject({ action: "working", element: "button" });
    expect(direct.target).toBeUndefined();
    expect(direct.avoidRect).toBeUndefined();
    expect(hasInputTargetCue(direct)).toBe(false);

    tracker.finish(response(2));
    observe(tracker, 3, {
      elements: [{ ...args, role: "AXCheckBox", frame: { x: 180, y: 280, w: 13, h: 14 } }],
    });
    const visible = tracker.begin(request(4, "click", { ...target, ...args }))!;
    expect(visible).toMatchObject({ action: "click", target: { x: 186.5, y: 287 } });
    expect(hasInputTargetCue(visible)).toBe(true);
  });

  test("a batch's initial cue uses the first action's own observed window", () => {
    const tracker = new CuaActivityTracker("batch");
    observe(tracker);
    const field = { pid: 10, window_id: 20, element_token: "s12345678:1" };
    const batch = (id: number, steps: unknown[]) =>
      tracker.begin(
        request(id, "run_steps", {
          pid: 10,
          window_id: 99,
          steps,
          observe: {},
        }),
      );
    expect(batch(2, [{ click: field }])).toMatchObject({
      pid: 10,
      windowId: 20,
      target: { x: 200, y: 290 },
    });
    expect(batch(3, [{ click: { pid: 10, element_token: field.element_token } }])).toMatchObject({
      pid: 10,
      windowId: 20,
      target: { x: 200, y: 290 },
    });
    for (const [index, first] of [
      { press_key: { key: "tab" } },
      { wait_for: { name: "Next" } },
      { click: field, wait_for: { name: "Ready" } },
    ].entries()) {
      expect(batch(4 + index, [first, { click: field }])?.target).toBeUndefined();
    }
  });

  test("popup options use the menu click cue for direct and one-step batch writes", () => {
    const tracker = new CuaActivityTracker("select");
    const target = { pid: 10, window_id: 20 };
    const args = { element_token: "s12345678:1", value: "Two" };
    observe(tracker, 1, {
      elements: [
        {
          ...args,
          role: "AXPopUpButton",
          frame: { x: 200, y: 300, w: 60, h: 24 },
        },
      ],
    });
    const direct = tracker.begin(request(2, "set_value", { ...target, ...args }));
    const expected = { action: "click", element: "menu", target: { x: 230, y: 312 } };
    expect(direct).toMatchObject(expected);
    tracker.finish(response(2));
    observe(tracker, 3, {
      elements: [
        {
          element_token: args.element_token,
          role: "AXPopUpButton",
          frame: { x: 200, y: 300, w: 60, h: 24 },
        },
      ],
    });
    expect(
      tracker.begin(request(4, "run_steps", { ...target, steps: [{ set_value: args }] })),
    ).toMatchObject(expected);
  });

  test.each(["direct", "one-step batch"])(
    "a %s write respects observed field writability",
    (mode) => {
      for (const [enabled, valueSettable] of [
        [false, undefined],
        [true, false],
        [true, true],
        [true, undefined],
        [undefined, undefined],
      ] as const) {
        const tracker = new CuaActivityTracker("value-write");
        observe(tracker, 1, {
          elements: [
            {
              element_token: "s12345678:1",
              enabled,
              value_settable: valueSettable,
              role: "AXTextField",
              frame: { x: 200, y: 300, w: 60, h: 24 },
            },
          ],
        });
        const target = { pid: 10, window_id: 20 };
        const set_value = { element_token: "s12345678:1", value: "typed" };
        const event = tracker.begin(
          mode === "direct"
            ? request(2, "set_value", { ...target, ...set_value })
            : request(2, "run_steps", { ...target, steps: [{ set_value }] }),
        )!;
        const blocked = enabled === false || valueSettable === false;
        expect(hasInputTargetCue(event)).toBe(!blocked);
        expect(event.action).toBe(blocked ? "observe" : "type");
        if (blocked) {
          expect(event.target).toBeUndefined();
          expect(event.avoidRect).toBeUndefined();
        }
        expect(tracker.finish(response(2))?.phase).toBe("end");
        const following = tracker.begin(request(3, "set_value", { ...target, ...set_value }));
        expect(following?.target).toBeUndefined();
      }
    },
  );

  test.each([false, true, undefined])(
    "a directly targeted click uses the observed enabled state (%s)",
    (enabled) => {
      const tracker = new CuaActivityTracker("click");
      observe(tracker, 1, {
        elements: [
          {
            element_token: "s12345678:1",
            role: "AXButton",
            enabled,
            value_settable: false,
            frame: { x: 200, y: 300, w: 60, h: 24 },
          },
        ],
      });
      const event = tracker.begin(
        request(2, "click", { pid: 10, window_id: 20, element_token: "s12345678:1" }),
      )!;
      expect(event.action).toBe(enabled === false ? "observe" : "click");
      expect(event.lane).toBe("background");
      expect(event.target).toEqual(enabled === false ? undefined : { x: 230, y: 312 });
      expect(hasInputTargetCue(event)).toBe(enabled !== false);
    },
  );

  test("known slider assignments use a neutral cue for direct calls", () => {
    const tracker = new CuaActivityTracker("slider");
    const target = { pid: 10, window_id: 20 };
    const value = "8";
    const frame = { x: 200, y: 300, w: 60, h: 24 };
    observe(tracker, 1, {
      elements: [{ element_token: "s12345678:1", role: "AXSlider", frame }],
    });
    const expected = { action: "working", element: "slider", target: { x: 230, y: 312 } };
    const direct = tracker.begin(
      request(2, "set_value", { ...target, element_token: "s12345678:1", value }),
    )!;
    expect(direct).toMatchObject(expected);
    expect(hasInputTargetCue(direct)).toBe(false);
    tracker.finish(response(2));
  });

  test("reserves a code editor's enclosing region without moving its native AX target", () => {
    const tracker = new CuaActivityTracker("proxy");
    observe(tracker, 1, {
      elements: [
        { element_index: 1, role: "AXGroup", frame: { x: 200, y: 210, w: 600, h: 350 } },
        {
          element_index: 2,
          parent_index: 1,
          role: "AXTextArea",
          element_token: "s12345678:2",
          frame: { x: 790, y: 220, w: 2, h: 23 },
        },
      ],
    });
    const event = tracker.begin(
      request(2, "click", { pid: 10, window_id: 20, element_token: "s12345678:2" }),
    );
    expect(event?.target).toEqual({ x: 791, y: 231.5 });
    expect(event?.avoidRect).toEqual({ x: 200, y: 210, width: 600, height: 350 });
    observe(tracker, 3, {
      elements: [
        { element_index: 1, role: "AXWebArea", frame: { x: 100, y: 200, w: 800, h: 600 } },
        {
          element_index: 2,
          parent_index: 1,
          role: "AXTextArea",
          element_token: "s12345678:2",
          frame: { x: 790, y: 220, w: 2, h: 23 },
        },
      ],
    });
    expect(
      tracker.begin(request(4, "click", { pid: 10, window_id: 20, element_token: "s12345678:2" }))
        ?.avoidRect,
    ).toEqual({ x: 790, y: 220, width: 2, height: 23 });
  });

  test("an element-addressed action claims its AX element as the target at once", () => {
    const tracker = new CuaActivityTracker("proxy");
    observe(tracker);
    const write = { pid: 10, window_id: 20, element_token: "s12345678:1", value: "整段" };
    expect(tracker.begin(request(2, "set_value", write))).toMatchObject({
      action: "type",
      target: { x: 200, y: 290 },
      targetSource: "element",
    });
    // The character can leave for the control when the action starts; the
    // native cursor still refines pointer input afterwards.
    expect(tracker.begin(request(3, "click", write))).toMatchObject({
      target: { x: 200, y: 290 },
      targetSource: "element",
    });
    // A pixel of the latest read's screenshot also lands at once (P1 intent).
    expect(
      tracker.begin(request(5, "click", { pid: 10, window_id: 20, x: 50, y: 50 }))?.targetSource,
    ).toBe("pixel");
    // Without a fresh snapshot of that element there is no position to claim.
    expect(
      tracker.begin(request(4, "set_value", { ...write, element_token: "s12345678:9" })),
    ).not.toHaveProperty("targetSource");
  });

  test("uses returned window geometry including image downscale, not only Retina scale", () => {
    const tracker = new CuaActivityTracker("proxy");
    observe(tracker);
    const event = tracker.begin(
      request(2, "click", {
        pid: 10,
        window_id: 20,
        x: 120,
        y: 50,
        capture_id: "capture-1",
      }),
    );
    expect(event).toEqual({
      id: "proxy:2",
      action: "click",
      phase: "start",
      capture: false,
      lane: "background",
      pid: 10,
      windowId: 20,
      window: { x: 100, y: 200, width: 800, height: 600 },
      target: { x: 340, y: 300 },
      targetSource: "pixel",
    });
    expect(tracker.finish(response(2))).toEqual({
      id: "proxy:2",
      action: "click",
      phase: "end",
      capture: false,
    });
    expect(
      tracker.begin(request(3, "click", { pid: 10, window_id: 20, x: 120, y: 50 }))?.target,
    ).toBeUndefined();
  });

  test("AX token frames are already global points and require matching target identity", () => {
    const tracker = new CuaActivityTracker("proxy");
    observe(tracker);
    expect(
      tracker.begin(
        request(2, "type_text", { pid: 10, element_token: "s12345678:1", text: "secret" }),
      )?.target,
    ).toEqual({ x: 200, y: 290 });
    expect(
      tracker.begin(request(3, "click", { pid: 11, element_token: "s12345678:1" }))?.target,
    ).toBeUndefined();
    expect(
      tracker.begin(request(4, "click", { pid: 10, window_id: 21, element_token: "s12345678:1" }))
        ?.target,
    ).toBeUndefined();
  });

  test("AX avoidance rectangles contain only fresh matching snapshot geometry", () => {
    let now = 100;
    const tracker = new CuaActivityTracker("proxy", () => now);
    observe(tracker);
    const args = { pid: 10, window_id: 20, element_token: "s12345678:1", text: "private input" };
    const event = tracker.begin(request(2, "type_text", args));
    expect(event?.target).toEqual({ x: 200, y: 290 });
    expect(event?.avoidRect).toEqual({ x: 180, y: 280, width: 40, height: 20 });
    expect(JSON.stringify(event)).not.toContain("private");
    expect(JSON.stringify(event)).not.toContain("secret");
    for (const [index, extra] of [
      { pid: 11 },
      { window_id: 21 },
      { from_zoom: true },
      { scope: "desktop" },
      { debug_image_out: "private" },
    ].entries())
      expect(
        tracker.begin(request(index + 3, "click", { ...args, ...extra }))?.avoidRect,
      ).toBeUndefined();
    expect(
      tracker.begin(request(9, "click", { pid: 10, window_id: 20, x: 1, y: 2 }))?.avoidRect,
    ).toBeUndefined();
    now += 60_001;
    expect(tracker.begin(request(10, "type_text", args))?.avoidRect).toBeUndefined();
    observe(tracker, 11);
    observe(tracker, 12, { elements: [] });
    expect(tracker.begin(request(13, "type_text", args))?.avoidRect).toBeUndefined();
  });

  test("a control read before a long think still places the action", () => {
    let now = 100;
    const tracker = new CuaActivityTracker("proxy", () => now);
    observe(tracker);
    now += 40_000;
    const args = { pid: 10, window_id: 20, element_token: "s12345678:1" };
    expect(tracker.begin(request(2, "click", args))?.target).toEqual({ x: 200, y: 290 });
  });

  test("does not infer targets for zoom, stale captures, invalid pixels or expired geometry", () => {
    let now = 100;
    const tracker = new CuaActivityTracker("proxy", () => now);
    observe(tracker);
    const base = { target: { kind: "window", pid: 10, window_id: 20 }, x: 120, y: 50 };
    for (const [i, extra] of [
      { from_zoom: true },
      { capture_id: "another" },
      { x: -1 },
      { y: 300 },
      { x: Infinity },
    ].entries()) {
      expect(tracker.begin(request(i + 2, "click", { ...base, ...extra }))?.target).toBeUndefined();
    }
    now += 60_001;
    expect(tracker.begin(request(8, "click", base))?.target).toBeUndefined();
  });

  test("unverified screenshot geometry does not become pixel coordinates", () => {
    const tracker = new CuaActivityTracker("proxy");
    observe(tracker, 1, { screenshot_frame_valid: false });
    expect(
      tracker.begin(request(2, "click", { pid: 10, window_id: 20, x: 1, y: 2 }))?.target,
    ).toBeUndefined();
    expect(
      tracker.begin(request(3, "click", { pid: 10, element_token: "s12345678:1" }))?.target,
    ).toEqual({ x: 200, y: 290 });
  });

  test("new snapshots replace tokens and mismatched responses discard prior geometry", () => {
    const tracker = new CuaActivityTracker("proxy");
    observe(tracker);
    observe(tracker, 2, { elements: [] });
    expect(
      tracker.begin(request(3, "click", { pid: 10, element_token: "s12345678:1" }))?.target,
    ).toBeUndefined();
    observe(tracker, 4, { pid: 11 });
    expect(
      tracker.begin(request(5, "click", { pid: 10, window_id: 20, x: 1, y: 2 }))?.target,
    ).toBeUndefined();
  });

  test("uses primary desktop screenshot dimensions without assuming a 2x display", () => {
    const tracker = new CuaActivityTracker("proxy");
    tracker.begin(request(1, "get_desktop_state"));
    tracker.finish(
      response(1, {
        platform: "macos",
        display: "primary",
        screen_width: 1440,
        screen_height: 900,
        screenshot_width: 960,
        screenshot_height: 600,
      }),
    );
    expect(
      tracker.begin(
        request(2, "click", { target: { kind: "desktop", display_id: "primary" }, x: 200, y: 100 }),
      )?.target,
    ).toEqual({ x: 300, y: 150 });
    expect(
      tracker.begin(
        request(3, "click", {
          target: { kind: "desktop", display_id: "secondary" },
          x: 200,
          y: 100,
        }),
      )?.target,
    ).toBeUndefined();
  });

  test("explicit macOS window zooms stay visible; ambiguous captures keep the barrier", () => {
    const tracker = new CuaActivityTracker("proxy");
    const zoom = { window_id: 41, x1: 10, y1: 10, x2: 30, y2: 30 };
    expect(tracker.begin(request(1, "zoom", zoom))).toMatchObject({
      action: "observe",
      capture: process.platform !== "darwin",
    });
    expect(tracker.begin(request(2, "zoom", { pid: 6 }))?.capture).toBe(true);
    expect(tracker.begin(request(3, "zoom", { ...zoom, scope: "desktop" }))?.capture).toBe(true);
    expect(
      tracker.begin(request(4, "zoom", { ...zoom, target: { kind: "desktop" } }))?.capture,
    ).toBe(true);
  });

  test("keeps exact window verification visible for metadata and macOS window images", () => {
    const tracker = new CuaActivityTracker("proxy");
    const verify = { pid: 6, window_id: 41, expect: [{ window: { exists: true } }] };
    expect(tracker.begin(request(1, "verify_state", verify))).toMatchObject({
      action: "observe",
      capture: false,
    });
    expect(
      tracker.begin(request(2, "verify_state", { ...verify, include_screenshot: false }))?.capture,
    ).toBe(false);
    expect(
      tracker.begin(request(3, "verify_state", { ...verify, include_screenshot: true }))?.capture,
    ).toBe(process.platform !== "darwin");
    expect(tracker.begin(request(4, "verify_state", { window_id: 41 }))?.capture).toBe(true);
    expect(tracker.begin(request(5, "verify_state", { pid: 6 }))?.capture).toBe(true);
    expect(
      tracker.begin(request(6, "verify_state", { ...verify, scope: "desktop" }))?.capture,
    ).toBe(true);
    expect(
      tracker.begin(request(7, "verify_state", { ...verify, include_screenshot: "true" }))?.capture,
    ).toBe(true);
  });

  test("never projects content and conservatively hides for unknown or composite invocations", () => {
    const tracker = new CuaActivityTracker("proxy");
    for (const [i, name] of ["page", "run_script", "browser_click", "future_tool"].entries()) {
      const event = tracker.begin(
        request(i, name, { code: "secret", text: "private", x: 5, y: 6 }),
      );
      expect(event).toEqual({
        id: `proxy:${i + 1}`,
        action: "working",
        phase: "start",
        capture: true,
        // Opaque or unknown tools are gated as foreground input.
        lane: "foreground",
      });
      expect(JSON.stringify(event)).not.toContain("secret");
    }
    expect(
      tracker.begin(request(9, "get_window_state", { include_screenshot: false }))?.capture,
    ).toBe(false);
    expect(
      tracker.begin(
        request(10, "get_window_state", {
          include_screenshot: false,
          screenshot_out_file: "private",
        }),
      )?.capture,
    ).toBe(false);
    // Window-scoped reads never contain the character; the desktop does.
    expect(tracker.begin(request(30, "get_window_state", {}))?.capture).toBe(false);
    expect(tracker.begin(request(31, "get_desktop_state", {}))?.capture).toBe(true);
    expect(tracker.begin(request(11, "click", { debug_image_out: "private" }))?.capture).toBe(true);
    // A batch never hides the character: its end-of-batch read is window-scoped.
    const batch = { steps: [{ click: { element_token: "s00000001:1" } }] };
    const plain = tracker.begin(request(12, "run_steps", batch));
    expect(plain).toMatchObject({
      action: "click",
      capture: false,
      lane: "background",
      batch: { total: 1 },
    });
    expect(
      tracker.begin(request(13, "run_steps", { ...batch, observe: { include_screenshot: true } }))
        ?.capture,
    ).toBe(false);
    expect(tracker.begin(request(14, "run_steps", { ...batch, observe: {} }))?.capture).toBe(false);
    expect(
      tracker.begin(
        request(15, "run_steps", {
          steps: [{ tool: "set_value", args: { value: "example" } }],
        }),
      )?.action,
    ).toBe("type");
    expect(
      tracker.begin(
        request(16, "run_steps", {
          steps: [{ ...batch.steps[0], wait_for: { name: "pending" } }],
        }),
      )?.action,
    ).toBe("working");
  });

  test("correlates numeric and string RPC ids separately and ignores notifications", () => {
    const tracker = new CuaActivityTracker("proxy");
    const a = tracker.begin(request(1, "click"));
    const b = tracker.begin(request("1", "type_text"));
    expect(a?.id).not.toBe(b?.id);
    expect(tracker.begin({ method: "tools/call", params: { name: "click" } })).toBeUndefined();
    expect(tracker.finish({ id: 1, error: { message: "private" } })).toEqual({
      id: a!.id,
      action: "click",
      phase: "end",
      capture: false,
      failed: true,
    });
    expect(tracker.finish(response("1"))?.id).toBe(b!.id);
    expect(tracker.finish(response("1"))).toBeUndefined();
  });

  test("cleanup returns failed terminal events for every outstanding capture", () => {
    const tracker = new CuaActivityTracker("proxy");
    tracker.begin(request(1, "get_desktop_state"));
    expect(tracker.clear()).toEqual([
      { id: "proxy:1", action: "observe", phase: "end", capture: true, failed: true },
    ]);
    expect(tracker.clear()).toEqual([]);
  });

  test("an action carries its window frame and control category, never the control's text", () => {
    const tracker = new CuaActivityTracker("proxy");
    observe(tracker, 1, {
      screenshot_frame_valid: false,
      elements: [
        {
          role: "AXTextField",
          element_token: "s12345678:1",
          frame: { x: 180, y: 280, w: 40, h: 20 },
          label: "secret document",
          value: "private typed text",
        },
        {
          role: "AXButton",
          element_token: "s12345678:2",
          frame: { x: 300, y: 280, w: 60, h: 20 },
          label: "Send to Alice",
        },
      ],
    });
    const write = tracker.begin(
      request(2, "set_value", { pid: 10, window_id: 20, element_token: "s12345678:1", value: "x" }),
    );
    // The window frame does not depend on a valid screenshot mapping.
    expect(write).toMatchObject({
      pid: 10,
      window: { x: 100, y: 200, width: 800, height: 600 },
      element: "text",
    });
    tracker.finish(response(2));
    // A mutation invalidates geometry; the next action has no stale frame.
    const stale = tracker.begin(
      request(3, "click", { pid: 10, window_id: 20, element_token: "s12345678:2" }),
    );
    expect(stale?.window).toBeUndefined();
    expect(stale?.element).toBeUndefined();
    observe(tracker, 4, {
      elements: [
        {
          role: "AXButton",
          element_token: "s12345678:2",
          frame: { x: 300, y: 280, w: 60, h: 20 },
          label: "Send to Alice",
        },
      ],
    });
    const press = tracker.begin(
      request(5, "click", { pid: 10, window_id: 20, element_token: "s12345678:2" }),
    );
    expect(press?.element).toBe("button");
    expect(JSON.stringify([write, press])).not.toMatch(/secret|private|Alice/);
  });

  test("a pid-only element action follows its unique observed window", () => {
    const tracker = new CuaActivityTracker("proxy");
    const args = { pid: 10, element_token: "s12345678:1" };
    const state = {
      pid: 10,
      window_id: 20,
      elements: [{ element_token: args.element_token, frame: { x: 100, y: 200, w: 40, h: 20 } }],
    };
    tracker.begin(request(1, "get_window_state", { pid: 10 }));
    tracker.finish(response(1, state));
    expect(tracker.begin(request(2, "click", args))).toMatchObject({
      pid: 10,
      windowId: 20,
      target: { x: 120, y: 210 },
    });
    // Two matching snapshots cannot identify a window without the window id.
    tracker.begin(request(3, "get_window_state", { pid: 10, window_id: 21 }));
    tracker.finish(response(3, { ...state, window_id: 21 }));
    expect(tracker.begin(request(4, "click", args))?.target).toBeUndefined();
    expect(tracker.begin(request(5, "click", { ...args, window_id: 21 }))?.target).toEqual({
      x: 120,
      y: 210,
    });
  });

  test("control categories come from the AX role alone", () => {
    expect(cuaElementKind("AXTextField")).toBe("text");
    expect(cuaElementKind("AXTextArea")).toBe("text");
    expect(cuaElementKind("AXSearchField")).toBe("text");
    expect(cuaElementKind("AXComboBox")).toBe("text");
    expect(cuaElementKind("AXMenuButton")).toBe("button");
    expect(cuaElementKind("AXPopUpButton")).toBe("button");
    expect(cuaElementKind("AXCheckBox")).toBe("button");
    expect(cuaElementKind("AXLink")).toBe("link");
    expect(cuaElementKind("AXMenuItem")).toBe("menu");
    expect(cuaElementKind("AXRow")).toBe("list");
    expect(cuaElementKind("AXScrollArea")).toBe("scroll");
    expect(cuaElementKind("AXStaticText")).toBe("other");
    expect(cuaElementKind(undefined)).toBe("other");
  });
});

describe("CuaActivityTracker diff reads", () => {
  const full = (snapshot: string, rows: Array<[number, number]>) => ({
    pid: 10,
    window_id: 20,
    snapshot_id: snapshot,
    since_status: "full",
    elements: rows.map(([row, x]) => ({
      element_index: row,
      element_token: `${snapshot}:${row}`,
      role: "AXButton",
      frame: { x, y: 100, w: 20, h: 20 },
    })),
  });
  const diff = (since: string, snapshot: string, rows: Array<[number, number]>, tree = "") => ({
    ...full(snapshot, rows),
    since_status: "diff",
    since,
    tree_diff: tree,
  });
  const read = (tracker: CuaActivityTracker, id: number, value: unknown) => {
    tracker.begin(request(id, "get_window_state", { pid: 10, window_id: 20 }));
    tracker.finish(response(id, value));
  };
  const clickAt = (tracker: CuaActivityTracker, id: number, token: string) =>
    tracker.begin(request(id, "click", { pid: 10, window_id: 20, element_token: token }));
  const act = (tracker: CuaActivityTracker, id: number, name = "click", args = {}) => {
    tracker.begin(request(id, name, { pid: 10, window_id: 20, ...args }));
    tracker.finish(response(id, {}));
  };

  test("unchanged rows carry into the new snapshot across an action; changed rows are replaced", () => {
    const tracker = new CuaActivityTracker("proxy");
    read(
      tracker,
      1,
      full("s00000001", [
        [1, 100],
        [2, 200],
      ]),
    );
    act(tracker, 2);
    // The action retired the geometry: nothing is claimed until a new read.
    expect(clickAt(tracker, 3, "s00000001:1")?.target).toBeUndefined();
    read(tracker, 4, diff("s00000001", "s00000002", [[2, 400]]));
    expect(clickAt(tracker, 5, "s00000002:1")?.target).toEqual({ x: 110, y: 110 });
    expect(clickAt(tracker, 6, "s00000002:2")?.target).toEqual({ x: 410, y: 110 });
    // The superseded snapshot's tokens are gone.
    expect(clickAt(tracker, 7, "s00000001:1")?.target).toBeUndefined();
  });

  test("no_change keeps the current control under its new token after verification", () => {
    const tracker = new CuaActivityTracker("proxy");
    read(tracker, 1, full("s00000001", [[1, 100]]));
    act(tracker, 2);
    read(tracker, 3, { ...diff("s00000001", "s00000002", []), since_status: "no_change" });
    expect(clickAt(tracker, 4, "s00000002:1")?.target).toEqual({ x: 110, y: 110 });
    expect(clickAt(tracker, 5, "s00000001:1")?.target).toBeUndefined();
    // An input that moved the contents retires the previous geometry even
    // when the semantic rows stay the same.
    act(tracker, 6, "scroll", { direction: "down" });
    read(tracker, 7, { ...diff("s00000002", "s00000003", []), since_status: "no_change" });
    expect(clickAt(tracker, 8, "s00000003:1")?.target).toBeUndefined();
  });

  test("a chain of matching diffs cannot renew a row whose frame was never reobserved", () => {
    let now = 0;
    const tracker = new CuaActivityTracker("proxy", () => now);
    read(
      tracker,
      1,
      full("s00000001", [
        [1, 100],
        [2, 200],
      ]),
    );
    now = 40_000;
    read(tracker, 2, diff("s00000001", "s00000002", [[2, 250]]));
    now = 61_000;
    expect(clickAt(tracker, 3, "s00000002:1")?.target).toBeUndefined();
    expect(clickAt(tracker, 4, "s00000002:2")?.target).toEqual({ x: 260, y: 110 });
    read(tracker, 5, { ...diff("s00000002", "s00000003", []), since_status: "no_change" });
    expect(clickAt(tracker, 6, "s00000003:1")?.target).toBeUndefined();
    expect(clickAt(tracker, 7, "s00000003:2")?.target).toEqual({ x: 260, y: 110 });
  });

  test("a moved window translates unchanged diff rows while fresh rows keep their own coordinates", () => {
    const tracker = new CuaActivityTracker("proxy");
    const bounds = { x: 0, y: 0, width: 600, height: 400 };
    read(tracker, 1, {
      ...full("s00000001", [
        [1, 100],
        [2, 200],
      ]),
      window_bounds: bounds,
    });
    read(tracker, 2, {
      ...diff("s00000001", "s00000002", [[2, -200]]),
      window_bounds: { ...bounds, x: -500, y: 15 },
    });
    expect(clickAt(tracker, 3, "s00000002:1")).toMatchObject({
      target: { x: -390, y: 125 },
      avoidRect: { x: -400, y: 115, width: 20, height: 20 },
    });
    expect(clickAt(tracker, 4, "s00000002:2")?.target).toEqual({ x: -190, y: 110 });
    read(tracker, 5, {
      ...diff("s00000002", "s00000003", [[2, 50]]),
      window_bounds: { ...bounds, width: 400 },
    });
    expect(clickAt(tracker, 6, "s00000003:1")?.target).toBeUndefined();
    expect(clickAt(tracker, 7, "s00000003:2")?.target).toEqual({ x: 60, y: 110 });
  });

  test("dropped diff rows and updated rows without a frame lose their previous cue", () => {
    const tracker = new CuaActivityTracker("proxy");
    read(
      tracker,
      1,
      full("s00000001", [
        [1, 100],
        [2, 200],
        [3, 300],
      ]),
    );
    read(tracker, 2, {
      ...diff("s00000001", "s00000002", [], "- [3] AXButton"),
      elements: [{ element_index: 2, element_token: "s00000002:2", role: "AXButton" }],
    });
    expect(clickAt(tracker, 3, "s00000002:1")?.target).toEqual({ x: 110, y: 110 });
    expect(clickAt(tracker, 4, "s00000002:2")?.target).toBeUndefined();
    expect(clickAt(tracker, 5, "s00000002:3")?.target).toBeUndefined();
  });

  test("an AX-only root can locate the window without providing a pixel mapping", () => {
    const tracker = new CuaActivityTracker("proxy");
    read(tracker, 1, {
      ...full("s00000001", []),
      elements: [
        { element_index: 0, role: "AXWindow", frame: { x: -600, y: 40, w: 600, h: 400 } },
        ...full("s00000001", [[1, -550]]).elements,
      ],
    });
    expect(clickAt(tracker, 2, "s00000001:1")).toMatchObject({
      window: { x: -600, y: 40, width: 600, height: 400 },
      target: { x: -540, y: 110 },
    });
    expect(
      tracker.begin(request(3, "click", { pid: 10, window_id: 20, x: 50, y: 50 }))?.target,
    ).toBeUndefined();
  });

  test("a matching diff retains the window outline without reusing screenshot pixels", () => {
    const tracker = new CuaActivityTracker("proxy");
    const bounds = { x: -900, y: 80, width: 600, height: 400 };
    read(tracker, 1, {
      ...full("s00000001", [[1, -800]]),
      window_bounds: bounds,
      screenshot_frame_valid: true,
      screenshot_width: 1200,
      screenshot_height: 800,
    });
    read(tracker, 2, diff("s00000001", "s00000002", []));
    expect(clickAt(tracker, 3, "s00000002:1")?.window).toEqual(bounds);
    expect(
      tracker.begin(request(4, "click", { pid: 10, window_id: 20, x: 10, y: 10 }))?.target,
    ).toBeUndefined();
  });

  test("a reindexed diff, a diff against another snapshot or a scroll carries nothing", () => {
    const tracker = new CuaActivityTracker("proxy");
    read(tracker, 1, full("s00000001", [[1, 100]]));
    read(tracker, 2, diff("s00000001", "s00000002", [], "reindexed: 3→4\n+ [4] AXButton"));
    expect(clickAt(tracker, 3, "s00000002:1")?.target).toBeUndefined();

    read(tracker, 4, full("s00000003", [[1, 100]]));
    read(tracker, 5, diff("s000000ff", "s00000004", []));
    expect(clickAt(tracker, 6, "s00000004:1")?.target).toBeUndefined();

    read(tracker, 7, full("s00000005", [[1, 100]]));
    act(tracker, 8, "scroll", { direction: "down" });
    read(tracker, 9, diff("s00000005", "s00000006", []));
    expect(clickAt(tracker, 10, "s00000006:1")?.target).toBeUndefined();
  });

  test("a failed batch can return fresh controls from its recovery dialog", () => {
    const tracker = new CuaActivityTracker("batch");
    read(tracker, 1, full("s00000001", [[1, 100]]));
    tracker.begin(
      request(2, "run_steps", {
        pid: 10,
        window_id: 20,
        steps: [{ press_key: { key: "Return" } }],
      }),
    );
    const state = { ...full("s00000002", [[1, 400]]), window_id: 21 };
    expect(
      tracker.finish({
        id: 2,
        result: {
          isError: true,
          structuredContent: {
            observation: { ok: true, tool: "get_window_state", state },
          },
        },
      }),
    ).toMatchObject({ failed: true });
    expect(clickAt(tracker, 3, "s00000001:1")?.target).toBeUndefined();
    const args = { pid: 10, window_id: 21, element_token: "s00000002:1" };
    expect(tracker.begin(request(4, "click", args))?.target).toEqual({ x: 410, y: 110 });
    tracker.begin(request(5, "run_steps", { pid: 10, window_id: 21, steps: [{ click: args }] }));
    tracker.finish(response(5, { observation: { ok: false, state } }));
    expect(tracker.begin(request(6, "click", args))?.target).toBeUndefined();
  });

  test("a batch's end-of-batch read is observed after its steps, and its first token leads", () => {
    const tracker = new CuaActivityTracker("proxy");
    read(
      tracker,
      1,
      full("s00000001", [
        [1, 100],
        [2, 200],
      ]),
    );
    const started = tracker.begin(
      request(2, "run_steps", {
        pid: 10,
        window_id: 20,
        steps: [{ click: { element_token: "s00000001:2" } }, { type_text: { text: "x" } }],
        observe: {},
      }),
    );
    expect(started).toMatchObject({ target: { x: 210, y: 110 }, targetSource: "element" });
    tracker.finish(
      response(2, {
        executed: 2,
        observation: { ok: true, state: diff("s00000001", "s00000002", []) },
      }),
    );
    expect(clickAt(tracker, 3, "s00000002:1")?.target).toEqual({ x: 110, y: 110 });
  });
});

describe("CompanionWindowTracker", () => {
  const row = (windowId: number, z: number, bounds: number[], extra: object = {}) => ({
    window_id: windowId,
    pid: windowId * 10,
    app_name: "secret app",
    title: "secret title",
    layer: 0,
    z_index: z,
    is_on_screen: true,
    on_current_space: true,
    bounds: { x: bounds[0], y: bounds[1], width: bounds[2], height: bounds[3] },
    ...extra,
  });

  test("parses geometry only and finds the front window by z_index", () => {
    const windows = parseDriverWindows({
      windows: [
        row(1, 5, [0, 0, 100, 100]),
        row(2, 9, [0, 0, 50, 50]),
        row(3, 20, [0, 0, 10, 10], { on_current_space: false }),
        row(4, 30, [0, 0, 10, 10], { layer: 25 }),
        { window_id: "x" },
      ],
    })!;
    expect(windows.map((w) => w.windowId)).toEqual([1, 2, 3]);
    expect(JSON.stringify(windows)).not.toContain("secret");
    expect(frontWindow(windows)?.windowId).toBe(2);
    expect(parseDriverWindows({ nope: [] })).toBeUndefined();
  });

  test("visibility: covered, other Space, closed, moved", () => {
    const windows = parseDriverWindows([
      row(1, 1, [0, 0, 100, 100]),
      row(2, 2, [0, 0, 100, 70]),
      row(3, 3, [500, 0, 100, 100], { is_on_screen: false }),
    ])!;
    expect(windowVisibility(windows, { pid: 10, windowId: 1 }).visibility).toBe("hidden");
    expect(windowVisibility(windows, { pid: 20, windowId: 2 }).visibility).toBe("visible");
    expect(windowVisibility(windows, { pid: 30, windowId: 3 }).visibility).toBe("hidden");
    expect(windowVisibility(windows, { pid: 40, windowId: 4 }).visibility).toBe("closed");
    expect(
      windowVisibility(windows, { pid: 20, windowId: 2 }, { x: 5, y: 0, width: 100, height: 70 })
        .visibility,
    ).toBe("moved");
    // Half covered is still visible.
    const half = parseDriverWindows([row(1, 1, [0, 0, 100, 100]), row(2, 2, [0, 0, 100, 50])])!;
    expect(windowVisibility(half, { pid: 10, windowId: 1 }).visibility).toBe("visible");
  });

  test("fractional coverage follows the 60% threshold across overlapping windows", () => {
    const form = row(1, 1, [-300, 50, 100, 100]);
    const target = { pid: 10, windowId: 1 };
    const visibleAt = (width: number) =>
      windowVisibility(
        parseDriverWindows([
          form,
          row(2, 2, [-310, 50, 50, 100]), // 40 points inside the target
          row(3, 3, [-280, 50, width, 100]), // overlaps the first cover by 20
        ])!,
        target,
      ).visibility;
    expect(visibleAt(40)).toBe("hidden");
    expect(visibleAt(39.99)).toBe("visible");
    expect(visibleAt(40.01)).toBe("hidden");
    const subject = { x: -50, y: 0, width: 100, height: 100 };
    const cover = { x: -70, y: 30, width: 70, height: 50 };
    expect(coveredShare(subject, [cover, cover])).toBe(0.25);
  });

  test("input cues see both cover and uncover before the next poll", async () => {
    const target = { pid: 10, windowId: 1 };
    const form = row(1, 1, [0, 0, 100, 100]);
    const cover = row(2, 2, [0, 0, 100, 100]);
    let listing = parseDriverWindows([form]);
    let reads = 0;
    const tracker = new CompanionWindowTracker({
      query: async () => {
        reads++;
        return listing;
      },
      onChange() {},
    });
    try {
      tracker.watch(target);
      await tracker.windows(0);
      listing = parseDriverWindows([form, cover]);
      expect((await tracker.inputVisibility(target))?.visibility).toBe("hidden");
      listing = undefined;
      expect((await tracker.inputVisibility(target))?.visibility).toBe("hidden");
      listing = parseDriverWindows([form]);
      expect((await tracker.inputVisibility(target))?.visibility).toBe("visible");
      expect(reads).toBe(4);
    } finally {
      tracker.close();
    }
  });

  test("only a window missing from the screen needs the slow list of all windows", async () => {
    const [form, other] = [
      { pid: 10, windowId: 1 },
      { pid: 20, windowId: 2 },
    ];
    const rows = {
      form: row(1, 1, [0, 0, 100, 100]),
      other: row(2, 2, [300, 0, 100, 100]),
      minimized: row(1, 1, [0, 0, 100, 100], { is_on_screen: false }),
    };
    let screen: DriverWindow[] | undefined = parseDriverWindows([rows.form, rows.other]);
    let all: DriverWindow[] | undefined;
    const reads: string[] = [];
    const tracker = new CompanionWindowTracker({
      query: async (scope) => (reads.push(scope), scope === "screen" ? screen : all),
      onChange() {},
    });
    const seen = async () => {
      reads.length = 0;
      const verdicts = [];
      for (const target of [form, other])
        verdicts.push((await tracker.inputVisibility(target))?.visibility);
      return verdicts;
    };
    try {
      tracker.watch(form);
      tracker.watch(other);
      expect(await seen()).toEqual(["visible", "visible"]);
      expect(reads).toEqual(["screen", "screen"]);
      // Off the screen, and no word in time on whether it still exists.
      screen = parseDriverWindows([rows.other]);
      expect(await seen()).toEqual(["hidden", "visible"]);
      expect(reads).toEqual(["screen", "all", "screen", "all"]);
      all = parseDriverWindows([rows.minimized, rows.other]);
      expect(await seen()).toEqual(["hidden", "visible"]);
      all = parseDriverWindows([rows.other]);
      expect(await seen()).toEqual(["closed", "visible"]);
      // A window that is gone is not asked about again.
      expect(reads).toEqual(["screen", "all", "screen"]);
      all = undefined;
      expect(await seen()).toEqual(["closed", "visible"]);
      expect(reads).toEqual(["screen", "screen"]);
    } finally {
      tracker.close();
    }
  });

  test("only a fresh window sample taken during the same input saves a second read", async () => {
    const target = { pid: 10, windowId: 1 };
    let clock = 10;
    let reads = 0;
    const tracker = new CompanionWindowTracker({
      now: () => clock,
      query: async () => {
        reads++;
        return parseDriverWindows([row(1, 1, [0, 0, 100, 100])]);
      },
      onChange() {},
    });
    try {
      tracker.watch(target);
      // The first yield check collected window order in the current call.
      await tracker.windows(0);
      clock += 15;
      expect((await tracker.inputVisibility(target, 10))?.visibility).toBe("visible");
      expect(reads).toBe(1);
      // A later input, even one millisecond later, needs new evidence.
      await tracker.inputVisibility(target, clock);
      expect(reads).toBe(2);
      // Authorization or a user hold may outlive the same call's sample.
      clock += 200;
      await tracker.inputVisibility(target, 25);
      expect(reads).toBe(3);
    } finally {
      tracker.close();
    }
  });

  test("polls while input flows, reports only changes, then goes idle", async () => {
    let clock = 0;
    let listing: DriverWindow[] = parseDriverWindows([row(1, 1, [0, 0, 100, 100])])!;
    let queries = 0;
    const changes: WindowChange[] = [];
    const tracker = new CompanionWindowTracker({
      query: async () => (queries++, listing),
      onChange: (change) => changes.push(change),
      intervalMs: 5,
      idleMs: 1_000,
      now: () => clock,
    });
    tracker.watch({ pid: 10, windowId: 1 });
    await tracker.windows(0);
    await tracker.windows(0);
    expect(changes.map((c) => c.visibility)).toEqual(["visible"]);
    listing = parseDriverWindows([row(1, 1, [0, 0, 100, 100]), row(2, 2, [0, 0, 100, 100])])!;
    await tracker.windows(0);
    listing = parseDriverWindows([row(1, 3, [10, 0, 100, 100]), row(2, 2, [0, 0, 100, 100])])!;
    await tracker.windows(0);
    listing = [];
    await tracker.windows(0);
    expect(changes.map((c) => c.visibility)).toEqual(["visible", "hidden", "moved", "closed"]);
    expect(tracker.visibility({ pid: 10, windowId: 1 })?.visibility).toBe("closed");
    // No input for longer than idleMs: polling stops by itself.
    clock = 5_000;
    const before = queries;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(queries - before).toBeLessThanOrEqual(1);
    tracker.close();
    expect(await tracker.windows(0)).toBeUndefined();
  });

  test("an anchored edit brings forward polling and can end after the idle deadline", async () => {
    let clock = 0;
    let reads = 0;
    let observed!: (change: WindowChange) => void;
    const updated = new Promise<WindowChange>((resolve) => (observed = resolve));
    const tracker = new CompanionWindowTracker({
      query: async () => {
        reads++;
        return parseDriverWindows([row(1, 1, [0, 0, 80, 100])]);
      },
      onChange: observed,
      intervalMs: 5_000,
      idleMs: 1_000,
      now: () => clock,
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      tracker.watch({ pid: 10, windowId: 1 });
      clock = 2_000;
      tracker.setTypingCueActive(true);
      const timeoutResult = new Promise<undefined>((resolve) => {
        timeout = setTimeout(resolve, 1_500);
      });
      expect(await Promise.race([updated, timeoutResult])).toMatchObject({ frame: { width: 80 } });
      tracker.setTypingCueActive(false);
      await new Promise((resolve) => setTimeout(resolve, 135));
      expect(reads).toBe(1);
    } finally {
      clearTimeout(timeout);
      tracker.close();
    }
  });

  test("foreground input waits while the user is active anywhere, up to the limit", async () => {
    type Gate = {
      userActive: boolean;
      holdAll?: "user-stop";
      holdForeground?: "chat-open";
      cancelledSessions: string[];
    };
    let gate: Gate | undefined = { userActive: false, cancelledSessions: [] };
    let clock = 0;
    const notices: unknown[] = [];
    const run = (
      limitMs: number,
      pauseAfter = Infinity,
      target?: { pid: number; windowId: number },
    ) => {
      let slept = 0;
      return holdWhileUserActive({
        ...(target ? { target } : {}),
        sessionIds: ["s1"],
        gate: () => gate,
        limitMs,
        notice: (notice) => notices.push(notice),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          if (++slept === pauseAfter && gate) gate = { ...gate, userActive: false };
        },
      });
    };
    // Idle user: no wait, no notice.
    expect(await run(1000)).toBe(true);
    expect(notices).toEqual([]);
    // Active, then pauses: held and released, marking the target window.
    gate = { userActive: true, cancelledSessions: [] };
    expect(await run(10_000, 3, { pid: 7, windowId: 9 })).toBe(true);
    expect(notices).toEqual([
      { kind: "held", pid: 7, windowId: 9 },
      { kind: "released", pid: 7, windowId: 9 },
    ]);
    expect(clock).toBe(300);
    // Never pauses: gives up at the limit.
    notices.length = 0;
    clock = 0;
    gate = { userActive: true, cancelledSessions: [] };
    expect(await run(1000)).toBe(false);
    expect(clock).toBe(1000);
    expect(notices).toEqual([{ kind: "held" }, { kind: "released" }]);
    // Stop, an open chat, a cancelled Session or a lost gate decide at once.
    notices.length = 0;
    for (const next of [
      { userActive: true, holdAll: "user-stop" as const, cancelledSessions: [] },
      { userActive: true, holdForeground: "chat-open" as const, cancelledSessions: [] },
      { userActive: true, cancelledSessions: ["s1"] },
      undefined,
    ]) {
      gate = next;
      expect(await run(1000)).toBe(true);
    }
    expect(notices).toEqual([]);
  });

  test("an inconclusive window read cannot release a confirmed hold", async () => {
    const target = { pid: 10, windowId: 1 };
    const front = parseDriverWindows([row(1, 2, [0, 0, 100, 100])])!;
    const switched = parseDriverWindows([row(2, 3, [0, 0, 90, 90])])!;
    const samples = [front, undefined, [], [{ ...front[0]!, z: undefined }], switched];
    let reads = 0;
    let clock = 0;
    const notices: string[] = [];
    expect(
      await holdWhileUserInTarget({
        target,
        sessionIds: [],
        gate: () => ({ userActive: true, cancelledSessions: [] }),
        windows: async () => samples[reads++],
        limitMs: 1000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        notice: ({ kind }) => notices.push(kind),
      }),
    ).toBe(true);
    expect(reads).toBe(samples.length);
    expect(notices).toEqual(["held", "released"]);
  });

  test("input to the window the user works in waits until they pause", async () => {
    const front = parseDriverWindows([row(1, 2, [0, 0, 100, 100]), row(2, 1, [0, 0, 9, 9])])!;
    let gate = { userActive: true, cancelledSessions: [] as string[] } as {
      userActive: boolean;
      holdAll?: string;
      cancelledSessions: string[];
      noYield?: true;
    };
    let clock = 0;
    const notices: unknown[] = [];
    const run = (target = { pid: 10, windowId: 1 }, limitMs = 10_000, ticks = 3) => {
      let slept = 0;
      return holdWhileUserInTarget({
        target,
        sessionIds: ["s1"],
        gate: () => gate,
        windows: async () => front,
        limitMs,
        notice: (notice) => notices.push(notice),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          if (++slept === ticks) gate = { ...gate, userActive: false };
        },
      });
    };
    // The user turned pausing off: never held.
    gate = { userActive: true, cancelledSessions: [], noYield: true } as typeof gate;
    expect(await run()).toBe(true);
    expect(notices).toEqual([]);
    gate = { userActive: true, cancelledSessions: [] };
    clock = 0;
    // Another window in front: no wait at all.
    expect(await run({ pid: 20, windowId: 2 })).toBe(true);
    expect(notices).toEqual([]);
    // The target is in front and the user is active: held, then released.
    expect(await run()).toBe(true);
    expect(notices).toEqual([
      { kind: "held", pid: 10, windowId: 1 },
      { kind: "released", pid: 10, windowId: 1 },
    ]);
    expect(clock).toBe(300);
    // Never pauses: the wait runs out and the caller refuses.
    gate = { userActive: true, cancelledSessions: [] };
    notices.length = 0;
    expect(await run(undefined, 500, 1_000)).toBe(false);
    expect(notices).toHaveLength(2);
    // Stop ends the wait at once (the gate then refuses as usual).
    gate = { userActive: true, cancelledSessions: [] };
    let stops = 0;
    const stopped = holdWhileUserInTarget({
      target: { pid: 10 },
      sessionIds: [],
      gate: () => gate,
      windows: async () => front,
      limitMs: 10_000,
      notice: () => {},
      now: () => clock,
      sleep: async () => {
        if (++stops === 2) gate = { ...gate, holdAll: "user-stop" };
      },
    });
    expect(await stopped).toBe(true);
    expect(stops).toBe(2);
  });
});
