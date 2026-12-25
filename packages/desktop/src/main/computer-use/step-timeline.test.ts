import { describe, expect, test } from "bun:test";
import type { CuaStepCue } from "./batch-plan.js";
import { catchUpTimeline, STEP_REACH_MS, stepMoments, stepTimeline } from "./step-timeline.js";

const step = (index: number, over: Partial<CuaStepCue> = {}): CuaStepCue => ({
  index,
  action: "click",
  target: { x: index * 100, y: 0 },
  ms: 330,
  ...over,
});
const three = [step(0), step(1), step(2)];

describe("the pace of a batch", () => {
  test("she reaches each step in time for the driver's input there", () => {
    const beats = stepTimeline(three, 300);
    expect(beats.map((beat) => beat.position)).toEqual([0, 1, 2]);
    for (const [index, beat] of beats.entries()) {
      const input = index * 630 + STEP_REACH_MS;
      if (index === 0) continue;
      // Leaves after the last contact, arrives before this one with time to wind up.
      expect(beat.at).toBeGreaterThan(input - 630);
      expect(beat.at + beat.arriveMs!).toBeLessThan(input);
      expect(beat.at + beat.arriveMs!).toBeGreaterThan(input - 260);
    }
  });

  test("one step runs into the next: its gesture fits before she has to leave", () => {
    for (const delay of [0, 300]) {
      const beats = stepTimeline(three, delay);
      for (const [index, beat] of beats.slice(0, -1).entries()) {
        const over = beat.at + (beat.arriveMs ?? 0) + beat.performMs!;
        expect(Math.abs(over - beats[index + 1]!.at)).toBeLessThanOrEqual(1);
      }
      expect(beats.at(-1)!.performMs).toBeUndefined();
    }
  });

  test("a long pause is spent at the last place, not on a slow trip", () => {
    const [, second] = stepTimeline(three, 1_800);
    expect(second!.arriveMs).toBeLessThan(600);
    expect(second!.at).toBeGreaterThan(1_200);
  });

  test("typing is not cut short, and stops when the text is in", () => {
    const beats = stepTimeline([step(0), step(1, { action: "type", ms: 1_000 }), step(2)], 700);
    const typed = 330 + 700 + 1_000;
    expect(beats[2]!.at).toBeGreaterThanOrEqual(typed);
    expect(beats[1]!.settleAt).toBeGreaterThanOrEqual(typed - 100);
    expect(beats[1]!.settleAt).toBeLessThan(beats[2]!.at);
    // Going straight on needs no separate stop.
    const quick = stepTimeline([step(0), step(1, { action: "type", ms: 1_000 }), step(2)], 100);
    expect(quick[1]!.settleAt).toBeUndefined();
  });

  test("a check before a step delays her as it delays the driver", () => {
    // Far enough apart that neither trip has to be shortened.
    const plain = stepTimeline(three, 600);
    const waiting = stepTimeline([step(0), step(1, { waitMs: 250 }), step(2)], 600);
    expect(waiting[1]!.at - plain[1]!.at).toBe(250);
    expect(waiting[2]!.at - plain[2]!.at).toBe(250);
    // Checks ahead of the very first step: she does not stand there long before it.
    const first = stepTimeline([step(1, { waitMs: 1_000 }), step(2)], 300);
    expect(first[0]!.at).toBeGreaterThan(500);
  });

  test("steps the driver has already finished are caught up briskly, none skipped", () => {
    const beats = catchUpTimeline(three, [1, 2]);
    expect(beats.map((beat) => beat.position)).toEqual([1, 2]);
    expect(beats[0]!.at).toBe(0);
    expect(beats[1]!.at).toBeGreaterThanOrEqual(400);
    expect(beats[1]!.at).toBeLessThanOrEqual(600);
    expect(beats.every((beat) => beat.arriveMs! >= 180 && beat.performMs! >= 200)).toBe(true);
  });

  test("the first step has no trip of its own: the input waited for her", () => {
    const [first] = stepTimeline(three, 300);
    expect(first).toMatchObject({ at: 0, contactMs: STEP_REACH_MS });
    expect(first!.arriveMs).toBeUndefined();
  });

  test("the gesture meets the input", () => {
    for (const [index, beat] of stepTimeline(three, 300).entries())
      expect(beat.at + (beat.arriveMs ?? 0) + beat.contactMs).toBe(index * 630 + STEP_REACH_MS);
  });

  test("a driver quicker than any gesture never asks for a trip into the past", () => {
    for (const beat of stepTimeline(three.map((cue) => ({ ...cue, ms: 0 }))))
      expect(Math.min(beat.arriveMs ?? 0, beat.contactMs, beat.performMs ?? 0)).toBeGreaterThan(-1);
  });

  test("a drag lets go when the driver does, and the show ends after its last beat", () => {
    const drag = step(1, { action: "drag", drop: { x: 9, y: 9 }, dropMs: 500, ms: 800 });
    const moments = stepMoments(stepTimeline([step(0), drag, step(2)], 300));
    expect(moments.map(({ kind, beat }) => [kind, beat.position])).toEqual([
      ["step", 0],
      ["step", 1],
      ["drop", 1],
      ["step", 2],
    ]);
    const { at, beat } = moments[2]!;
    expect(at).toBe(630 + STEP_REACH_MS);
    expect(beat.dropMs).toBe(500);
    const rest = stepMoments(catchUpTimeline([step(0), drag, step(2)], [1, 2]), true);
    expect(rest.map(({ kind }) => kind)).toEqual(["step", "drop", "step", "end"]);
    expect(rest.at(-1)!.at).toBeLessThan(1_100);
  });
});
