import { describe, expect, test } from "bun:test";
import { CuaActivityTracker, hasInputTargetCue } from "./cua-activity.js";

const WINDOW = { pid: 10, window_id: 20 };
const request = (id: number, name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

/** A read of one form: two fields, two buttons that share a word, one row. */
function form(tracker: CuaActivityTracker, id = 1) {
  tracker.begin(request(id, "get_window_state", WINDOW));
  const row = (index: number, role: string, label: string, y: number, w = 200, extra = {}) => ({
    element_index: index,
    element_token: `s00000001:${index}`,
    role,
    label,
    frame: { x: 100, y, w, h: 20 },
    parent_index: 0,
    ...extra,
  });
  tracker.finish({
    jsonrpc: "2.0",
    id,
    result: {
      structuredContent: {
        ...WINDOW,
        app_name: "Contacts",
        snapshot_id: "s00000001",
        window_bounds: { x: 50, y: 50, width: 800, height: 600 },
        screenshot_frame_valid: true,
        screenshot_width: 800,
        screenshot_height: 600,
        elements: [
          row(1, "AXTextField", "Full name", 100),
          row(2, "AXTextField", "Email", 140),
          row(3, "AXButton", "Save", 200, 60),
          row(4, "AXButton", "Save as draft", 240, 90),
          row(5, "AXButton", "Delete", 280, 60),
          row(6, "AXButton", "Delete", 320, 60),
          row(7, "AXButton", "Locked", 360, 60, { enabled: false }),
        ],
      },
    },
  });
}

const token = (index: number) => ({ element_token: `s00000001:${index}` });
const batch = (tracker: CuaActivityTracker, steps: unknown[], extra = {}, id = 2) =>
  tracker.begin(request(id, "run_steps", { ...WINDOW, steps, ...extra }))!;
const placed = (event: ReturnType<typeof batch>) =>
  event.steps!.map(({ index, action, target }) => [index, action, target?.y]);

describe("the plan of a run_steps batch", () => {
  test("every step has its own action and place, and typing stays at the field just clicked", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [
      { tool: "click", args: token(1) },
      { tool: "type_text", args: { text: "secret name" } },
      { click: token(2) },
      { type_text: { text: "secret@example.com" } },
      { tool: "press_key", key: "return" },
      { click: token(3) },
    ]);
    expect(placed(event)).toEqual([
      [0, "click", 110],
      [1, "type", 110],
      [2, "click", 150],
      [3, "type", 150],
      [4, "key", 150],
      [5, "click", 210],
    ]);
    expect(event.steps![1]).toMatchObject({ element: "text", targetSource: "element" });
    expect(event.steps![5]).toMatchObject({ element: "button" });
    expect(JSON.stringify(event)).not.toMatch(/secret|return|Save|Email/);
  });

  test("the batch starts as its first step, so that step is shown before anything is sent", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [{ click: token(3) }, { click: token(1) }]);
    expect(event).toMatchObject({
      action: "click",
      element: "button",
      target: { x: 130, y: 210 },
      batch: { total: 2 },
    });
    expect(hasInputTargetCue(event)).toBe(true);
    // One step needs no plan of its own.
    expect(batch(tracker, [{ click: token(3) }], {}, 3).steps).toBeUndefined();
  });

  test("a step that names its control is found in the last read of that window", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [
      { click: { role: "button", name: "save" } },
      { click: { role: "button", name: "draft" } },
      { click: { role: "button", name: "Delete" } },
      { click: { role: "button", name: "Delete", nth: 1 } },
      { set_value: { role: "textfield", name: "Email", value: "x" } },
      { click: { role: "link", name: "Save" } },
      { click: { role: "button", name: "Publish" } },
    ]);
    expect(placed(event)).toEqual([
      [0, "click", 210], // an exact name wins over "Save as draft"
      [1, "click", 250], // otherwise the only control containing it
      [2, "click", undefined], // two controls match: no guess
      [3, "click", 330],
      [4, "type", 150],
      [5, "click", undefined],
      [6, "click", undefined], // not on screen when the window was read
    ]);
    expect(event).toMatchObject({ target: { x: 130, y: 210 } });
  });

  test("a name is looked up only in the window or app the step belongs to", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const click = (extra: Record<string, unknown>, id: number) =>
      batch(
        tracker,
        [{ click: { role: "button", name: "Save", ...extra } }, { press_key: {} }],
        {},
        id,
      ).steps![0]!.target;
    expect(click({ pid: 11, window_id: 9 }, 2)).toBeUndefined();
    expect(click({ app: "Notes" }, 3)).toBeUndefined();
    expect(click({ app: "contacts" }, 4)).toEqual({ x: 130, y: 210 });
    expect(click({ window: "Another title" }, 5)).toBeUndefined();
  });

  test("a pixel step uses the screenshot, and nothing is placed by old frames after a scroll", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [
      { click: { x: 30, y: 40 } },
      { type_text: { text: "x" } },
      { scroll: { ...token(1), direction: "down" } },
      { click: token(3) },
      { click: { x: 30, y: 40 } },
      { click: { role: "button", name: "Save" } },
    ]);
    expect(event.steps!.map((step) => [step.target, step.targetSource])).toEqual([
      [{ x: 80, y: 90 }, "pixel"],
      [{ x: 80, y: 90 }, "pixel"],
      [{ x: 200, y: 110 }, "element"],
      [undefined, undefined],
      [undefined, undefined],
      [undefined, undefined],
    ]);
    expect(event.steps![2]).toMatchObject({ scrollDirection: "down" });
  });

  test("a key may move the focus, so later typing is not pinned to the earlier field", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [
      { click: token(1) },
      { press_key: { key: "tab" } },
      { type_text: { text: "x" } },
      { click: token(3) },
      { type_text: { text: "x" } },
    ]);
    expect(placed(event)).toEqual([
      [0, "click", 110],
      [1, "key", 110],
      [2, "type", undefined],
      [3, "click", 210],
      [4, "type", undefined], // text does not go into a button
    ]);
  });

  test("checks and skipped reads are not performed, but keep the driver's step numbers", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [
      { wait_for: { text: "Ready" } },
      { click: token(1), wait_for: { name: "Email" } },
      { get_window_state: {} },
      { click: token(3), expect: [{ text: "Saved" }] },
    ]);
    expect(placed(event)).toEqual([
      [1, "click", 110],
      [3, "click", 210],
    ]);
    // What happens first is a wait: the batch itself announces no landing.
    expect(event).toMatchObject({ action: "working", batch: { total: 3 } });
    expect(event.target).toBeUndefined();
    expect(event.steps![0]!.waitMs).toBeGreaterThan(event.steps![1]!.waitMs ?? 0);
  });

  test("each step says about how long it takes: typing by its length and pace", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(
      tracker,
      [
        { click: token(1) },
        { type_text: { text: "x".repeat(10), delay_ms: 5 } },
        { type_text: { text: "x".repeat(100), delay_ms: 5 } },
        { type_text: { text: "x".repeat(100), delay_ms: 50 } },
        { type_text: { text: "x".repeat(4_000), delay_ms: 200 } },
      ],
      { delay_ms: 700 },
    );
    const [click, short, long, slow, endless] = event.steps!.map((step) => step.ms);
    expect(click).toBeGreaterThan(200);
    expect(short).toBeLessThan(long!);
    expect(long).toBeLessThan(slow!);
    expect(endless).toBeLessThanOrEqual(60_000);
    expect(event.stepDelayMs).toBe(700);
  });

  test("a drag knows where it lets go and for how long it is under way", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [
      { click: token(1) },
      { drag: { from_x: 30, from_y: 40, to_x: 130, to_y: 40, duration_ms: 800 } },
    ]);
    expect(event.steps![1]).toMatchObject({
      action: "drag",
      target: { x: 80, y: 90 },
      drop: { x: 180, y: 90 },
      dropMs: 800,
    });
    expect(event.steps![1]!.ms).toBeGreaterThan(800);
  });

  test("a step in another window than the first one says so", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [
      { click: token(1) },
      { click: { ...token(3), pid: 10, window_id: 99 } },
      { press_key: { key: "return" } },
      { click: { ...WINDOW, x: 1, y: 1 } },
    ]);
    expect(event.steps!.map((step) => step.elsewhere ?? false)).toEqual([false, true, true, false]);
  });

  test("a disabled control is not acted on", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    const event = batch(tracker, [{ click: token(1) }, { click: token(7) }]);
    expect(event.steps![1]).toMatchObject({ action: "observe" });
    expect(event.steps![1]!.target).toBeUndefined();
  });

  test("the end reports how far the driver got", () => {
    const tracker = new CuaActivityTracker("plan");
    form(tracker);
    batch(tracker, [{ click: token(1) }, { click: token(3) }, { click: token(5) }]);
    const failed = tracker.finish({
      jsonrpc: "2.0",
      id: 2,
      result: { isError: true, structuredContent: { executed: 2, failed_step: 1, total: 3 } },
    });
    expect(failed).toMatchObject({ phase: "end", failed: true, failedStep: 1 });
    form(tracker, 3);
    batch(tracker, [{ click: token(1) }, { click: token(3) }], {}, 4);
    expect(tracker.finish({ jsonrpc: "2.0", id: 4, result: {} })).not.toHaveProperty("failedStep");
  });
});

