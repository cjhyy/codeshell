import { COMPANION_CELL } from "../../../shared/mimi-companion";
import type { SpriteAct, SpriteSheet } from "./sprite-act";

/** Moves a character pack can add on top of the base atlas. */
export const PACK_MOVES = ["sit-type", "kick", "poke", "lie-wait"] as const;
export type PackMoveName = (typeof PACK_MOVES)[number];

export interface PackMove {
  row: number;
  frames: number;
  frameMs: number;
  /** Loops while its operation runs; otherwise plays once and holds. */
  loop: boolean;
  /** Frame on which the paw or foot meets the target. */
  contact?: number;
  /** Where the feet (or seat, or belly) rest in this row's cells. */
  feetY: number;
  /** Drawn size relative to the base atlas, so the head stays the same size. */
  scale: number;
  /** "right" art is mirrored to face a target on the left. */
  facing: "front" | "right";
}

/** A data-only character pack: one atlas of 192x208 cells plus its moves.
 * See docs/mimi-character-pack-guideline.md. */
export interface CharacterPack {
  version: 1;
  atlas: string;
  columns: number;
  rows: number;
  cell: { width: number; height: number };
  moves: Partial<Record<PackMoveName, PackMove>>;
}

const int = (value: unknown, min: number, max: number): value is number =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** Strict: a pack that does not fit its own atlas is a build error. */
export function parseCharacterPack(raw: unknown): CharacterPack {
  const pack = raw as CharacterPack;
  if (!pack || pack.version !== 1 || typeof pack.atlas !== "string")
    throw new Error("character pack: version 1 with an atlas is required");
  if (!int(pack.columns, 1, 16) || !int(pack.rows, 1, 32))
    throw new Error("character pack: invalid grid");
  if (pack.cell?.width !== COMPANION_CELL.width || pack.cell?.height !== COMPANION_CELL.height)
    throw new Error("character pack: cells must be 192x208");
  const moves: CharacterPack["moves"] = {};
  for (const [name, move] of Object.entries(pack.moves ?? {})) {
    if (!(PACK_MOVES as readonly string[]).includes(name))
      throw new Error(`character pack: unknown move ${name}`);
    if (
      !int(move.row, 0, pack.rows - 1) ||
      !int(move.frames, 1, pack.columns) ||
      !int(move.frameMs, 40, 1000) ||
      typeof move.loop !== "boolean" ||
      (move.contact !== undefined && !int(move.contact, 0, move.frames - 1)) ||
      !int(move.feetY, 1, COMPANION_CELL.height) ||
      typeof move.scale !== "number" ||
      !(move.scale >= 0.5 && move.scale <= 2) ||
      (move.facing !== "front" && move.facing !== "right")
    )
      throw new Error(`character pack: invalid move ${name}`);
    moves[name as PackMoveName] = move;
  }
  return { ...pack, moves };
}

/** A pack's moves as acts, with the floor and size each of its rows needs. */
export function packActs(pack: CharacterPack): {
  sheet: SpriteSheet;
  acts: Record<string, SpriteAct>;
} {
  const acts: Record<string, SpriteAct> = {};
  const drawn: Record<number, { scale: number; feetY: number }> = {};
  for (const [name, move] of Object.entries(pack.moves)) {
    drawn[move.row] = { scale: move.scale, feetY: move.feetY };
    acts[name] = {
      performer: true,
      cells: Array.from({ length: move.frames }, (_, column) => [move.row, column, move.frameMs]),
      ...(move.loop ? { loop: true as const } : {}),
      ...(move.contact === undefined ? {} : { contact: move.contact }),
      ...(move.facing === "right" ? { facing: "right" as const } : {}),
    };
  }
  const { columns, rows } = pack;
  return { sheet: { columns, rows, feetY: COMPANION_CELL.feetY, drawn }, acts };
}
