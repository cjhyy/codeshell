import {
  elementAnchored,
  hashString,
  PARTICLE_CAP,
  seededRandom,
  ELEMENT_TAIL_MAX_MS,
  type ComposedAtom,
  type Composition,
} from "./companion-composer";
import {
  evaluatePath,
  retargetPath,
  type PathPlan,
  type PathSample,
  type Point,
} from "./companion-motion";
import type { Anchor, ModifierKey, SpriteRow } from "./motion-profile";

/**
 * Per-frame compositing without the DOM (design §6.2.4): one root transform
 * from the path, one pose transform from all modifiers, particles under a
 * global cap, and the effects alive now. Interruption follows each atom's
 * policy: finish / 120 ms fade / cut.
 */
export const FADE_MS = 120;
export const FADE_IN_MS = 80;

export interface AtomInstance {
  key: string;
  atom: ComposedAtom;
  startAt: number;
  /** Screen points keep the contact here for the lifetime of this instance. */
  origin?: Point;
  /** Nothing of it is shown from here on. */
  endAt?: number;
  /** Fading out from here (over FADE_MS). */
  fadeFrom?: number;
  /** Emitters: no new bursts from here; particles already out live on. */
  stopEmitAt?: number;
}
export interface Motion {
  plan: PathPlan;
  startAt: number;
}
export interface PoseTransform {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
  rotate: number;
}
export interface Particle {
  key: string;
  shape: string;
  anchor: Anchor;
  origin?: Point;
  bornAt: number;
  /** Offset from the anchor, in points. */
  dx: number;
  dy: number;
  /** 0..1 through its life. */
  life: number;
  opacity: number;
}
export interface LiveEffect {
  key: string;
  atom: ComposedAtom;
  origin?: Point;
  /** 0..1 through a finite effect; null for open-ended ones. */
  progress: number | null;
  opacity: number;
}
export interface Frame {
  root: Point;
  velocity: Point;
  pose?: { atom: string; name: string; sprite: SpriteRow };
  poseTransform: PoseTransform;
  particles: Particle[];
  fx: LiveEffect[];
  sfx: LiveEffect[];
  overlays: LiveEffect[];
}

const naturalEnd = (i: AtomInstance) =>
  i.atom.durationMs === null ? Infinity : i.startAt + i.atom.durationMs;
/** Last moment anything of the instance can be on screen. */
export function instanceEnd(i: AtomInstance): number {
  const shown = Math.min(
    naturalEnd(i),
    i.endAt ?? Infinity,
    i.fadeFrom === undefined ? Infinity : i.fadeFrom + FADE_MS,
  );
  const spec = i.atom.spec;
  if (spec.kind !== "emitter") return shown;
  // Particles outlive the last burst before emission stopped.
  const emitEnd = Math.min(naturalEnd(i), i.stopEmitAt ?? Infinity);
  const every = i.atom.everyMs ?? spec.burstEveryMs;
  const lastBurst =
    every && emitEnd < Infinity
      ? i.startAt + Math.floor((emitEnd - i.startAt) / every) * every
      : every
        ? Infinity
        : i.startAt;
  return Math.min(i.endAt ?? Infinity, lastBurst + spec.lifeMs);
}

/** Interrupt one instance at `now` by its policy; undefined when it is gone. */
export function interruptInstance(i: AtomInstance, now: number): AtomInstance | undefined {
  if (i.startAt > now || instanceEnd(i) <= now) return undefined; // never started, or over
  const policy = i.atom.spec.interrupt;
  if (policy === "cut") return { ...i, endAt: now };
  if (i.atom.spec.kind === "emitter" && policy === "finish")
    return { ...i, stopEmitAt: Math.min(i.stopEmitAt ?? Infinity, now) };
  if (policy === "finish" && naturalEnd(i) < Infinity) {
    // Element-level effects outlive their operation by at most 400 ms.
    return elementAnchored(i.atom.spec)
      ? { ...i, endAt: Math.min(naturalEnd(i), now + ELEMENT_TAIL_MAX_MS) }
      : i;
  }
  return i.fadeFrom !== undefined
    ? i
    : { ...i, fadeFrom: now, endAt: Math.min(i.endAt ?? Infinity, now + FADE_MS) };
}

/** Follows its segment or loops, and is not already ending. */
const continuous = (i: AtomInstance, now: number) =>
  i.atom.spec.duration.mode !== "fixed" &&
  i.atom.spec.duration.mode !== "by-distance" &&
  i.endAt === undefined &&
  i.fadeFrom === undefined &&
  i.startAt <= now &&
  instanceEnd(i) > now;

/**
 * Move from the previous instances to a new segment's composition: open-ended
 * atoms present in both carry on (the window outline keeps breathing across
 * steps); everything else is interrupted by its policy. The path is not an
 * instance: see `pathMotion`.
 */
