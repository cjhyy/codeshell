import type { MimiCompanionElement } from "../../../shared/mimi-companion";
import type { PathCurve } from "./companion-motion";

/**
 * A character's motion data (design §6.2): the atoms it can use and the rules
 * that pick them per segment. Packs write only differences (`mergeProfile`);
 * anything loaded goes through `validateProfile`, which skips what it cannot
 * read instead of throwing.
 */
export const SEGMENT_KINDS = [
  "travel",
  "perform",
  "ready",
  "rest",
  "finale",
  "hold",
  "background",
  "capture",
] as const;
export type SegmentKind = (typeof SEGMENT_KINDS)[number];
export const MOTION_ACTIONS = [
  "click",
  "type",
  "key",
  "scroll",
  "drag",
  "observe",
  "working",
] as const;
export type MotionAction = (typeof MOTION_ACTIONS)[number];
export type RunOutcome = "complete" | "error" | "cancelled";
export type Direction = "left" | "right" | "up" | "down";

export const ATOM_KINDS = ["path", "pose", "modifier", "emitter", "fx", "sfx", "overlay"] as const;
export type AtomKind = (typeof ATOM_KINDS)[number];
export type AtomTrack = "locomotion" | "body" | "modifier" | "fx" | "overlay";
export const KIND_TRACK: Record<AtomKind, AtomTrack> = {
  path: "locomotion",
  pose: "body",
  modifier: "modifier",
  emitter: "fx",
  fx: "fx",
  sfx: "fx",
  overlay: "overlay",
};
export const INTENSITIES = ["light", "standard", "rich"] as const;
export type Intensity = (typeof INTENSITIES)[number];
export type InterruptPolicy = "finish" | "fade" | "cut";
export type AtomDuration =
  | { mode: "fixed"; ms: number }
  | { mode: "by-distance" }
  | { mode: "follow-segment" }
  | { mode: "loop"; periodMs: number };
/** Where an effect is drawn; element/target effects live at most op + 400 ms. */
export type Anchor = "body" | "feet" | "contact" | "target" | "element" | "window";
export type SpriteRow =
  | "idle"
  | "right"
  | "left"
  | "waving"
  | "typing"
  | "jumping"
  | "failed"
  | "waiting"
  | "running"
  | "review";
export interface ModifierKey {
  at: number;
  dx?: number;
  dy?: number;
  sx?: number;
  sy?: number;
  rotate?: number;
}

interface AtomCommon {
  track: AtomTrack;
  duration: AtomDuration;
  /** Default mount beat; a rule's `@beat` overrides it. */
  beat?: string;
  interrupt: InterruptPolicy;
  intensity: Intensity;
}
export type AtomSpec = AtomCommon &
  (
    | { kind: "path"; curve: PathCurve; arcHeight?: number }
    | {
        kind: "pose";
        pose: string;
        sprite: SpriteRow;
        minHoldMs?: number;
        facing?: "target" | "travel" | "front";
      }
    | { kind: "modifier"; keys: ModifierKey[]; strength: number }
    | {
        kind: "emitter";
        shape: string;
        count: number;
        speed: number;
        lifeMs: number;
        anchor: Anchor;
        burstEveryMs?: number;
      }
    | { kind: "fx"; shape: string; anchor: Anchor }
    | { kind: "sfx"; words: string[]; anchor: Anchor }
    | { kind: "overlay"; effect: string; anchor: Anchor; static?: boolean }
  );

/** `name`, `name@beat`, `name@every:ms`, or `sfx:word` (with an optional mount). */
export type AtomRef = string;
export type UseEntry =
  | AtomRef
  | { oneOf: Array<AtomRef | [AtomRef, number]> }
  | { maybe: [AtomRef, number] };
/** [min, max): min inclusive, max exclusive, null = unbounded. */
export type Range = [number | null, number | null];
export interface RuleWhen {
  element?: MimiCompanionElement | MimiCompanionElement[];
  distance?: Range;
  crossWindow?: boolean;
  direction?: Direction | Direction[];
  step?: Range;
  repeat?: Range;
  durationMs?: Range;
  visibility?: "visible" | "background";
  resumedFromHold?: boolean;
  /** Sub-phase: hold early|long, background enter|during|return. */
  stage?: string | string[];
  outcome?: RunOutcome | RunOutcome[];
}
export interface RuleSpec {
  id?: string;
  segment: SegmentKind;
  action?: MotionAction | MotionAction[];
  when?: RuleWhen;
  use: UseEntry[];
}

