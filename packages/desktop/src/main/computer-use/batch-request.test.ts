import { describe, expect, test } from "bun:test";
import {
  cursorAnswer,
  declaredStepPause,
  pacedBatch,
  withCursorNote,
  withoutCursorSteps,
} from "./batch-request.js";

const batch = (args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "run_steps", arguments: args },
});
const steps = (request: any) => request.params.arguments.steps;
const click = { click: { element_token: "s00000001:1" } };
const move = { move_cursor: { x: 5, y: 6 } };
const READ = { get_window_state: {} };

describe("a batch on its way to the driver", () => {
  test("gets a pause between its actions unless the caller chose one", () => {
    const paced = pacedBatch(batch({ pid: 7, steps: [click, click] }), 300) as any;
    expect(paced.params.arguments).toEqual({ pid: 7, steps: [click, click], delay_ms: 300 });
    for (const args of [
      { steps: [click, click], delay_ms: 0 },
      { steps: [click, click], delay_ms: 1_500 },
      { steps: [click] },
      { steps: [click, { wait_for: { text: "ok" } }] },
      { steps: "unreadable" },
    ])
      expect(pacedBatch(batch(args), 300)).toBeUndefined();
    const single = { ...batch({}), params: { name: "click", arguments: {} } };
    expect(pacedBatch(single, 300)).toBeUndefined();
  });

  test("a long batch shares a bounded pause: the driver ends a batch after 60 s", () => {
    const pause = (count: number) =>
      (pacedBatch(batch({ steps: Array(count).fill(click) }), 300) as any).params.arguments
        .delay_ms;
    expect(pause(11)).toBe(300);
    expect(pause(64)).toBe(47);
  });

  test("gets only a pause the driver says it can make: it refuses arguments it does not know", () => {
    const listed = (properties: object, name = "run_steps") => ({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [{ name: "click" }, { name, inputSchema: { properties } }] },
    });
    expect(declaredStepPause(listed({ delay_ms: { maximum: 2_000 } }))).toBe(300);
    expect(declaredStepPause(listed({ delay_ms: {} }))).toBe(300);
    expect(declaredStepPause(listed({ delay_ms: { maximum: 100 } }))).toBe(100);
    expect(declaredStepPause(listed({ pause: {} }))).toBe(0);
    // Another page of the list says nothing about it.
    expect(declaredStepPause(listed({}, "drag"))).toBeUndefined();
    expect(declaredStepPause({ jsonrpc: "2.0", id: 1, error: {} })).toBeUndefined();
    expect(pacedBatch(batch({ steps: [click, click] }), 0)).toBeUndefined();
  });

  test("carries no cursor move: the driver cannot make one and would stop there", () => {
    const { request, moves } = withoutCursorSteps(
      batch({
        pid: 7,
        steps: [click, move, { tool: "move_cursor", args: { x: 1, y: 2 } }, click],
      }),
    )!;
    // A read in the middle is skipped by the driver, so every later step keeps its number.
    expect(steps(request)).toEqual([click, READ, READ, click]);
    expect(moves).toEqual([1, 2]);
  });

  test("keeps the checks that came with a cursor move", () => {
    const wait_for = { role: "button", name: "Go" };
    const { request } = withoutCursorSteps(
      batch({ steps: [click, { ...move, wait_for, timeout_ms: 900 }, click] }),
    )!;
    expect(steps(request)).toEqual([click, { wait_for, timeout_ms: 900 }, click]);
  });

  test("a move at the end is dropped: a read there would be an observation", () => {
    const { request, moves } = withoutCursorSteps(batch({ steps: [click, move, move] }))!;
    expect(steps(request)).toEqual([click]);
    expect(moves).toEqual([1, 2]);
  });

  test("nothing but cursor moves leaves nothing to send", () => {
    const only = withoutCursorSteps(batch({ steps: [move, move] }))!;
    expect(only.request).toBeUndefined();
    expect(withoutCursorSteps(batch({ steps: [click, click] }))).toBeUndefined();
    // The whole-desktop pointer is the user's own; that call is refused elsewhere.
    expect(
      withoutCursorSteps(
        batch({ steps: [click, { move_cursor: { x: 1, y: 2, scope: "desktop" } }] }),
      ),
    ).toBeUndefined();
  });

  test("the answer says what did not happen, and leaves the driver's own words alone", () => {
    const content = [{ type: "text", text: "run_steps: 4/4 steps ok" }];
    const answered = withCursorNote({ jsonrpc: "2.0", id: 1, result: { content } }, [1, 2]) as any;
    expect(answered.result.content[0]).toEqual(content[0]);
    expect(answered.result.content[1].text).toMatch(/steps 2, 3 .*received no pointer/);
    const local = cursorAnswer(9) as any;
    expect(local).toMatchObject({ jsonrpc: "2.0", id: 9 });
    expect(local.result.isError).toBeUndefined();
    expect(local.result.content[0].text).toMatch(/received no pointer/);
    expect(withCursorNote({ jsonrpc: "2.0", id: 1, error: { code: 1 } }, [1])).toBeUndefined();
  });
});
