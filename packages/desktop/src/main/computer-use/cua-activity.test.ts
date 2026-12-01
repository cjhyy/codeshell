import { describe, expect, test } from "bun:test";
import { CuaActivityTracker, cuaElementKind } from "./cua-activity.js";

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
    // Screenshot pixels are not a token: they wait for the native cursor.
    expect(
      tracker.begin(request(5, "click", { pid: 10, window_id: 20, x: 50, y: 50 }))?.targetSource,
    ).toBeUndefined();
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
      window: { x: 100, y: 200, width: 800, height: 600 },
      target: { x: 340, y: 300 },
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
    now += 15_001;
    expect(tracker.begin(request(10, "type_text", args))?.avoidRect).toBeUndefined();
    observe(tracker, 11);
    observe(tracker, 12, { elements: [] });
    expect(tracker.begin(request(13, "type_text", args))?.avoidRect).toBeUndefined();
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
    now += 15_001;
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
    ).toBe(true);
    expect(tracker.begin(request(11, "click", { debug_image_out: "private" }))?.capture).toBe(true);
    // A batch hides the character only when its end-of-batch read takes pixels.
    const batch = { steps: [{ click: { element_token: "s00000001:1" } }] };
    const plain = tracker.begin(request(12, "run_steps", batch));
    expect(plain).toMatchObject({ action: "working", capture: false, lane: "background" });
    expect(
      tracker.begin(request(13, "run_steps", { ...batch, observe: { include_screenshot: true } }))
        ?.capture,
    ).toBe(true);
    expect(tracker.begin(request(14, "run_steps", { ...batch, observe: {} }))?.capture).toBe(false);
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
    tracker.begin(request(1, "get_window_state"));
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
