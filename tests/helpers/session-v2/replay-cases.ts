/**
 * Replay cases for the Session v3 fold: the recorded pool, synthetic
 * regressions, and events that are not in `StreamEvent` yet.
 *
 *   for (const sample of recordedCases()) {
 *     const live = foldLive(sample);              // foldEvent + applyFoldOps per frame
 *     expect(normalize(otherPath)).toEqual(normalize(live.view));
 *   }
 *
 * A frame's `ordinal` is its position in the case, from 1. `origin` says where
 * the event came from. Recorded and adapted events retain the original
 * one-based frame, scene and pool index. A supplement names the absent
 * producer. Purely synthetic regressions do not count toward §9.1.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listChildren,
  listTurns,
  summarizeTurn,
  type FoldEvent,
  type FoldOp,
  type FoldSnapshot,
  type FoldState,
  type TurnRow,
} from "../../../packages/core/src/session/item-fold/index.js";
import type { SessionItem } from "../../../packages/core/src/protocol/session-v3-items.js";
import {
  verifyBytes,
  type Sample,
  type Scene,
} from "../../../scripts/fixtures/session-v2/validate.js";

export interface ReplayFrame {
  event: FoldEvent;
  ordinal: number;
  origin: "recorded" | "adapted" | "synthetic" | "supplement";
  source?: { scene: Scene; sampleIndex: number; frame: number };
  edits?: { path: string; value: unknown; reason: string }[];
  /** Required for a supplement. Also documents replayed copies of a frame. */
  note?: string;
}
export interface ReplayCase {
  name: string;
  sessionId: string;
  frames: ReplayFrame[];
}
export interface ReplayTurn extends TurnRow {
  /** Top-level items in display order. */
  items: SessionItem[];
  /** Items under each parent, in display order. */
  children: Record<string, SessionItem[]>;
  summary: SessionItem[];
}
export interface ReplayView {
  turns: ReplayTurn[];
  /** A keyed set with no display order: listed by (removedOrdinal, turnId, itemId). */
  removed: FoldSnapshot["removed"];
}

const poolPath = fileURLToPath(new URL("../../fixtures/session-v2/recorded.json", import.meta.url));

/** The whole pool, checked by the fixture's own validator in its compact byte form. */
export function recordedPool(): Sample[] {
  const parsed: unknown = JSON.parse(readFileSync(poolPath, "utf8"));
  return verifyBytes(Buffer.from(JSON.stringify(parsed) + "\n"));
}

function build(name: string, events: FoldEvent[], origin: ReplayFrame["origin"]): ReplayCase {
  return {
    name,
    sessionId: "replay-session",
    frames: events.map((event, index) => ({ event, ordinal: index + 1, origin })),
  };
}

export function recordedCases(): ReplayCase[] {
  return recordedPool().map((sample, sampleIndex) => {
    const replay = build(
      `${sampleIndex}:${sample.runtime}:${sample.scenes.join("+")}`,
      sample.events,
      "recorded",
    );
    for (const frame of replay.frames)
      frame.source = { scene: sample.scenes[0]!, sampleIndex, frame: frame.ordinal };
    return replay;
  });
}

export function syntheticCase(name: string, events: FoldEvent[]): ReplayCase {
  return build(name, events, "synthetic");
}

/** Insert labelled events after frame `after` (0 puts them first) and renumber. */
export function withSupplements(
  base: ReplayCase,
  additions: { after: number; event: FoldEvent; note: string }[],
): ReplayCase {
  const frames: Omit<ReplayFrame, "ordinal">[] = [];
  const add = (position: number) => {
    for (const { after, event, note } of additions)
      if (after === position) frames.push({ event, origin: "supplement", note });
  };
  add(0);
  for (const frame of base.frames) {
    frames.push(frame);
    add(frame.ordinal);
  }
  if (frames.length !== base.frames.length + additions.length)
    throw new Error("A supplement names a frame the case does not have");
  return { ...base, frames: frames.map((frame, index) => ({ ...frame, ordinal: index + 1 })) };
}

/** One frame, twelve text blocks: `block:10` must not sort before `block:2`. */
export function multiBlockCase(): ReplayCase {
  return syntheticCase("multi-block", [
    { type: "session_started", sessionId: "replay-session", promptTokens: 0, runId: "r" },
    {
      type: "assistant_message",
      message: {
        role: "assistant",
        content: Array.from({ length: 12 }, (_, n) => ({ type: "text", text: "block " + n })),
      },
      itemSource: { channel: "fileTracker", itemId: "m" },
      runId: "r",
    } as FoldEvent,
    { type: "turn_complete", reason: "completed", runId: "r" },
  ]);
}

/** Drops `undefined` and orders object keys. Arrays keep their order. */
export function normalize<T>(value: T): T {
  const sort = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(sort);
    if (!node || typeof node !== "object") return node;
    const entries = Object.entries(node as Record<string, unknown>);
    return Object.fromEntries(
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, sort(v)]),
    );
  };
  return sort(JSON.parse(JSON.stringify(value))) as T;
}

const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function removedOrder(removed: FoldSnapshot["removed"]): FoldSnapshot["removed"] {
  return [...removed].sort(
    (a, b) =>
      a.removedOrdinal - b.removedOrdinal || text(a.turnId, b.turnId) || text(a.itemId, b.itemId),
  );
}

/** The view a client builds from rows it holds, ordered by position only. */
export function viewOf(snapshot: FoldSnapshot): ReplayView {
  return {
    turns: listTurns(snapshot).map((turn) => {
      const parents = new Set<string>();
      for (const item of Object.values(snapshot.items[turn.turnId] ?? {}))
        if (item.parentItemId !== undefined) parents.add(item.parentItemId);
      return {
        ...turn,
        children: Object.fromEntries(
          Array.from(parents, (id) => [id, listChildren(snapshot, turn.turnId, id)]),
        ),
        summary: summarizeTurn(snapshot, turn.turnId),
      };
    }),
    removed: removedOrder(snapshot.removed),
  };
}

export interface LiveResult {
  view: ReplayView;
  snapshot: FoldSnapshot;
  state: FoldState;
  /** The ops each frame produced, in frame order. */
  steps: FoldOp[][];
}

/** Path 1: every event folded and applied as it arrives. `through` stops early. */
export function foldLive(sample: ReplayCase, through = sample.frames.length): LiveResult {
  const state = createFoldState(sample.sessionId);
  const snapshot = createFoldSnapshot();
  const steps = sample.frames.slice(0, through).map(({ event, ordinal }) => {
    const ops = foldEvent(state, { event, ordinal });
    applyFoldOps(snapshot, ops);
    return ops;
  });
  return { view: viewOf(snapshot), snapshot, state, steps };
}

/** Every item of a view, top-level and nested. */
export function allItems(view: ReplayView): SessionItem[] {
  return view.turns.flatMap((turn) => [...turn.items, ...Object.values(turn.children).flat()]);
}