export interface MotionTiming {
  travelMinMs: number;
  travelMaxMs: number;
  msPerPoint: number;
  performMs: number;
  /** Element-level effects outlive their operation by this much (≤ 400). */
  tailMs: number;
  readyTimeoutMs: number;
  /** A hold turns from "early" to "long" after this. */
  holdLongMs: number;
  finaleMs: Record<RunOutcome, number>;
}
export interface MotionProfile {
  personality: { exaggeration: number };
  timing: MotionTiming;
  accent: string;
  atoms: Record<string, AtomSpec>;
  rules: RuleSpec[];
}
/** What a character pack writes: its atoms replace by name, its rules go first. */
export interface MotionProfileDiff {
  personality?: Partial<MotionProfile["personality"]>;
  timing?: Partial<Omit<MotionTiming, "finaleMs">> & {
    finaleMs?: Partial<MotionTiming["finaleMs"]>;
  };
  accent?: string;
  atoms?: Record<string, AtomSpec | null>;
  rules?: RuleSpec[];
  rulesMode?: "prepend" | "replace";
}

// ---- Default atoms (§7, first batch) ---------------------------------------

type Opts = Partial<AtomCommon>;
const fixed = (ms: number): AtomDuration => ({ mode: "fixed", ms });
const loop = (periodMs: number): AtomDuration => ({ mode: "loop", periodMs });
const follow: AtomDuration = { mode: "follow-segment" };
const common = (
  track: AtomTrack,
  duration: AtomDuration,
  o: Opts,
  interrupt: InterruptPolicy,
  intensity: Intensity,
) => ({ track, duration, interrupt, intensity, ...o }) as AtomCommon;
const path = (curve: PathCurve, arcHeight?: number): AtomSpec => ({
  kind: "path",
  curve,
  ...(arcHeight === undefined ? {} : { arcHeight }),
  ...common("locomotion", { mode: "by-distance" }, {}, "cut", "light"),
});
const pose = (
  name: string,
  sprite: SpriteRow,
  facing: "target" | "travel" | "front" = "target",
): AtomSpec => ({
  kind: "pose",
  pose: name,
  sprite,
  facing,
  ...common("body", follow, {}, "cut", "light"),
});
const mod = (keys: ModifierKey[], duration: AtomDuration, o: Opts = {}): AtomSpec => ({
  kind: "modifier",
  keys,
  strength: 1,
  ...common("modifier", duration, o, "fade", "standard"),
});
const emit = (
  shape: string,
  count: number,
  speed: number,
  lifeMs: number,
  anchor: Anchor,
  o: Opts & { every?: number } = {},
): AtomSpec => {
  const { every, ...rest } = o;
  return {
    kind: "emitter",
    shape,
    count,
    speed,
    lifeMs,
    anchor,
    ...(every ? { burstEveryMs: every } : {}),
    ...common("fx", every ? follow : fixed(lifeMs), rest, "finish", "standard"),
  };
};
const fx = (shape: string, anchor: Anchor, duration: AtomDuration, o: Opts = {}): AtomSpec => ({
  kind: "fx",
  shape,
  anchor,
  ...common("fx", duration, o, "finish", "standard"),
});
const sfx = (words: string[], anchor: Anchor = "contact"): AtomSpec => ({
  kind: "sfx",
  words,
  anchor,
  ...common("fx", fixed(700), {}, "finish", "standard"),
});
const overlay = (
  effect: string,
  anchor: Anchor,
  duration: AtomDuration,
  o: Opts & { still?: boolean } = {},
): AtomSpec => {
  const { still, ...rest } = o;
  return {
    kind: "overlay",
    effect,
    anchor,
    ...(still ? { static: true } : {}),
    ...common("overlay", duration, rest, "cut", "standard"),
  };
};

