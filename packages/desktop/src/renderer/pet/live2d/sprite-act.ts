/** Playing a sprite performance: which drawing is shown when, and how it is
 * put on the floor. Pure; the actor owns the clock. */
import {
  COMPANION_CELL,
  COMPANION_SPRITE_BOTTOM,
  companionWidth,
} from "../../../shared/mimi-companion";
import type { Point } from "./companion-motion";

/** One drawing: atlas row and column, and how long it is held (ms). */
export type SpriteCell = readonly [row: number, column: number, ms: number];

/** A short performance made of drawings from one of the character's atlases. */
export interface SpriteAct {
  cells: readonly SpriteCell[];
  /** Drawn in the performer atlas instead of the base one. */
  performer?: true;
  loop?: true;
  /** The drawing in which the target is touched, or the ball leaves for it. */
  contact?: number;
  /** Middle of the ball in that drawing (cell pixels): it flies to the target. */
  ball?: Point;
  /** What is left of a drawing (a clip path) while its ball is in the air. */
  withoutBall?: Readonly<Record<number, string>>;
  /** The drawings look this way, and are mirrored toward the other. */
  facing?: "left" | "right";
}

/** The time a performance has: when it touches the target, and in all. */
export interface ActTempo {
  contactMs: number;
  performMs?: number;
}

/** A drawing seen for less than this only flickers. */
const SHORTEST_CELL_MS = 45;
const RUN_STRIDE = 28;
const LONGEST_RUN_CELL_MS = 100;

export const naturalMs = (act: SpriteAct) => act.cells.reduce((sum, [, , ms]) => sum + ms, 0);

/** `ms` spread over the drawings as they were, leaving out what would flicker. */
function share(cells: readonly number[], ms: number, keep: "first" | "last"): number[] {
  const count = Math.min(cells.length, Math.max(1, Math.floor(ms / SHORTEST_CELL_MS)));
  const shown = (index: number) =>
    keep === "first" ? index < count : index >= cells.length - count;
  const natural = cells.reduce((sum, cell, index) => sum + (shown(index) ? cell : 0), 0);
  return cells.map((cell, index) => (shown(index) ? (cell / natural) * ms : 0));
}

/** When each drawing gives way to the next, counted from the start of the act.
 * With a tempo the contact falls on its beat and the rest fits in what is
 * left, unless there is more time than the act needs. */
export function actSchedule(act: SpriteAct, tempo?: ActTempo): number[] {
  let lengths = act.cells.map(([, , ms]) => ms);
  const { contact } = act;
  if (tempo && contact !== undefined) {
    const before = share(lengths.slice(0, contact), tempo.contactMs, "last");
    let after = lengths.slice(contact);
    const left = tempo.performMs === undefined ? Infinity : tempo.performMs - tempo.contactMs;
    if (after.reduce((sum, ms) => sum + ms, 0) > left) after = share(after, left, "first");
    lengths = [...before, ...after];
  }
  let end = 0;
  return lengths.map((ms) => (end += ms)).map(Math.round);
}

/** The drawing on stage, and how long it stays. No `leftMs`: it is held. */
export function cellAt(
  ends: readonly number[],
  loop: boolean,
  elapsedMs: number,
): { index: number; leftMs?: number } {
  const total = ends.at(-1) ?? 0;
  const at = loop && total > 0 ? elapsedMs % total : elapsedMs;
  const index = ends.findIndex((end) => at < end);
  return index < 0 ? { index: ends.length - 1 } : { index, leftMs: ends[index]! - at };
}

/** How long a running drawing is held so that the feet fit the speed. */
export function runCellMs(distance: number, tripMs: number): number {
  const ms = (RUN_STRIDE * tripMs) / Math.max(1, distance);
  return Math.round(Math.min(LONGEST_RUN_CELL_MS, Math.max(SHORTEST_CELL_MS, ms)));
}

/** Which of the eight directions `to` lies in, counter-clockwise from the
 * right of the screen (0 right, 2 up, 4 left, 6 down). */
