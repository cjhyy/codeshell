import type { MimiCompanionElement } from "../../../shared/mimi-companion";
import {
  FALLBACK_POSE,
  INTENSITIES,
  parseAtomRef,
  type AtomRef,
  type AtomSpec,
  type Direction,
  type Intensity,
  type MotionAction,
  type MotionProfile,
  type Range,
  type RuleSpec,
  type RunOutcome,
  type SegmentKind,
} from "./motion-profile";

/**
 * Picks the atoms for one segment (design §6.2.2). Deterministic given the
 * context and `lastPicks`: the rule decides the kind of action, the seeded
 * RNG only chooses among equivalent atoms in a `oneOf`, plus `maybe` flourishes.
 */
export interface SegmentContext {
  segment: SegmentKind;
  runId: string;
  step: number;
  action?: MotionAction;
  element?: MimiCompanionElement;
  distance?: number;
  direction?: Direction;
  crossWindow?: boolean;
  /** Consecutive operations on the same control or spot, starting at 1. */
  repeat?: number;
  /** Expected length of a sustained operation (typing: estimated from length). */
  durationMs?: number;
  visibility: "visible" | "background";
  resumedFromHold?: boolean;
  stage?: string;
  outcome?: RunOutcome;
}
export interface Beat {
  name: string;
  atMs: number;
  everyMs?: number;
}
export interface SegmentLike {
  durationMs: number | null;
  beats: Beat[];
  context: SegmentContext;
}
/** Last pick per `oneOf` group (keyed by its candidates); feed back next time. */
export type LastPicks = Readonly<Record<string, string>>;
export interface ComposeOptions {
  intensity?: Intensity;
  reducedMotion?: boolean;
  lastPicks?: LastPicks;
}
export interface ComposedAtom {
  name: string;
  spec: AtomSpec;
  beat: string;
  /** Offset from the segment start. */
  atMs: number;
  /** Repeat every this many ms while the atom lives (`@every:ms`). */
  everyMs?: number;
  /** null: until interrupted (loops, open segments). */
  durationMs: number | null;
  /** Modifier weight (strength × exaggeration, capped in total) or 1. */
  weight: number;
  /** Emitter particle count after exaggeration and the cap. */
  count?: number;
  /** Sound-effect word. */
  word?: string;
}
export interface Composition {
  /** Index of the matched rule, -1 for the built-in fallback. */
  rule: number;
  ruleId?: string;
  path?: ComposedAtom;
  pose: ComposedAtom;
  modifiers: ComposedAtom[];
  emitters: ComposedAtom[];
  fx: ComposedAtom[];
  sfx: ComposedAtom[];
  overlays: ComposedAtom[];
  picks: LastPicks;
}

export const PARTICLE_CAP = 24;
export const MAX_MODIFIER_WEIGHT = 1.5;
export const ELEMENT_TAIL_MAX_MS = 400;

/** FNV-1a: a stable 32-bit hash of a string. */
export function hashString(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}
/** mulberry32: a tiny seeded PRNG returning [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const inRange = (value: number | undefined, [min, max]: Range) =>
  value !== undefined && (min === null || value >= min) && (max === null || value < max);
const listed = <T>(value: T | undefined, want: T | T[] | undefined) =>
  want === undefined ||
  (value !== undefined && (Array.isArray(want) ? want.includes(value) : want === value));

export function ruleMatches(rule: RuleSpec, ctx: SegmentContext): boolean {
  if (rule.segment !== ctx.segment || !listed(ctx.action, rule.action)) return false;
  const w = rule.when;
  if (!w) return true;
  return (
    listed(ctx.element, w.element) &&
    listed(ctx.direction, w.direction) &&
    listed(ctx.stage, w.stage) &&
    listed(ctx.outcome, w.outcome) &&
    (w.visibility === undefined || w.visibility === ctx.visibility) &&
    (w.crossWindow === undefined || w.crossWindow === Boolean(ctx.crossWindow)) &&
    (w.resumedFromHold === undefined || w.resumedFromHold === Boolean(ctx.resumedFromHold)) &&
    (!w.distance || inRange(ctx.distance, w.distance)) &&
    (!w.step || inRange(ctx.step, w.step)) &&
    (!w.repeat || inRange(ctx.repeat, w.repeat)) &&
    (!w.durationMs || inRange(ctx.durationMs, w.durationMs))
  );
}

/** Element-level effects: they outlive their operation by at most the tail. */
export const elementAnchored = (spec: AtomSpec) =>
  (spec.kind === "overlay" ||
    spec.kind === "fx" ||
    spec.kind === "sfx" ||
    spec.kind === "emitter") &&
  (spec.anchor === "element" || spec.anchor === "target" || spec.anchor === "contact");