const DEFAULT_ATOMS: Record<string, AtomSpec> = {
  "arc-fly": path("arc"),
  hop: path("hop"),
  dash: path("dash"),
  float: path("float"),
  sneak: path("sneak"),
  stand: pose("stand", "idle", "front"),
  look: pose("look", "review"),
  point: pose("point", "waving"),
  kick: pose("kick", "waving"),
  stomp: pose("stomp", "waving"),
  fly: pose("dash", "running", "travel"),
  "sit-ledge": pose("sit-ledge", "typing"),
  wait: pose("sit-ledge", "waiting", "front"),
  lie: pose("lie-ledge", "waiting", "front"),
  cheer: pose("cheer", "jumping", "front"),
  fail: pose("fail", "failed", "front"),
  squash: mod([{ at: 0 }, { at: 0.35, sx: 1.18, sy: 0.8 }, { at: 1 }], fixed(220), {
    beat: "takeoff",
  }),
  stretch: mod([{ at: 0 }, { at: 0.5, sx: 0.88, sy: 1.15 }, { at: 1 }], fixed(260)),
  bob: mod([{ at: 0 }, { at: 0.5, dy: -4 }, { at: 1 }], loop(900)),
  tilt: mod([{ at: 0 }, { at: 0.5, rotate: -8 }, { at: 1 }], fixed(400)),
  shake: mod(
    [
      { at: 0 },
      { at: 0.2, dx: -4 },
      { at: 0.4, dx: 4 },
      { at: 0.6, dx: -3 },
      { at: 0.8, dx: 3 },
      { at: 1 },
    ],
    fixed(360),
  ),
  breathe: mod([{ at: 0 }, { at: 0.5, sy: 1.03 }, { at: 1 }], loop(2400), { intensity: "light" }),
  "type-nod": mod([{ at: 0 }, { at: 0.5, dy: 2, rotate: 2 }, { at: 1 }], loop(320)),
  spin: mod([{ at: 0 }, { at: 0.5, rotate: 180 }, { at: 1, rotate: 360 }], fixed(420), {
    intensity: "rich",
  }),
  "lean-into-move": mod(
    [
      { at: 0, rotate: 6 },
      { at: 1, rotate: 6 },
    ],
    follow,
  ),
  peek: mod(
    [{ at: 0 }, { at: 0.4, dx: 6, rotate: 4 }, { at: 0.6, dx: 6, rotate: 4 }, { at: 1 }],
    fixed(1200),
  ),
  keycaps: emit("keycap", 2, 0.06, 520, "body", { every: 600 }),
  notes: emit("note", 2, 0.05, 1200, "body", { every: 1500 }),
  dust: emit("dust", 6, 0.08, 500, "feet", { beat: "land" }),
  sparks: emit("spark", 8, 0.2, 450, "contact"),
  confetti: emit("confetti", 16, 0.15, 1400, "body", { intensity: "rich" }),
  "trail-ghost": emit("ghost", 1, 0, 300, "body", { every: 90, intensity: "rich" }),
  rain: emit("rain", 8, 0.1, 1200, "body", { every: 900, intensity: "rich" }),
  "impact-star": fx("impact-star", "contact", fixed(360), { beat: "contact" }),
  "thought-dots": fx("thought-dots", "body", loop(1200)),
  exclaim: fx("exclaim", "body", fixed(600)),
  "sweat-drop": fx("sweat-drop", "body", fixed(900)),
  cloud: fx("cloud", "body", loop(2000), { intensity: "rich" }),
  sfx: sfx(["咚!", "啪!", "嘿!"]),
  outline: overlay("outline", "window", follow, {
    intensity: "light",
    still: true,
    interrupt: "fade",
  }),
  pill: overlay("pill", "window", follow, { intensity: "light", still: true, interrupt: "fade" }),
  "lock-on": overlay("lock-on", "element", follow),
  ripple: overlay("ripple", "target", fixed(500), { interrupt: "finish", beat: "contact" }),
  press: overlay("press", "element", fixed(220), { interrupt: "finish", beat: "contact" }),
  "focus-glow": overlay("focus-glow", "element", follow, {
    intensity: "light",
    still: true,
    interrupt: "fade",
  }),
  shimmer: overlay("shimmer", "element", loop(1400)),
  confirm: overlay("confirm", "element", fixed(500), { interrupt: "finish" }),
  scan: overlay("scan", "window", loop(1600)),
  "scroll-trail": overlay("scroll-trail", "element", fixed(700), { interrupt: "finish" }),
  "drag-path": overlay("drag-path", "target", follow),
  "keycap-chip": overlay("keycap-chip", "target", fixed(800), { interrupt: "finish" }),
  "shake-red": overlay("shake-red", "window", fixed(400), { interrupt: "finish" }),
  check: overlay("check", "window", fixed(800), { interrupt: "finish" }),
  sweep: overlay("sweep", "window", fixed(900), { intensity: "rich", interrupt: "finish" }),
  "pill-to-card": overlay("pill-to-card", "window", follow, {
    intensity: "light",
    still: true,
    interrupt: "fade",
  }),
};

