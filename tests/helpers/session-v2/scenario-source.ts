/** Derive §9.1 inputs from public, independently validated frames only. */
import { isDeepStrictEqual } from "node:util";
import type { FoldEvent } from "../../../packages/core/src/session/item-fold/index.js";
import type { Scene } from "../../../scripts/fixtures/session-v2/validate.js";
import { recordedPool, type ReplayCase, type ReplayFrame } from "./replay-cases.js";

type Edit = NonNullable<ReplayFrame["edits"]>[number];
const pool = recordedPool();

/** Select by the capture's structural labels, never a phrase in a message or result. */
export function recordings(recorded: ReplayCase[]) {
  const whole = (scene: Scene) => {
    const matches = pool.flatMap((sample, i) => (sample.scenes.includes(scene) ? [i] : []));
    if (matches.length !== 1) throw new Error(`Ambiguous or absent scene: ${scene}`);
    return recorded[matches[0]!]!;
  };
  const clip = (scene: Scene, first: number, last = first) => {
    const frames = whole(scene).frames.slice(first - 1, last);
    if (first < 1 || !frames.length || frames.length !== last - first + 1)
      throw new Error(`Invalid clip: ${scene} ${first}..${last}`);
    return frames.map((frame) => ({ ...frame, source: { ...frame.source!, scene } }));
  };
  return { whole, clip, one: (scene: Scene, frame: number) => clip(scene, frame)[0]! };
}

// Only leaf replacements or explicit additions/deletions. Never replace an
// existing tool, message, result or other object wholesale.
function applyEdits(event: FoldEvent, edits: Edit[]): FoldEvent {
  const copy = structuredClone(event);
  const seen = new Set<string>();
  for (const { path, value, reason } of edits) {
    if (!reason.trim() || !path || path === "type" || seen.has(path))
      throw new Error(`Invalid edit: ${path}`);
    seen.add(path);
    const keys = path.split(".");
    const key = keys.pop()!;
    let parent = copy as Record<string, unknown>;
    for (const part of keys) {
      if (!Object.hasOwn(parent, part)) throw new Error(`Unknown path: ${path}`);
      parent = parent[part] as Record<string, unknown>;
    }
    if (typeof parent[key] === "object" || isDeepStrictEqual(parent[key], value))
      throw new Error(`Not a local change: ${path}`);
    if (value === undefined) delete parent[key];
    else parent[key] = typeof value === "object" ? structuredClone(value) : value;
  }
  return copy;
}

export function adapt(
  frame: ReplayFrame,
  reason: string,
  fields: Record<string, unknown>,
): ReplayFrame {
  const edits = Object.entries(fields).map(([path, value]) => ({ path, value, reason }));
  return {
    ...frame,
    origin: "adapted",
    event: applyEdits(frame.event, edits),
    edits: [...(frame.edits ?? []), ...edits],
  };
}
export function supplement(note: string, event: FoldEvent): ReplayFrame {
  return { event, note, origin: "supplement", ordinal: 0 };
}

export function sequence(name: string, ...parts: (ReplayFrame | ReplayFrame[])[]): ReplayCase {
  return {
    name,
    sessionId: "replay-session",
    frames: parts.flat().map((frame, i) => ({ ...frame, ordinal: i + 1 })),
  };
}

export interface Scenario {
  sample: ReplayCase;
  /** Inject or observe this transition immediately after this many case frames. */
  trigger: { after: number; action: string };
}
export function scenario(sample: ReplayCase, after: number, action: string): Scenario {
  return { sample, trigger: { after, action } };
}

/** Reconstruct from a different parse of the pool, independent of the scenario's objects. */
export function verifyScenario({ sample, trigger }: Scenario): void {
  if (
    !Number.isInteger(trigger.after) ||
    trigger.after < 1 ||
    trigger.after > sample.frames.length ||
    !trigger.action.trim()
  )
    throw new Error("Invalid trigger");
  let unchanged = 0;
  for (const [i, frame] of sample.frames.entries()) {
    if (frame.ordinal !== i + 1) throw new Error("Invalid frame order");
    if (frame.origin === "supplement") {
      if (!frame.note?.trim() || frame.source || frame.edits) throw new Error("Invalid supplement");
      continue;
    }
    const { source, edits = [] } = frame;
    const base = source && pool[source.sampleIndex];
    if (!source || !base?.scenes.includes(source.scene) || !base.events[source.frame - 1])
      throw new Error("Unknown recorded source");
    if (frame.origin !== (edits.length ? "adapted" : "recorded"))
      throw new Error("Incorrect frame label");
    const expected = applyEdits(base.events[source.frame - 1]!, edits);
    if (!isDeepStrictEqual(expected, frame.event))
      throw new Error(`Unmarked change in ${sample.name} frame ${frame.ordinal}`);
    if (!edits.length) unchanged++;
  }
  if (!unchanged) throw new Error("No original frames");
}