export function applyComposition(
  previous: AtomInstance[],
  composition: Composition,
  segment: { id: number; startedAt: number },
  now: number,
  contactOrigin?: Point,
): AtomInstance[] {
  const atoms = [
    composition.pose,
    ...composition.modifiers,
    ...composition.emitters,
    ...composition.fx,
    ...composition.sfx,
    ...composition.overlays,
  ];
  const kept = new Set<string>();
  const next: AtomInstance[] = [];
  for (const [index, atom] of atoms.entries()) {
    const anchor = "anchor" in atom.spec ? atom.spec.anchor : undefined;
    const origin = anchor === "contact" || anchor === "target" ? contactOrigin : undefined;
    const carry = previous.find(
      (p) =>
        p.atom.name === atom.name &&
        continuous(p, now) &&
        p.origin?.x === origin?.x &&
        p.origin?.y === origin?.y &&
        atom.spec.duration.mode === p.atom.spec.duration.mode &&
        atom.atMs === 0 &&
        !kept.has(p.key),
    );
    if (carry) {
      kept.add(carry.key);
      // Keep its start (phase); end where the new segment says.
      const end = atom.durationMs === null ? null : segment.startedAt + atom.durationMs;
      next.push({
        ...carry,
        atom: { ...atom, durationMs: end === null ? null : end - carry.startAt },
      });
    } else
      next.push({
        key: `${segment.id}:${index}:${atom.name}`,
        atom,
        startAt: segment.startedAt + atom.atMs,
        ...(origin ? { origin } : {}),
      });
  }
  for (const p of previous) {
    if (kept.has(p.key)) continue;
    const ended = interruptInstance(p, now);
    if (ended) next.push(ended);
  }
  return next;
}

/** Drop instances that can no longer show anything. */
export const pruneInstances = (instances: AtomInstance[], now: number) =>
  instances.filter((i) => instanceEnd(i) > now);

/** The path for a segment: retargeted from the live sample when it interrupts a trip. */
export function pathMotion(
  segment: {
    startedAt: number;
    durationMs: number | null;
    from: Point;
    to: Point;
    interrupted?: boolean;
  },
  composition: Composition,
  current?: Pick<PathSample, "position" | "velocity">,
): Motion | undefined {
  const spec = composition.path?.spec;
  if (!spec || spec.kind !== "path" || !segment.durationMs) return undefined;
  const plan: PathPlan =
    segment.interrupted && current
      ? retargetPath(current, segment.to, segment.durationMs)
      : {
          curve: spec.curve,
          from: segment.from,
          to: segment.to,
          durationMs: segment.durationMs,
          ...(spec.arcHeight === undefined ? {} : { arcHeight: spec.arcHeight }),
        };
  return { plan, startAt: segment.startedAt };
}

function sampleKeys(keys: ModifierKey[], phase: number): Required<Omit<ModifierKey, "at">> {
  const value = (k: ModifierKey | undefined) => ({
    dx: k?.dx ?? 0,
    dy: k?.dy ?? 0,
    sx: k?.sx ?? 1,
    sy: k?.sy ?? 1,
    rotate: k?.rotate ?? 0,
  });
  const i = keys.findIndex((k) => k.at >= phase);
  if (i <= 0) return value(keys[i === -1 ? keys.length - 1 : 0]);
  const a = value(keys[i - 1]);
  const b = value(keys[i]);
  const span = keys[i]!.at - keys[i - 1]!.at;
  const t = span > 0 ? (phase - keys[i - 1]!.at) / span : 1;
  return {
    dx: a.dx + (b.dx - a.dx) * t,
    dy: a.dy + (b.dy - a.dy) * t,
    sx: a.sx + (b.sx - a.sx) * t,
    sy: a.sy + (b.sy - a.sy) * t,
    rotate: a.rotate + (b.rotate - a.rotate) * t,
  };
}

const fadeOut = (i: AtomInstance, now: number) =>
  i.fadeFrom === undefined ? 1 : Math.max(0, 1 - (now - i.fadeFrom) / FADE_MS);
const visible = (i: AtomInstance, now: number) => i.startAt <= now && now < instanceEnd(i);