/** Compact notation for the defaults only: `a|b*3` is a weighted oneOf, `a?0.15` a maybe. */
const uses = (list: string): UseEntry[] =>
  list.split(/\s+/).map((token): UseEntry => {
    if (token.includes("|"))
      return {
        oneOf: token.split("|").map((c) => {
          const [ref, weight] = c.split("*");
          return weight ? ([ref!, Number(weight)] as [AtomRef, number]) : ref!;
        }),
      };
    const [ref, p] = token.split("?");
    return p ? { maybe: [ref!, Number(p)] } : ref!;
  });
const R = (segment: SegmentKind, id: string, list: string, extra: Partial<RuleSpec> = {}) =>
  ({ segment, id, use: uses(list), ...extra }) as RuleSpec;
const RUN = " outline pill";
/** Ordered: the first matching rule wins, so specific rules come first. */
const DEFAULT_RULES: RuleSpec[] = [
  // Travel by distance; resuming after a hold sets off with a start.
  R("travel", "travel-resume", "dash fly stretch@takeoff exclaim@takeoff" + RUN, {
    when: { resumedFromHold: true },
  }),
  R("travel", "travel-short", "hop|float fly squash@takeoff dust@land" + RUN, {
    when: { distance: [0, 160] },
  }),
  R("travel", "travel-cross", "dash fly squash@takeoff trail-ghost@during dust@land" + RUN, {
    when: { distance: [160, 900], crossWindow: true },
  }),
  R(
    "travel",
    "travel-mid",
    "arc-fly*3|dash*1 fly squash@takeoff stretch@apex trail-ghost@during dust@land spin@apex?0.15" +
      RUN,
    { when: { distance: [160, 900] } },
  ),
  R(
    "travel",
    "travel-long",
    "dash fly stretch@takeoff lean-into-move@during trail-ghost@during dust@land" + RUN,
    { when: { distance: [900, null] } },
  ),
  R("travel", "travel", "arc-fly fly" + RUN),
  // Click by control category; repeated clicks on one spot escalate.
  R(
    "perform",
    "click-button-repeat",
    "stomp impact-star@contact sparks@contact sfx:啪!@contact ripple@contact press@contact lock-on" +
      RUN,
    { action: "click", when: { element: "button", repeat: [3, null] } },
  ),
  R(
    "perform",
    "click-button",
    "kick|stomp|point impact-star@contact sfx:咚!@contact|sfx:啪!@contact|sfx:嘿!@contact ripple@contact press@contact lock-on" +
      RUN,
    { action: "click", when: { element: "button" } },
  ),
  R("perform", "click-pick", "point sfx:这里!@contact ripple@contact lock-on" + RUN, {
    action: "click",
    when: { element: ["link", "list", "menu"] },
  }),
  R("perform", "click-field", "sit-ledge squash@contact ripple@contact focus-glow" + RUN, {
    action: "click",
    when: { element: "text" },
  }),
  R("perform", "click", "stomp|point ripple@contact press@contact lock-on" + RUN, {
    action: "click",
  }),
  // Typing: a long text adds notes every two seconds.
  R(
    "perform",
    "type-long",
    "sit-ledge type-nod@during keycaps@during notes@every:2000 focus-glow@during shimmer@during" +
      RUN,
    { action: "type", when: { durationMs: [3000, null] } },
  ),
  R(
    "perform",
    "type",
    "sit-ledge type-nod@during keycaps@during|notes@during focus-glow@during shimmer@during" + RUN,
    { action: "type" },
  ),
  R(
    "perform",
    "key",
    "point bob@contact keycap-chip@contact sfx:嗒!@contact|sfx:咔!@contact" + RUN,
    {
      action: "key",
    },
  ),
  R("perform", "scroll", "look scroll-trail@during scan@during" + RUN, {
    action: "scroll",
  }),
  R("perform", "drag", "fly lean-into-move@during drag-path@during dust@arrive" + RUN, {
    action: "drag",
  }),
  R("perform", "observe", "look thought-dots@during scan@during" + RUN, { action: "observe" }),
  R("perform", "perform", "look breathe" + RUN),
  // Between steps, waiting for the user, and in the background.
  R("ready", "ready-resume", "stand peek@enter exclaim@enter" + RUN, {
    when: { resumedFromHold: true },
  }),
  R("ready", "ready", "stand breathe peek@idle-tick?0.3" + RUN),
  R("hold", "hold-long", "lie breathe cloud sweat-drop@enter" + RUN, { when: { stage: "long" } }),
  R("hold", "hold", "wait breathe thought-dots" + RUN),
  R("background", "background-enter", "float fly pill-to-card@enter", { when: { stage: "enter" } }),
  R("background", "background-return", "sneak fly pill", { when: { stage: "return" } }),
  R("background", "background", "stand breathe pill-to-card"),
  // Finale per outcome, then rest.
  R(
    "finale",
    "finale-complete",
    "cheer bob sparks@enter confetti@peak sfx:搞定!@enter check@enter sweep@peak",
    { when: { outcome: "complete" } },
  ),
  R(
    "finale",
    "finale-error",
    "fail shake@enter sweat-drop@enter rain@enter sfx:哎呀@enter shake-red@enter",
    {
      when: { outcome: "error" },
    },
  ),
  R("finale", "finale-cancelled", "stand tilt@enter sweat-drop@enter"),
  R("capture", "capture", "stand"),
  R("rest", "rest", "stand breathe peek@idle-tick?0.2"),
];

