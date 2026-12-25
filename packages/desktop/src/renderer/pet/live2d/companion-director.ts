import type { MimiCompanionElement, MimiStepTempo } from "../../../shared/mimi-companion";
import type { Beat, SegmentContext } from "./companion-composer";
import type { Point } from "./companion-motion";
import type { ActTempo } from "./sprite-act";
import type {
  Direction,
  MotionAction,
  MotionProfile,
  RunOutcome,
  SegmentKind,
} from "./motion-profile";

/**
 * The single performance timeline (design §6.1). Pure: the clock is injected,
 * nothing schedules itself. Feed inputs with `send`, call `tick` each frame
 * (or whenever), read `segment`. A new `segment.id` means "compose again".
 */
export interface OperationStart {
  type: "op-start";
  id: string;
  action: MotionAction;
  /** Global/overlay point where the action lands, when known at the start. */
  target?: Point;
  element?: MimiCompanionElement;
  windowId?: number;
  batchTotal?: number;
  targetSource?: "element" | "pixel" | "cursor";
  /** Defaults: click/key one-shot, everything else sustained. */
  sustained?: boolean;
  /** Expected length of a sustained operation (typing: from its length). */
  estimatedMs?: number;
  /** Where the character actually is now (from the compositor); else estimated. */
  from?: Point;
  runId?: string;
  /** A batch step has its place in the batch's pace. */
  tempo?: MimiStepTempo;
  /** The way there is the point of it, and takes this long. */
  travelMs?: number;
}
export type DirectorInput =
  | OperationStart
  /** The same operation's landing point was refined (native cursor): replan
   * the trip without counting a new step or a repeat. */
  | { type: "op-move"; id: string; target: Point; from?: Point; durationMs?: number }
  | { type: "op-end"; id: string; failed?: boolean; from?: Point }
  | { type: "cancel"; from?: Point }
  | { type: "visibility"; visible: boolean }
  | { type: "hold"; held: boolean }
  | { type: "outcome"; outcome: RunOutcome }
  | { type: "capture"; on: boolean };

export interface Segment {
  /** Changes whenever the segment does (including a resume from a freeze). */
  id: number;
  kind: SegmentKind;
  startedAt: number;
  /** null: open-ended until an input ends it. */
  durationMs: number | null;
  beats: Beat[];
  context: SegmentContext;
  /** Travel from/to; for still segments both are where she stands. */
  from: Point;
  to: Point;
  /** This trip replaced one still under way: retarget from the live position and velocity. */
  interrupted?: boolean;
  opId?: string;
}

export interface DirectorOptions {
  now: () => number;
  position: Point;
}

const IDLE_TICK_MS = 4_000;
const REPEAT_RADIUS = 48;
/** A trip may take this share of its usual time to keep a batch's pace. */
const FASTEST_TRIP = 0.5;
const SLOWEST_TRIP = 1.6;
/** An input waits until she is there, so she hurries. */
const WAITED_FOR: ReadonlySet<string> = new Set(["click", "type", "key", "drag"]);
const WAITED_TRIP = 0.8;
const LONGEST_WAITED_TRIP_MS = 480;
const SHORTEST_CONTACT_MS = 40;
const SHORTEST_FOLLOW_THROUGH_MS = 60;
const CONTACT_SHARE = 0.35;
const easeInOut = (s: number) => (s < 0.5 ? 4 * s * s * s : 1 - (-2 * s + 2) ** 3 / 2);

export class CompanionDirector {
  private seq = 0;
  private runs = 0;
  private main: Segment;
  private holdSeg?: Segment;
  private captureSeg?: Segment;
  private frozeAt?: number;
  private run?: { id: string; step: number };
  private op?: {
    start: OperationStart;
    ended: boolean;
    sustained: boolean;
    repeat: number;
    crossWindow: boolean;
    startedAt: number;
    /** Time left over (or missing) at the step because of how long the way took. */
    slack: number;
  };
  private visible = true;
  private resumed = false;

  constructor(
    private readonly profile: MotionProfile,
    private readonly options: DirectorOptions,
  ) {
    this.main = this.make("rest", options.now(), null, options.position, options.position);
  }

  /** What is on stage now: a capture or hold overrides the frozen main timeline. */
  get segment(): Segment {
    return this.captureSeg ?? this.holdSeg ?? this.main;
  }