export function composeFrame(
  instances: AtomInstance[],
  now: number,
  options: { motion?: Motion; rest: Point },
): Frame {
  const sample = options.motion
    ? evaluatePath(options.motion.plan, now - options.motion.startAt)
    : undefined;
  const frame: Frame = {
    root: sample?.position ?? { ...options.rest },
    velocity: sample?.velocity ?? { x: 0, y: 0 },
    poseTransform: { dx: 0, dy: 0, sx: 1, sy: 1, rotate: 0 },
    particles: [],
    fx: [],
    sfx: [],
    overlays: [],
  };
  let poseStart = -Infinity;
  for (const i of instances) {
    if (!visible(i, now) && i.atom.spec.kind !== "emitter") continue;
    const spec = i.atom.spec;
    const elapsed = now - i.startAt;
    if (spec.kind === "pose") {
      if (i.startAt >= poseStart) {
        poseStart = i.startAt;
        frame.pose = { atom: i.atom.name, name: spec.pose, sprite: spec.sprite };
      }
    } else if (spec.kind === "modifier") {
      const period = spec.duration.mode === "loop" ? spec.duration.periodMs : i.atom.durationMs;
      const phase = !period
        ? 0
        : spec.duration.mode === "loop"
          ? (elapsed % period) / period
          : Math.min(1, elapsed / period);
      const k = sampleKeys(spec.keys, phase);
      const w = i.atom.weight * Math.min(1, elapsed / FADE_IN_MS) * fadeOut(i, now);
      const t = frame.poseTransform;
      t.dx += w * k.dx;
      t.dy += w * k.dy;
      t.sx *= 1 + w * (k.sx - 1);
      t.sy *= 1 + w * (k.sy - 1);
      t.rotate += w * k.rotate;
    } else if (spec.kind === "emitter") {
      if (i.startAt > now || (i.endAt !== undefined && now >= i.endAt)) continue;
      const every = i.atom.everyMs ?? spec.burstEveryMs;
      const emitEnd = Math.min(now, naturalEnd(i), i.stopEmitAt ?? Infinity);
      const last = every ? Math.floor((emitEnd - i.startAt) / every) : 0;
      const first = every ? Math.max(0, Math.ceil((now - spec.lifeMs - i.startAt) / every)) : 0;
      for (let burst = first; burst <= last; burst++) {
        const bornAt = i.startAt + burst * (every ?? 0);
        if (bornAt > emitEnd || now - bornAt >= spec.lifeMs) continue;
        const life = (now - bornAt) / spec.lifeMs;
        const random = seededRandom(hashString(`${i.key}|${burst}`));
        for (let n = 0; n < (i.atom.count ?? spec.count); n++) {
          const angle = -Math.PI / 2 + (random() - 0.5) * Math.PI * 1.2;
          const speed = spec.speed * (0.6 + 0.4 * random());
          const age = now - bornAt;
          frame.particles.push({
            key: `${i.key}|${burst}|${n}`,
            shape: spec.shape,
            anchor: spec.anchor,
            ...(i.origin ? { origin: i.origin } : {}),
            bornAt,
            dx: Math.cos(angle) * speed * age,
            dy: Math.sin(angle) * speed * age,
            life,
            opacity: (1 - life) * fadeOut(i, now),
          });
        }
      }
    } else {
      const effect: LiveEffect = {
        key: i.key,
        atom: i.atom,
        ...(i.origin ? { origin: i.origin } : {}),
        progress: i.atom.durationMs ? Math.min(1, elapsed / i.atom.durationMs) : null,
        opacity: fadeOut(i, now),
      };
      (spec.kind === "fx" ? frame.fx : spec.kind === "sfx" ? frame.sfx : frame.overlays).push(
        effect,
      );
    }
  }
  // Global cap: keep the newest particles.
  if (frame.particles.length > PARTICLE_CAP)
    frame.particles = frame.particles.sort((a, b) => b.bornAt - a.bornAt).slice(0, PARTICLE_CAP);
  return frame;
}

export const rootTransformCss = (frame: Frame) =>
  `translate3d(${frame.root.x}px, ${frame.root.y}px, 0)`;
export const poseTransformCss = ({ poseTransform: t }: Frame) =>
  `translate(${t.dx}px, ${t.dy}px) rotate(${t.rotate}deg) scale(${t.sx}, ${t.sy})`;

export interface FrameScheduler {
  request(callback: (time: number) => void): number;
  cancel(handle: number): void;
}
export const animationFrameScheduler: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
};

/** Calls `render` once per frame until stopped. */
export class CompositorLoop {
  private handle?: number;
  constructor(
    private readonly render: (now: number) => void,
    private readonly scheduler: FrameScheduler = animationFrameScheduler,
  ) {}
  get running() {
    return this.handle !== undefined;
  }
  start() {
    if (this.handle !== undefined) return;
    const step = (time: number) => {
      if (this.handle === undefined) return;
      this.render(time);
      // `render` may have stopped the loop.
      if (this.handle !== undefined) this.handle = this.scheduler.request(step);
    };
    this.handle = this.scheduler.request(step);
  }
  stop() {
    if (this.handle === undefined) return;
    this.scheduler.cancel(this.handle);
    this.handle = undefined;
  }
}