export const DEFAULT_MOTION_PROFILE: MotionProfile = {
  personality: { exaggeration: 0.5 },
  timing: {
    travelMinMs: 160,
    travelMaxMs: 800,
    msPerPoint: 0.75,
    performMs: 600,
    tailMs: 300,
    readyTimeoutMs: 3_000,
    holdLongMs: 8_000,
    finaleMs: { complete: 1_600, error: 1_800, cancelled: 1_000 },
  },
  accent: "#7c5cff",
  atoms: DEFAULT_ATOMS,
  rules: DEFAULT_RULES,
};

/** Used when no rule, or no surviving atom, gives the segment a pose. */
export const FALLBACK_POSE: AtomSpec = pose("stand", "idle", "front");

export function mergeProfile(base: MotionProfile, diff: MotionProfileDiff): MotionProfile {
  const atoms: Record<string, AtomSpec> = { ...base.atoms };
  for (const [name, atom] of Object.entries(diff.atoms ?? {})) {
    if (atom === null) delete atoms[name];
    else atoms[name] = atom;
  }
  const rules = diff.rules ?? [];
  return {
    personality: { ...base.personality, ...diff.personality },
    timing: {
      ...base.timing,
      ...diff.timing,
      finaleMs: { ...base.timing.finaleMs, ...diff.timing?.finaleMs },
    },
    accent: diff.accent ?? base.accent,
    atoms,
    rules: diff.rulesMode === "replace" ? [...rules] : [...rules, ...base.rules],
  };
}

// ---- Validation ------------------------------------------------------------

const REF =
  /^([a-z][a-z0-9-]{0,31})(?::([^@]{1,8}))?(?:@(?:every:(\d{1,6})|([a-z][a-z-]{0,15})))?$/;