describe("the pace of a batch follows the app", () => {
  /** A tracker with a clock, and calls that take a given time. */
  function clocked() {
    let now = 1_000;
    let id = 10;
    const tracker = new CuaActivityTracker("pace", () => now);
    const click = { click: { x: 1, y: 1 } };
    return {
      click,
      took(ms: number, name: string, args: object, result: object = { content: [] }) {
        tracker.begin(request(++id, name, { ...WINDOW, ...args }));
        now += 400; // The character's way there and the user's typing are not the driver's time.
        if (ms) tracker.dispatched(id);
        now += ms;
        tracker.finish({ jsonrpc: "2.0", id, result });
      },
      /** What the next batch expects of a click, some typing and another click. */
      next(pid = WINDOW.pid) {
        const steps = [click, { type_text: { text: "abcd" } }, click];
        return batch(tracker, steps, { pid }, ++id).steps!.map(({ ms }) => ms);
      },
    };
  }
  const usual = [330, 148, 330];

  test("what the first call takes to wake the app up is not expected again", () => {
    const { took, next } = clocked();
    expect(next()).toEqual(usual);
    // The first click in a field of a web page: half a second went into the focus.
    took(850, "click", { x: 1, y: 1 });
    expect(next()[0]).toBeLessThan(330);
    // Later ones are as quick as they look.
    took(340, "click", { x: 1, y: 1 });
    expect(next()[0]).toBeLessThan(240);
  });

  test("slow once may be a page that loads, slow twice is the app's pace, and only that app's", () => {
    const { took, next } = clocked();
    took(500, "click", { x: 1, y: 1 });
    const [known] = next();
    took(890, "click", { x: 1, y: 1 });
    const [once] = next();
    expect(once! - known!).toBeLessThan(200);
    took(890, "click", { x: 1, y: 1 });
    const [twice, typing] = next();
    expect(twice).toBeGreaterThan(560);
    // The keys themselves are not slower, only the driver's work around them.
    expect(typing).toBeLessThan(230);
    expect(next(99)).toEqual(usual);
    // One quick answer is enough to believe it is quick again.
    took(340, "click", { x: 1, y: 1 });
    expect(next()[0]).toBeLessThan(360);
  });

  test("a batch teaches without its own pauses and typing", () => {
    const { click, took, next } = clocked();
    took(1_363, "run_steps", { steps: [click, click, click], delay_ms: 300 });
    expect(next()[0]).toBeGreaterThan(180);
    expect(next()[0]).toBeLessThan(230);
    const other = clocked();
    const text = "x".repeat(100);
    other.took(100 * 17 + 80 + 150, "run_steps", { steps: [{ type_text: { text } }] });
    expect(other.next()).toEqual(usual);
  });

  test("a call that stopped, waited or never ran says nothing about the pace", () => {
    const { click, took, next } = clocked();
    took(5_000, "click", { x: 1, y: 1 }, { isError: true, content: [] });
    took(5_000, "run_steps", { steps: [{ ...click, expect: [{ text: "Done" }] }, click] });
    took(5_000, "launch_app", { name: "Notes" });
    took(5_000, "get_window_state", {});
    took(0, "click", { x: 1, y: 1 });
    expect(next()).toEqual(usual);
    // One hiccup does not turn the show into slow motion.
    took(33_000, "click", { x: 1, y: 1 });
    expect(next()[0]).toBeLessThan(900);
    // What the app did last counts most.
    took(400, "click", { x: 1, y: 1 });
    expect(next()[0]).toBeLessThan(450);
    took(400, "click", { x: 1, y: 1 });
    expect(next()[0]).toBeLessThan(320);
  });
});