  /** Estimated position at `now` (eased along the current trip). */
  positionAt(now = this.options.now()): Point {
    const s = this.main;
    const at = this.frozeAt ?? now;
    if (!s.durationMs) return { ...s.to };
    const e = easeInOut(Math.max(0, Math.min(1, (at - s.startedAt) / s.durationMs)));
    return { x: s.from.x + (s.to.x - s.from.x) * e, y: s.from.y + (s.to.y - s.from.y) * e };
  }

  send(input: DirectorInput): Segment {
    this.tick();
    const now = this.options.now();
    switch (input.type) {
      case "op-start":
        this.start(input, now);
        break;
      case "op-move":
        if (this.op?.start.id !== input.id) break;
        this.op.start = { ...this.op.start, target: input.target, from: input.from };
        this.plan(this.op.start, now, input.durationMs);
        break;
      case "op-end":
        if (this.op?.start.id !== input.id) break;
        if (input.failed) {
          this.op = undefined;
          if (this.visible)
            this.main = this.ready(this.frozeAt ?? now, input.from ?? this.positionAt(now));
          break;
        }
        this.op.ended = true;
        // A sustained operation ends its perform; a one-shot plays out its gesture.
        if (this.main.kind === "perform" && this.main.opId === input.id && this.op.sustained)
          this.main = this.ready(this.frozeAt ?? now);
        break;
      case "cancel": {
        const at = input.from ?? this.positionAt(now);
        this.op = this.run = undefined;
        this.main = this.make("rest", now, null, at, at);
        break;
      }
      case "visibility": {
        if (input.visible === this.visible) break;
        this.visible = input.visible;
        const here = this.positionAt(now);
        if (input.visible && this.op && !this.op.ended) {
          // With work going on in it she goes there as to any other control.
          this.plan({ ...this.op.start, from: here }, now);
          break;
        }
        // Covered on her way she finishes the trip: she never stops in mid-air.
        const to = input.visible ? this.anchor : this.main.to;
        const interrupted = this.underWay(now);
        this.main = this.make("background", now, this.travelMs(here, to), here, to, {
          stage: input.visible ? "return" : "enter",
        });
        if (interrupted) this.main.interrupted = true;
        break;
      }
      case "hold":
        if (input.held === Boolean(this.holdSeg)) break;
        if (input.held) {
          this.freeze(now);
          const at = this.positionAt(now);
          this.holdSeg = this.make("hold", now, null, at, at, { stage: "early" });
        } else {
          this.holdSeg = undefined;
          this.resumed = this.op !== undefined;
          this.thaw(now);
        }
        break;
      case "capture":
        if (input.on === Boolean(this.captureSeg)) break;
        if (input.on) {
          this.freeze(now);
          const at = this.positionAt(now);
          this.captureSeg = this.make("capture", now, null, at, at);
        } else {
          this.captureSeg = undefined;
          this.thaw(now);
        }
        break;
      case "outcome": {
        const at = this.positionAt(now);
        this.holdSeg = this.captureSeg = this.frozeAt = undefined;
        this.op = undefined;
        this.main = this.make("finale", now, this.profile.timing.finaleMs[input.outcome], at, at, {
          outcome: input.outcome,
        });
        break;
      }
    }
    return this.segment;
  }

  /** Advance time-driven transitions up to now. */
  tick(): Segment {
    const now = this.options.now();
    const hold = this.holdSeg;
    if (hold?.context.stage === "early" && now - hold.startedAt >= this.profile.timing.holdLongMs)
      this.holdSeg = this.make(
        "hold",
        hold.startedAt + this.profile.timing.holdLongMs,
        null,
        hold.to,
        hold.to,
        { stage: "long" },
      );
    if (this.frozeAt !== undefined) return this.segment;
    for (;;) {
      const s = this.main;
      if (s.durationMs === null || now < s.startedAt + s.durationMs) break;
      const end = s.startedAt + s.durationMs;
      if (s.kind === "travel")
        this.main = this.perform(end); // one-shots start on arrival
      else if (s.kind === "perform") this.main = this.ready(end);
      else if (s.kind === "ready") this.main = this.make("rest", end, null, s.to, s.to);
      else if (s.kind === "finale") {
        this.run = undefined;
        this.main = this.make("rest", end, null, s.to, s.to);
      } else if (s.kind === "background" && s.context.stage === "enter")
        this.main = this.make("background", end, null, s.to, s.to, { stage: "during" });
      else if (s.kind === "background" && s.context.stage === "return")
        this.main =
          this.op && !this.op.ended && this.op.sustained ? this.perform(end) : this.ready(end);
      else break;
    }
    return this.segment;
  }