export interface ParsedRef {
  name: string;
  word?: string;
  beat?: string;
  everyMs?: number;
}
export function parseAtomRef(ref: string): ParsedRef | undefined {
  const m = REF.exec(ref);
  if (!m) return undefined;
  return {
    name: m[1]!,
    ...(m[2] ? { word: m[2] } : {}),
    ...(m[3] ? { beat: "every", everyMs: Math.max(100, Number(m[3])) } : {}),
    ...(m[4] ? { beat: m[4] } : {}),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(v: unknown, list: readonly T[]): v is T =>
  (list as readonly unknown[]).includes(v);

export function validateProfile(
  input: unknown,
  defaults: MotionProfile = DEFAULT_MOTION_PROFILE,
): { profile: MotionProfile; problems: string[] } {
  const problems: string[] = [];
  const raw = isObject(input) ? input : (problems.push("profile: not an object"), {});
  const num = (value: unknown, min: number, max: number, fallback: number, label: string) => {
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value))
      return (problems.push(`${label}: not a number`), fallback);
    const bounded = Math.min(max, Math.max(min, value));
    if (bounded !== value) problems.push(`${label}: clamped to ${bounded}`);
    return bounded;
  };
  const t = isObject(raw.timing) ? raw.timing : {};
  const d = defaults.timing;
  const travelMinMs = num(t.travelMinMs, 100, 3_000, d.travelMinMs, "timing.travelMinMs");
  const fin = isObject(t.finaleMs) ? t.finaleMs : {};
  const timing: MotionTiming = {
    travelMinMs,
    travelMaxMs: num(
      t.travelMaxMs,
      travelMinMs,
      5_000,
      Math.max(travelMinMs, d.travelMaxMs),
      "timing.travelMaxMs",
    ),
    msPerPoint: num(t.msPerPoint, 0.1, 5, d.msPerPoint, "timing.msPerPoint"),
    performMs: num(t.performMs, 100, 5_000, d.performMs, "timing.performMs"),
    tailMs: num(t.tailMs, 0, 400, d.tailMs, "timing.tailMs"),
    readyTimeoutMs: num(t.readyTimeoutMs, 500, 30_000, d.readyTimeoutMs, "timing.readyTimeoutMs"),
    holdLongMs: num(t.holdLongMs, 1_000, 120_000, d.holdLongMs, "timing.holdLongMs"),
    finaleMs: {
      complete: num(fin.complete, 200, 10_000, d.finaleMs.complete, "timing.finaleMs.complete"),
      error: num(fin.error, 200, 10_000, d.finaleMs.error, "timing.finaleMs.error"),
      cancelled: num(fin.cancelled, 200, 10_000, d.finaleMs.cancelled, "timing.finaleMs.cancelled"),
    },
  };
  const personality = {
    exaggeration: num(
      isObject(raw.personality) ? raw.personality.exaggeration : undefined,
      0,
      1,
      defaults.personality.exaggeration,
      "personality.exaggeration",
    ),
  };

  const atoms: Record<string, AtomSpec> = {};
  const rawAtoms = raw.atoms === undefined ? defaults.atoms : isObject(raw.atoms) ? raw.atoms : {};
  for (const [name, value] of Object.entries(rawAtoms)) {
    const atom = validateAtom(name, value, num, problems);
    if (atom) atoms[name] = atom;
  }

  const rules: RuleSpec[] = [];
  const rawRules =
    raw.rules === undefined ? defaults.rules : Array.isArray(raw.rules) ? raw.rules : [];
  rawRules.forEach((value, index) => {
    const rule = validateRule(value, atoms, `rules[${index}]`, problems);
    if (rule) rules.push(rule);
  });
  const accent =
    typeof raw.accent === "string" && /^#[0-9a-f]{3,8}$/i.test(raw.accent)
      ? raw.accent
      : defaults.accent;
  return { profile: { personality, timing, accent, atoms, rules }, problems };
}

type Num = (value: unknown, min: number, max: number, fallback: number, label: string) => number;

