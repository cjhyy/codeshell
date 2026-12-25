import { describe, expect, test } from "bun:test";
import { CuaActivityTracker } from "./cua-activity.js";
import { CompanionChoreographer } from "./companion-choreographer.js";
import type { CompanionOperation } from "./cua-activity-server.js";
import { NATIVE_COMPUTER_USE_INSTRUCTIONS } from "./guidance.js";
import { hiddenWorkNote } from "./hidden-work-note.js";

const WINDOW = { pid: 10, window_id: 20 };
const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: { ...WINDOW, ...args } },
});
const answer = (id: number, structuredContent: unknown = {}) => ({
  jsonrpc: "2.0",
  id,
  result: { structuredContent, content: [] },
});
const row = (index: number, role: string, y: number) => ({
  element_index: index,
  element_token: `s00000001:${index}`,
  role,
  frame: { x: 100, y, w: 400, h: 40 },
});

/** A window as the driver reads it: an editor with a font-size box. */
function reading(tracker: CuaActivityTracker, ...rows: ReturnType<typeof row>[]) {
  tracker.begin(call(1, "get_window_state"));
  tracker.finish(
    answer(1, {
      ...WINDOW,
      snapshot_id: "s00000001",
      window_bounds: { x: 80, y: 60, width: 600, height: 500 },
      elements: rows,
    }),
  );
}

describe("input that names no control", () => {
  test("text and keys go to the only text field of the window, also after it came to the front", () => {
    const tracker = new CuaActivityTracker("t");
    reading(tracker, row(1, "AXTextArea", 200), row(2, "AXComboBox", 90));
    tracker.begin(call(2, "bring_to_front"));
    tracker.finish(answer(2, { activated: true }));
    const typed = tracker.begin(
      call(3, "run_steps", {
        steps: [{ type_text: { text: "a" } }, { press_key: { key: "up" } }],
      }),
    )!;
    expect(typed.steps!.map(({ target }) => target)).toEqual([
      { x: 300, y: 220 },
      { x: 300, y: 220 },
    ]);
    expect(typed.targetSource).toBe("element");
  });

  test("two fields leave it open which one has the focus", () => {
    const tracker = new CuaActivityTracker("t");
    reading(tracker, row(1, "AXTextField", 200), row(2, "AXTextField", 300));
    expect(tracker.begin(call(2, "type_text", { text: "a" }))!.target).toBeUndefined();
  });

  test("a window brought to the front hides nobody", () => {
    const tracker = new CuaActivityTracker("t");
    expect(tracker.begin(call(1, "bring_to_front"))).toMatchObject({
      action: "working",
      capture: false,
    });
  });
});

function stage() {
  const placed: Array<{ x: number; y: number } | undefined> = [];
  const choreographer = new CompanionChoreographer({
    now: () => 0,
    setTimer: () => 0,
    clearTimer: () => {},
    suppressed: () => false,
    place: (point) => placed.push(point),
    stand: (point) => placed.push(point),
    roam: () => {},
    beginGesture: () => {},
    hideForCapture: async () => {},
    publish: () => {},
  });
  const input = async (id: string, patch: Partial<CompanionOperation>) => {
    const operation = { id, action: "type", capture: false, pid: 10, windowId: 20, ...patch };
    await choreographer.receive({ ...operation, phase: "start" } as CompanionOperation);
    await choreographer.receive({ ...operation, phase: "end" } as CompanionOperation);
  };
  return { placed, input };
}

describe("where she works without a target", () => {
  const window = { x: 100, y: 50, width: 600, height: 400 };
  const inside = (point?: { x: number; y: number }) =>
    !!point && point.x > 100 && point.x < 700 && point.y > 50 && point.y < 450;

  test.each(["type", "key", "working"] as const)("%s takes her to the window", async (action) => {
    const { placed, input } = stage();
    await input("a", { action, window });
    expect(inside(placed.at(-1))).toBe(true);
  });

  test("she stays where she is once she works in that window", async () => {
    const { placed, input } = stage();
    await input("a", { window, target: { x: 300, y: 200 }, targetSource: "element" });
    await input("b", { action: "key", window });
    await input("c", { action: "key", window });
    expect(placed.filter(Boolean)).toEqual([{ x: 300, y: 200 }]);
  });

  test("a covered window is not gone to", async () => {
    const { placed, input } = stage();
    await input("a", { window, visibility: "hidden" });
    expect(placed.filter(Boolean)).toEqual([]);
  });
});

test("work in sight is the default, and the user can have it otherwise", () => {
  expect(NATIVE_COMPUTER_USE_INSTRUCTIONS).toContain("bring_to_front once");
  expect(NATIVE_COMPUTER_USE_INSTRUCTIONS).not.toContain("Prefer element-based background input");
});

test("an answer about a covered window says so", () => {
  const response = answer(1);
  const noted = hiddenWorkNote(response) as typeof response & { result: { content: any[] } };
  expect(noted.result.content.at(-1).text).toContain("bring_to_front");
  expect(hiddenWorkNote({ jsonrpc: "2.0", id: 1, error: {} })).toBeUndefined();
});
