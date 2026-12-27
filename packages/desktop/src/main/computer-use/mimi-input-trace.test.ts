import { describe, expect, test } from "bun:test";
import { createMimiInputTrace } from "./mimi-input-trace";

function setup() {
  let now = 1_000;
  const logs: Array<{ event: string; data: any }> = [];
  const trace = createMimiInputTrace({
    log: (event, data) => logs.push({ event, data }),
    now: () => now,
    snapshot: () => ({ visible: true }),
  });
  const move = (count: number, everyMs: number) => {
    for (let i = 0; i < count; i++) {
      now += everyMs;
      trace.sent("mouseMove");
    }
  };
  return { logs, trace, move, wait: (ms: number) => (now += ms) };
}
const names = (logs: Array<{ event: string }>) => logs.map((entry) => entry.event);

describe("Mimi input trace", () => {
  test("reports lost input once, with what led up to it, then its recovery", () => {
    const { logs, trace, move, wait } = setup();
    trace.received();
    trace.note("ignore_mouse", { ignore: false });
    wait(500);
    trace.event("occlusion", { visible: false });
    move(100, 50);
    expect(names(logs)).toEqual(["mimi_companion_occlusion", "mimi_companion_input_lost"]);
    const lost = logs[1]!.data;
    expect(lost.visible).toBe(true);
    expect(lost.sinceLastReceiptMs).toBeGreaterThan(2_000);
    expect(lost.recent.map((entry: any) => entry.event)).toEqual(["ignore_mouse", "occlusion"]);
    expect(lost.recent[0].agoMs - lost.recent[1].agoMs).toBe(500);

    trace.received();
    expect(names(logs).at(-1)).toBe("mimi_companion_input_restored");
    trace.received();
    expect(logs).toHaveLength(3);
  });

  test("stays quiet while the page keeps answering", () => {
    const { logs, trace, move } = setup();
    for (let i = 0; i < 20; i++) {
      move(10, 50);
      trace.received();
    }
    expect(logs).toEqual([]);
  });

  test("moves the page left unreported before a pause do not count as lost", () => {
    const { logs, trace, move, wait } = setup();
    trace.received();
    move(40, 10);
    wait(60_000);
    move(5, 10);
    expect(logs).toEqual([]);
  });

  test("a new window starts clean and history stays bounded", () => {
    const { logs, trace, move } = setup();
    move(100, 50);
    trace.reset();
    trace.received();
    expect(names(logs)).toEqual(["mimi_companion_input_lost"]);
    for (let i = 0; i < 500; i++) trace.note("ignore_mouse");
    move(100, 50);
    expect(logs.at(-1)!.data.recent).toHaveLength(60);
    expect(logs.at(-1)!.data.sinceLastReceiptMs).toBeGreaterThan(0);
  });
});