function validateAtom(
  name: string,
  value: unknown,
  num: Num,
  problems: string[],
): AtomSpec | undefined {
  const skip = (why: string) => (problems.push(`atoms.${name}: ${why}, skipped`), undefined);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) return skip("bad name");
  if (!isObject(value) || !oneOf(value.kind, ATOM_KINDS)) return skip("unknown kind");
  const kind = value.kind;
  const dur = isObject(value.duration) ? value.duration : { mode: "follow-segment" };
  let duration: AtomDuration;
  if (dur.mode === "fixed")
    duration = { mode: "fixed", ms: num(dur.ms, 16, 10_000, 400, `atoms.${name}.duration.ms`) };
  else if (dur.mode === "loop")
    duration = {
      mode: "loop",
      periodMs: num(dur.periodMs, 100, 10_000, 1_000, `atoms.${name}.duration.periodMs`),
    };
  else if (dur.mode === "by-distance" || dur.mode === "follow-segment")
    duration = { mode: dur.mode };
  else return skip("unknown duration mode");
  const label = `atoms.${name}`;
  const pick = <T extends string>(
    v: unknown,
    list: readonly T[],
    fallback: T,
    field: string,
  ): T => {
    if (v === undefined || oneOf(v, list)) return (v as T | undefined) ?? fallback;
    problems.push(`${label}.${field}: unknown ${String(v)}`);
    return fallback;
  };
  const common: AtomCommon = {
    track: KIND_TRACK[kind],
    duration,
    interrupt: pick(value.interrupt, ["finish", "fade", "cut"] as const, "fade", "interrupt"),
    intensity: pick(value.intensity, INTENSITIES, "standard", "intensity"),
    ...(typeof value.beat === "string" && /^[a-z][a-z-]{0,15}$/.test(value.beat)
      ? { beat: value.beat }
      : {}),
  };
  const anchor = pick(
    value.anchor,
    ["body", "feet", "contact", "target", "element", "window"] as const,
    "body",
    "anchor",
  );
  const str = (v: unknown) =>
    typeof v === "string" && v.length > 0 && v.length <= 32 ? v : undefined;
  switch (kind) {
    case "path": {
      const curve = pick(
        value.curve,
        ["line", "ease", "arc", "hop", "dash", "float", "sneak"] as const,
        "ease",
        "curve",
      );
      return {
        ...common,
        kind,
        curve,
        ...(value.arcHeight === undefined
          ? {}
          : { arcHeight: num(value.arcHeight, 0, 400, 80, `${label}.arcHeight`) }),
      };
    }
    case "pose": {
      const poseName = str(value.pose);
      if (!poseName) return skip("missing pose");
      const sprite = pick(
        value.sprite,
        [
          "idle",
          "right",
          "left",
          "waving",
          "typing",
          "jumping",
          "failed",
          "waiting",
          "running",
          "review",
        ] as const,
        "idle",
        "sprite",
      );
      return {
        ...common,
        kind,
        pose: poseName,
        sprite,
        facing: pick(value.facing, ["target", "travel", "front"] as const, "target", "facing"),
      };
    }
    case "modifier": {
      if (!Array.isArray(value.keys) || value.keys.length === 0) return skip("no keys");
      const keys = value.keys.filter(isObject).map((k, i) => {
        const at = `${label}.keys[${i}]`;
        const key: ModifierKey = { at: num(k.at, 0, 1, 0, `${at}.at`) };
        if (k.dx !== undefined) key.dx = num(k.dx, -80, 80, 0, `${at}.dx`);
        if (k.dy !== undefined) key.dy = num(k.dy, -80, 80, 0, `${at}.dy`);
        if (k.sx !== undefined) key.sx = num(k.sx, 0.3, 3, 1, `${at}.sx`);
        if (k.sy !== undefined) key.sy = num(k.sy, 0.3, 3, 1, `${at}.sy`);
        if (k.rotate !== undefined) key.rotate = num(k.rotate, -720, 720, 0, `${at}.rotate`);
        return key;
      });
      return {
        ...common,
        kind,
        keys: keys.sort((a, b) => a.at - b.at),
        strength: num(value.strength, 0, 2, 1, `${label}.strength`),
      };
    }
    case "emitter":
      return {
        ...common,
        kind,
        shape: str(value.shape) ?? "dot",
        count: Math.round(num(value.count, 1, 24, 4, `${label}.count`)),
        speed: num(value.speed, 0, 2, 0.1, `${label}.speed`),
        lifeMs: num(value.lifeMs, 50, 5_000, 600, `${label}.lifeMs`),
        anchor,
        ...(value.burstEveryMs === undefined
          ? {}
          : { burstEveryMs: num(value.burstEveryMs, 50, 60_000, 1_000, `${label}.burstEveryMs`) }),
      };
    case "fx":
      return { ...common, kind, shape: str(value.shape) ?? name, anchor };
    case "sfx": {
      const words = Array.isArray(value.words)
        ? value.words
            .filter((w): w is string => typeof w === "string" && w.length > 0 && w.length <= 8)
            .slice(0, 8)
        : [];
      if (!words.length) return skip("no words");
      return { ...common, kind, words, anchor };
    }
    case "overlay":
      return {
        ...common,
        kind,
        effect: str(value.effect) ?? name,
        anchor,
        ...(value.static === true ? { static: true } : {}),
      };
  }
}

