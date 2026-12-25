import { describe, expect, test } from "bun:test";
import {
  actSchedule,
  ballAt,
  ballFlight,
  cellAt,
  cellStyle,
  lookSector,
  naturalMs,
  runCellMs,
  type SpriteAct,
} from "./sprite-act";

const strike: SpriteAct = {
  cells: [
    [1, 0, 100],
    [1, 1, 100],
    [1, 2, 120],
    [1, 3, 180],
  ],
  contact: 2,
};

describe("playing an act", () => {
  test("shows each drawing for its own time and holds the last one", () => {
    const ends = actSchedule(strike);
    expect(ends).toEqual([100, 200, 320, 500]);
    expect(naturalMs(strike)).toBe(500);
    expect(cellAt(ends, false, 0)).toEqual({ index: 0, leftMs: 100 });
    expect(cellAt(ends, false, 250)).toEqual({ index: 2, leftMs: 70 });
    expect(cellAt(ends, false, 499)).toEqual({ index: 3, leftMs: 1 });
    expect(cellAt(ends, false, 900)).toEqual({ index: 3 });
  });

  test("a loop starts over", () => {
    const ends = actSchedule({ ...strike, loop: true });
    expect(cellAt(ends, true, 510)).toEqual({ index: 0, leftMs: 90 });
    expect(cellAt(ends, true, 1_250)).toEqual({ index: 2, leftMs: 70 });
  });

  test("the contact falls on the beat, whether that is early or late", () => {
    expect(actSchedule(strike, { contactMs: 120 })).toEqual([60, 120, 240, 420]);
    expect(actSchedule(strike, { contactMs: 400 })).toEqual([200, 400, 520, 700]);
  });

  test("a short stop at a step still shows whole drawings, never a flicker", () => {
    const ends = actSchedule(strike, { contactMs: 60, performMs: 210 });
    // One wind-up drawing instead of two for 30 ms each.
    expect(ends).toEqual([0, 60, 120, 210]);
    expect(cellAt(ends, false, 0)).toEqual({ index: 1, leftMs: 60 });
    // No room for the last drawing at all.
    expect(actSchedule(strike, { contactMs: 60, performMs: 120 })).toEqual([0, 60, 120, 120]);
    // More time than the act needs is not stretched into slow motion.
    expect(actSchedule(strike, { contactMs: 100, performMs: 3_000 })).toEqual([50, 100, 220, 400]);
  });

  test("running feet keep up with the ground without a blur or a slow motion", () => {
    expect(runCellMs(300, 300)).toBe(45);
    expect(runCellMs(160, 400)).toBe(70);
    expect(runCellMs(20, 400)).toBe(100);
  });
});

describe("a ball in the air", () => {
  const flight = { from: { x: 0, y: 100 }, to: { x: 200, y: 100 }, ms: 100 };

  test("hits the target on time, bounces off and comes back to wherever she is", () => {
    const hands = { x: 500, y: 300 };
    expect(ballAt(flight, 0, hands)).toMatchObject({ x: 0, y: 100 });
    const midway = ballAt(flight, 50, hands)!;
    expect(midway.x).toBeCloseTo(100);
    expect(midway.y).toBeLessThan(100);
    expect(ballAt(flight, 100, hands)).toMatchObject({ x: 200, y: 100 });
    const back = ballAt(flight, 250, hands)!;
    expect(back.x).toBeGreaterThan(200);
    expect(back.y).toBeLessThan(200);
    const almost = ballAt(flight, 399, hands)!;
    expect(Math.hypot(almost.x - 500, almost.y - 300)).toBeLessThan(10);
    // Caught.
    expect(ballAt(flight, 400, hands)).toBeUndefined();
  });
});

describe("drawing a cell", () => {
  test("puts the feet on the base feet line, scaled and mirrored about it", () => {
    const sheet = { columns: 8, rows: 11, feetY: 198, drawn: { 4: { scale: 1.2 } } };
    const style = cellStyle(sheet, [4, 1, 100], true);
    expect(style.backgroundSize).toBe("800% 1100%");
    expect(style.backgroundPosition).toBe(`${(1 / 7) * 100}% ${(4 / 10) * 100}%`);
    expect(style.transformOrigin).toBe(`50% ${(203 / 208) * 100}%`);
    expect(style.transform).toBe(`translateY(${((5 * 1.2) / 208) * 100}%) scale(-1.2, 1.2)`);
    // A row can have its own floor; without a note it is drawn as it is.
    const lying = { ...sheet, drawn: { 5: { feetY: 172 } } };
    expect(cellStyle(lying, [5, 0, 1], false).transform).toBe(
      `translateY(${(31 / 208) * 100}%) scale(1, 1)`,
    );
    expect(cellStyle(lying, [4, 0, 1], false).transform).toBe(
      `translateY(${(5 / 208) * 100}%) scale(1, 1)`,
    );
  });

  test("a ball leaves from where it is drawn, and takes longer the farther it flies", () => {
    const sheet = { columns: 8, rows: 11, feetY: 203 };
    const at = { position: { x: 100, y: 100 }, size: 200 };
    const throwTo = (x: number, y: number, flipped = false) =>
      ballFlight(sheet, 4, { x: 144, y: 104 }, at, { x, y }, flipped);
    // The sprite is 140 wide on a 192 px cell and stands 25 px above the box's bottom.
    const near = throwTo(260, 260);
    expect(near.from.x).toBeCloseTo(100 + (144 / 192) * 140);
    expect(near.from.y).toBeCloseTo(300 - 25 - ((208 - 104) / 192) * 140);
    expect(near.to).toEqual({ x: 260, y: 260 });
    expect(near.ms).toBeLessThan(throwTo(260, 700).ms);
    expect(throwTo(100, 4_000).ms).toBeLessThanOrEqual(220);
    // Mirrored about the middle of the box.
    expect(throwTo(0, 260, true).from.x).toBeCloseTo(100 + (48 / 192) * 140);
  });

  test("tells the eight directions she can look in, counter-clockwise from the right", () => {
    const from = { x: 100, y: 100 };
    const at = (x: number, y: number) => lookSector(from, { x, y });
    expect([at(200, 100), at(200, 0), at(100, 0), at(0, 0)]).toEqual([0, 1, 2, 3]);
    expect([at(0, 100), at(0, 200), at(100, 200), at(200, 200)]).toEqual([4, 5, 6, 7]);
    expect(at(200, 110)).toBe(0);
    expect(at(200, 90)).toBe(0);
  });
});