export function compose(
  segment: SegmentLike,
  profile: MotionProfile,
  options: ComposeOptions = {},
): Composition {
  const ctx = segment.context;
  const index = profile.rules.findIndex((rule) => ruleMatches(rule, ctx));
  const rule = profile.rules[index];
  const random = seededRandom(hashString(`${ctx.runId}|${ctx.step}|${index}`));
  const picks: Record<string, string> = { ...options.lastPicks };
  const refs: AtomRef[] = [];
  for (const entry of rule?.use ?? []) {
    if (typeof entry === "string") refs.push(entry);
    else if ("oneOf" in entry) {
      const choices = entry.oneOf.map((c) =>
        Array.isArray(c) ? c : ([c, 1] as [AtomRef, number]),
      );
      const group = choices.map(([ref]) => ref).join("|");
      // Anti-repeat: the last pick in this group counts half.
      const weights = choices.map(([ref, w]) => (ref === picks[group] ? w / 2 : w));
      let roll = random() * weights.reduce((sum, w) => sum + w, 0);
      let chosen = choices.length - 1;
      for (let i = 0; i < weights.length; i++)
        if ((roll -= weights[i]!) < 0) {
          chosen = i;
          break;
        }
      picks[group] = choices[chosen]![0];
      refs.push(choices[chosen]![0]);
    } else if (random() < entry.maybe[1]) refs.push(entry.maybe[0]);
  }

  const tier = INTENSITIES.indexOf(options.intensity ?? "standard");
  const factor = 0.5 + profile.personality.exaggeration;
  const tail = Math.min(ELEMENT_TAIL_MAX_MS, profile.timing.tailMs);
  const out: Omit<Composition, "pose"> & { pose?: ComposedAtom } = {
    rule: rule ? index : -1,
    ...(rule?.id ? { ruleId: rule.id } : {}),
    modifiers: [],
    emitters: [],
    fx: [],
    sfx: [],
    overlays: [],
    picks,
  };
  const overlayEffects = new Set<string>();
  for (const ref of refs) {
    const parsed = parseAtomRef(ref);
    const spec = parsed && profile.atoms[parsed.name];
    if (!parsed || !spec) continue;
    const essential = spec.kind === "path" || spec.kind === "pose";
    if (!essential && INTENSITIES.indexOf(spec.intensity) > tier) continue;
    if (
      options.reducedMotion &&
      !(spec.kind === "pose" || (spec.kind === "overlay" && spec.static))
    )
      continue;
    const atom = resolve(parsed.name, spec, parsed, segment, profile, random);
    if (segment.durationMs !== null && elementAnchored(spec)) {
      const limit = segment.durationMs - atom.atMs + tail;
      atom.durationMs = Math.max(0, Math.min(atom.durationMs ?? limit, limit));
    }
    switch (spec.kind) {
      case "path":
        out.path ??= atom;
        break;
      case "pose":
        out.pose ??= atom; // one pose at a time: the first one wins
        break;
      case "modifier":
        out.modifiers.push({ ...atom, weight: spec.strength * factor });
        break;
      case "emitter":
        out.emitters.push({ ...atom, count: Math.max(1, Math.round(spec.count * factor)) });
        break;
      case "fx":
        out.fx.push(atom);
        break;
      case "sfx":
        out.sfx.push(atom);
        break;
      case "overlay":
        if (overlayEffects.has(spec.effect)) break; // same kind of overlay never stacks
        overlayEffects.add(spec.effect);
        out.overlays.push(atom);
    }
  }
  // Modifiers add up; their total weight is capped.
  const total = out.modifiers.reduce((sum, m) => sum + m.weight, 0);
  if (total > MAX_MODIFIER_WEIGHT)
    for (const m of out.modifiers) m.weight *= MAX_MODIFIER_WEIGHT / total;
  // One burst of every emitter together stays within the particle cap.
  let particles = out.emitters.reduce((sum, e) => sum + e.count!, 0);
  if (particles > PARTICLE_CAP) {
    for (const e of out.emitters)
      e.count = Math.max(1, Math.floor((e.count! * PARTICLE_CAP) / particles));
    particles = out.emitters.reduce((sum, e) => sum + e.count!, 0);
    while (particles > PARTICLE_CAP) particles -= out.emitters.pop()!.count!;
  }
  if (!out.pose) {
    const spec = profile.atoms.stand?.kind === "pose" ? profile.atoms.stand : FALLBACK_POSE;
    out.pose = resolve("stand", spec, {}, segment, profile, random);
  }
  return out as Composition;
}

function resolve(
  name: string,
  spec: AtomSpec,
  ref: { beat?: string; everyMs?: number; word?: string },
  segment: SegmentLike,
  profile: MotionProfile,
  random: () => number,
): ComposedAtom {
  const beatName = ref.beat === "every" ? "during" : (ref.beat ?? spec.beat);
  const beat = segment.beats.find((b) => b.name === beatName) ?? segment.beats[0];
  const atMs = beat?.atMs ?? 0;
  const t = profile.timing;
  const remaining = segment.durationMs === null ? null : Math.max(0, segment.durationMs - atMs);
  let durationMs: number | null;
  switch (spec.duration.mode) {
    case "fixed":
      durationMs = spec.duration.ms;
      break;
    case "by-distance":
      durationMs =
        segment.durationMs ??
        Math.round(
          Math.min(
            t.travelMaxMs,
            Math.max(t.travelMinMs, (segment.context.distance ?? 0) * t.msPerPoint),
          ),
        );
      break;
    case "follow-segment":
      durationMs = remaining;
      break;
    case "loop":
      durationMs = null;
  }
  const everyMs = ref.everyMs ?? beat?.everyMs;
  const word =
    spec.kind === "sfx"
      ? (ref.word ?? spec.words[Math.floor(random() * spec.words.length)])
      : undefined;
  return {
    name,
    spec,
    beat: beat?.name ?? "enter",
    atMs,
    durationMs,
    weight: 1,
    ...(everyMs ? { everyMs } : {}),
    ...(word ? { word } : {}),
  };
}