const WHEN_KEYS = new Set([
  "element",
  "distance",
  "crossWindow",
  "direction",
  "step",
  "repeat",
  "durationMs",
  "visibility",
  "resumedFromHold",
  "stage",
  "outcome",
]);
const RANGE_KEYS = ["distance", "step", "repeat", "durationMs"] as const;
const isRange = (v: unknown) =>
  Array.isArray(v) &&
  v.length === 2 &&
  v.every((n) => n === null || (typeof n === "number" && Number.isFinite(n)));

function validateRule(
  value: unknown,
  atoms: Record<string, AtomSpec>,
  label: string,
  problems: string[],
): RuleSpec | undefined {
  const skip = (why: string) => (problems.push(`${label}: ${why}, skipped`), undefined);
  if (!isObject(value) || !oneOf(value.segment, SEGMENT_KINDS)) return skip("unknown segment");
  if (!Array.isArray(value.use)) return skip("no use list");
  const actions =
    value.action === undefined ? [] : Array.isArray(value.action) ? value.action : [value.action];
  if (!actions.every((a) => oneOf(a, MOTION_ACTIONS))) return skip("unknown action");
  if (value.when !== undefined) {
    if (!isObject(value.when)) return skip("unreadable when");
    const unknown = Object.keys(value.when).find((k) => !WHEN_KEYS.has(k));
    if (unknown) return skip(`unknown condition ${unknown}`);
    if (
      RANGE_KEYS.some(
        (k) => value.when![k] !== undefined && !isRange((value.when as Record<string, unknown>)[k]),
      )
    )
      return skip("unreadable range");
  }
  const known = (ref: unknown): ref is string => {
    const parsed = typeof ref === "string" ? parseAtomRef(ref) : undefined;
    const ok = Boolean(
      parsed && atoms[parsed.name] && (!parsed.word || atoms[parsed.name]!.kind === "sfx"),
    );
    if (!ok) problems.push(`${label}: unknown atom ${JSON.stringify(ref)} dropped`);
    return ok;
  };
  const use: UseEntry[] = [];
  for (const entry of value.use as unknown[]) {
    if (typeof entry === "string") {
      if (known(entry)) use.push(entry);
    } else if (isObject(entry) && Array.isArray(entry.oneOf)) {
      const choices = entry.oneOf.filter((c): c is AtomRef | [AtomRef, number] =>
        Array.isArray(c) ? typeof c[1] === "number" && c[1] > 0 && known(c[0]) : known(c),
      );
      if (choices.length) use.push({ oneOf: choices });
    } else if (
      isObject(entry) &&
      Array.isArray(entry.maybe) &&
      typeof entry.maybe[1] === "number"
    ) {
      if (known(entry.maybe[0]))
        use.push({ maybe: [entry.maybe[0], Math.min(1, Math.max(0, entry.maybe[1]))] });
    } else problems.push(`${label}: unreadable use entry dropped`);
  }
  if (!use.length) return skip("nothing usable");
  return {
    segment: value.segment,
    use,
    ...(typeof value.id === "string" ? { id: value.id } : {}),
    ...(actions.length ? { action: actions as MotionAction[] } : {}),
    ...(value.when ? { when: value.when as RuleWhen } : {}),
  };
}