export function lookSector(from: Point, to: Point): number {
  const angle = Math.atan2(from.y - to.y, to.x - from.x);
  return (Math.round(angle / (Math.PI / 4)) + 8) % 8;
}

export interface SpriteSheet {
  columns: number;
  rows: number;
  /** Where the feet rest in this atlas's cells. */
  feetY: number;
  /** Rows drawn at another size or height than the rest. The scale keeps the
   * head the same size from act to act. */
  drawn?: Readonly<Record<number, { scale?: number; feetY?: number }>>;
}

const rowOf = (sheet: SpriteSheet, row: number) => ({
  scale: sheet.drawn?.[row]?.scale ?? 1,
  feetY: sheet.drawn?.[row]?.feetY ?? sheet.feetY,
});

/** Background and transform that draw a cell with its feet on the floor. */
export function cellStyle(sheet: SpriteSheet, [row, column]: SpriteCell, flipped: boolean) {
  const { height, feetY } = COMPANION_CELL;
  const drawn = rowOf(sheet, row);
  const { scale } = drawn;
  const shift = (((feetY - drawn.feetY) * scale) / height) * 100;
  return {
    backgroundSize: `${sheet.columns * 100}% ${sheet.rows * 100}%`,
    backgroundPosition: `${(column / Math.max(1, sheet.columns - 1)) * 100}% ${(row / Math.max(1, sheet.rows - 1)) * 100}%`,
    transformOrigin: `50% ${(feetY / height) * 100}%`,
    transform: `translateY(${shift}%) scale(${flipped ? -scale : scale}, ${scale})`,
  };
}

export interface BallFlight {
  from: Point;
  to: Point;
  ms: number;
}

const BALL_MS_PER_POINT = 0.45;
const BALL_RETURN_MS = 300;

/** From where the ball is drawn in this row to `target`, on the surface. */
export function ballFlight(
  sheet: SpriteSheet,
  row: number,
  ball: Point,
  box: { position: Point; size: number },
  target: Point,
  flipped: boolean,
): BallFlight {
  const width = companionWidth(box.size);
  const unit = width / COMPANION_CELL.width;
  const { scale, feetY } = rowOf(sheet, row);
  const dx = (ball.x - COMPANION_CELL.width / 2) * scale * unit;
  const margin = COMPANION_CELL.height - COMPANION_CELL.feetY;
  const floor = box.position.y + box.size - COMPANION_SPRITE_BOTTOM - margin * unit;
  const from = {
    x: box.position.x + width / 2 + (flipped ? -dx : dx),
    y: floor - (feetY - ball.y) * scale * unit,
  };
  const distance = Math.hypot(target.x - from.x, target.y - from.y);
  const ms = Math.round(Math.min(220, Math.max(80, distance * BALL_MS_PER_POINT)));
  return { from, to: target, ms };
}

/** A lob from `a` to `b`, `lift` above the straight line at its middle. */
const lob = (a: Point, b: Point, share: number, lift: number): Point => ({
  x: a.x + (b.x - a.x) * share,
  y: a.y + (b.y - a.y) * share - 4 * lift * share * (1 - share),
});

/** Where a thrown ball is: on its way to the target, then bouncing back into
 * her hands, wherever they are by then. Undefined once it is caught. */
export function ballAt(
  { from, to, ms }: BallFlight,
  elapsedMs: number,
  hands: Point,
): (Point & { turn: number }) | undefined {
  const out = Math.max(0, elapsedMs) / ms;
  if (out <= 1) {
    const lift = Math.hypot(to.x - from.x, to.y - from.y) * 0.08;
    return { ...lob(from, to, out, lift), turn: out * 360 };
  }
  const back = (elapsedMs - ms) / BALL_RETURN_MS;
  if (back >= 1) return undefined;
  const lift = Math.max(36, Math.hypot(hands.x - to.x, hands.y - to.y) * 0.25);
  return { ...lob(to, hands, back, lift), turn: -back * 540 };
}