  /** Where she belongs while visible: the current or last operation's target. */
  private get anchor(): Point {
    return this.op?.start.target ?? this.main.to;
  }

  private underWay(now: number): boolean {
    const { startedAt, durationMs, from, to } = this.main;
    return (from.x !== to.x || from.y !== to.y) && now < startedAt + (durationMs ?? 0);
  }

  private start(input: OperationStart, now: number) {
    if (!this.run) this.run = { id: input.runId ?? `run-${++this.runs}`, step: 0 };
    if (input.action !== "observe") this.run.step++; // reading does not count as a step
    const previous = this.op?.start;
    const near =
      previous?.target &&
      input.target &&
      previous.element === input.element &&
      Math.hypot(previous.target.x - input.target.x, previous.target.y - input.target.y) <=
        REPEAT_RADIUS;
    this.op = {
      start: input,
      ended: false,
      sustained: input.sustained ?? !(input.action === "click" || input.action === "key"),
      repeat: near ? this.op!.repeat + 1 : 1,
      crossWindow:
        previous?.windowId !== undefined &&
        input.windowId !== undefined &&
        previous.windowId !== input.windowId,
      startedAt: now,
      slack: 0,
    };
    this.resumed = false;
    this.plan(input, now);
  }

  /** Travel to the operation's point (or perform in place when already there). */
  private plan(input: OperationStart, now: number, travelDurationMs?: number) {
    now = this.frozeAt ?? now; // while frozen, the new plan waits at the freeze point
    if (!this.visible) {
      // Out of sight there is no control to go to; she may still run about.
      const from = input.from ?? this.positionAt(now);
      const to = input.target ?? from;
      if (Math.hypot(to.x - from.x, to.y - from.y) >= 4)
        this.main = this.make("background", now, this.travelMs(from, to), from, to, {
          stage: "enter",
        });
      return;
    }
    const from = input.from ?? this.positionAt(now);
    const to = input.target ?? from;
    const interrupted = this.underWay(now);
    const distance = Math.hypot(to.x - from.x, to.y - from.y);
    const usual = this.travelMs(from, to);
    const arriveMs =
      input.tempo?.arriveMs === undefined
        ? undefined
        : input.tempo.arriveMs - (this.op ? now - this.op.startedAt : 0);
    if (distance < 4 || travelDurationMs === 0) {
      if (this.op) this.op.slack = arriveMs ?? 0;
      this.main = this.perform(now, to);
      return;
    }
    const paced =
      arriveMs !== undefined
        ? Math.min(usual * SLOWEST_TRIP, Math.max(usual * FASTEST_TRIP, arriveMs))
        : input.tempo || WAITED_FOR.has(input.action)
          ? Math.min(LONGEST_WAITED_TRIP_MS, usual * WAITED_TRIP)
          : usual;
    const tripMs = travelDurationMs ?? input.travelMs ?? Math.round(paced);
    if (this.op) this.op.slack = arriveMs === undefined ? 0 : arriveMs - tripMs;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const direction: Direction =
      Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? "left" : "right") : dy < 0 ? "up" : "down";
    this.main = this.make("travel", now, tripMs, from, to, {
      ...this.opFeatures(),
      distance: Math.round(distance),
      direction,
    });
    this.main.opId = input.id;
    if (interrupted) this.main.interrupted = true;
  }

  private opFeatures(): Partial<SegmentContext> {
    const op = this.op;
    if (!op) return {};
    return {
      action: op.start.action,
      ...(op.start.element ? { element: op.start.element } : {}),
      ...(op.start.estimatedMs !== undefined ? { durationMs: op.start.estimatedMs } : {}),
      repeat: op.repeat,
      crossWindow: op.crossWindow,
    };
  }

  private perform(at: number, where = this.main.to): Segment {
    const op = this.op;
    // A value write or scroll can finish during the trip. Settle at the
    // target without replaying work that has already ended.
    if (!op || (op.sustained && op.ended)) return this.ready(at);
    const { contactMs, performMs } = this.pace();
    const usual = Math.max(this.profile.timing.performMs, contactMs + SHORTEST_FOLLOW_THROUGH_MS);
    const duration = Math.min(usual, performMs ?? Infinity);
    const seg = this.make(
      "perform",
      at,
      op.sustained ? null : duration,
      where,
      where,
      this.opFeatures(),
    );
    seg.opId = op.start.id;
    seg.beats = op.sustained
      ? [
          { name: "arrive", atMs: 0 },
          { name: "during", atMs: 0 },
        ]
      : [
          { name: "arrive", atMs: 0 },
          { name: "contact", atMs: contactMs },
          { name: "release", atMs: duration },
        ];
    return seg;
  }

  /** From being at the control to touching it, and all the time there is. */
  private pace(): ActTempo {
    const tempo = this.op?.start.tempo;
    if (!tempo) return { contactMs: Math.round(this.profile.timing.performMs * CONTACT_SHARE) };
    const { slack } = this.op!;
    const contactMs = Math.max(SHORTEST_CONTACT_MS, tempo.contactMs + slack);
    if (tempo.performMs === undefined) return { contactMs };
    const least = contactMs + SHORTEST_FOLLOW_THROUGH_MS;
    return { contactMs, performMs: Math.max(least, tempo.performMs + slack) };
  }

  /** The same for a one-shot gesture beginning at `now`, a little before she
   * has quite arrived or in the middle of it. */
  gestureTempo(now = this.options.now()): ActTempo | undefined {
    const { kind, startedAt, durationMs } = this.main;
    if (!this.op || this.op.sustained || (kind !== "perform" && kind !== "travel")) return;
    const arrival = kind === "travel" ? startedAt + (durationMs ?? 0) : startedAt;
    const { contactMs, performMs } = this.pace();
    const early = arrival - now;
    return {
      contactMs: Math.max(0, contactMs + early),
      ...(performMs === undefined ? {} : { performMs: Math.max(0, performMs + early) }),
    };
  }

  private ready(at: number, to = this.main.to): Segment {
    return this.run
      ? this.make("ready", at, this.profile.timing.readyTimeoutMs, to, to)
      : this.make("rest", at, null, to, to);
  }

  private travelMs(from: Point, to: Point): number {
    const t = this.profile.timing;
    const d = Math.hypot(to.x - from.x, to.y - from.y);
    return Math.round(Math.min(t.travelMaxMs, Math.max(t.travelMinMs, d * t.msPerPoint)));
  }

  private freeze(now: number) {
    this.tick();
    this.frozeAt ??= now;
  }

  /** Continue the main timeline from where it was frozen. */
  private thaw(now: number) {
    if (this.holdSeg || this.captureSeg || this.frozeAt === undefined) return;
    const paused = now - this.frozeAt;
    this.frozeAt = undefined;
    const s = this.main;
    this.main = {
      ...s,
      id: ++this.seq,
      startedAt: s.startedAt + paused,
      context: { ...s.context, ...(this.resumed ? { resumedFromHold: true } : {}) },
    };
  }

  private make(
    kind: SegmentKind,
    at: number,
    durationMs: number | null,
    from: Point,
    to: Point,
    extra: Partial<SegmentContext> = {},
  ): Segment {
    const context: SegmentContext = {
      segment: kind,
      runId: this.run?.id ?? "idle",
      step: this.run?.step ?? 0,
      visibility: this.visible ? "visible" : "background",
      ...(this.resumed ? { resumedFromHold: true } : {}),
      ...extra,
    };
    if (kind === "rest" || kind === "finale") this.resumed = false;
    const beats: Beat[] =
      kind === "travel"
        ? [
            { name: "takeoff", atMs: 0 },
            { name: "during", atMs: 0 },
            { name: "apex", atMs: Math.round((durationMs ?? 0) / 2) },
            { name: "land", atMs: durationMs ?? 0 },
          ]
        : kind === "finale"
          ? [
              { name: "enter", atMs: 0 },
              { name: "peak", atMs: Math.round((durationMs ?? 0) * 0.4) },
              { name: "exit", atMs: durationMs ?? 0 },
            ]
          : [
              { name: "enter", atMs: 0 },
              { name: "idle-tick", atMs: IDLE_TICK_MS, everyMs: IDLE_TICK_MS },
              ...(durationMs ? [{ name: "exit", atMs: durationMs }] : []),
            ];
    return {
      id: ++this.seq,
      kind,
      startedAt: at,
      durationMs,
      beats,
      context,
      from: { ...from },
      to: { ...to },
    };
  }
}
