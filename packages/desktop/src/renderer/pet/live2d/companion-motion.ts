/**
 * Path evaluation for the companion's travel (design §6.3). Pure: positions in
 * logical points, time in milliseconds, velocity in points per millisecond.
 */
export interface Point {
  x: number;
  y: number;
}

export type PathCurve = "line" | "ease" | "arc" | "hop" | "dash" | "float" | "sneak";

export interface PathPlan {
  /** "hermite" only comes from `retargetPath`. */
  curve: PathCurve | "hermite";
  from: Point;
  to: Point;
  durationMs: number;
  /** Lift of arcs and hops, in points; defaults scale with the distance. */
  arcHeight?: number;
  /** Hermite only: velocity at the start, so a retarget keeps moving smoothly. */
  startVelocity?: Point;
}

export interface PathSample {
  position: Point;
  velocity: Point;
  /** 0..1 along the trip. */
  progress: number;
}

/** Gentle at both ends, and at most about half again as fast in between: over
 * a short trip a stronger ease reads as a jump. */
const easeInOut = (s: number) => (1 - Math.cos(Math.PI * s)) / 2;
/** Off quickly, but not at full speed from the first frame; a long slowing down. */
const dashOut = (s: number) => 1 - (1 - s ** 1.5) ** 2.3;
const lerp = (a: Point, b: Point, e: number): Point => ({
  x: a.x + (b.x - a.x) * e,
  y: a.y + (b.y - a.y) * e,
});

function positionAt(plan: PathPlan, s: number): Point {
  const { from, to } = plan;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  // Unit normal pointing "up" the screen for perpendicular wobble.
  const nx = distance ? dy / distance : 0;
  const ny = distance ? -dx / distance : -1;
  const sign = ny <= 0 ? 1 : -1;
  switch (plan.curve) {
    case "line":
      return lerp(from, to, s);
    case "ease":
      return lerp(from, to, easeInOut(s));
    case "arc": {
      // Quadratic Bezier with the control point lifted above the midpoint.
      const lift = plan.arcHeight ?? Math.min(160, distance * 0.3);
      const c = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 - lift };
      const e = easeInOut(s);
      const u = 1 - e;
      return {
        x: u * u * from.x + 2 * u * e * c.x + e * e * to.x,
        y: u * u * from.y + 2 * u * e * c.y + e * e * to.y,
      };
    }
    case "hop": {
      const lift = plan.arcHeight ?? Math.min(120, Math.max(30, distance * 0.35));
      const p = lerp(from, to, s);
      return { x: p.x, y: p.y - 4 * lift * s * (1 - s) };
    }
    case "dash":
      return lerp(from, to, dashOut(s));
    case "float": {
      const p = lerp(from, to, easeInOut(s));
      const wobble = 6 * Math.sin(Math.PI * s) * Math.sin(6 * Math.PI * s) * sign;
      return { x: p.x + nx * wobble, y: p.y + ny * wobble };
    }
    case "sneak": {
      const p = lerp(from, to, easeInOut(s));
      return { x: p.x, y: p.y - 2 * Math.abs(Math.sin(8 * Math.PI * s)) };
    }
    case "hermite": {
      const T = plan.durationMs;
      const v = plan.startVelocity ?? { x: 0, y: 0 };
      const h00 = 2 * s ** 3 - 3 * s ** 2 + 1;
      const h10 = s ** 3 - 2 * s ** 2 + s;
      const h01 = -2 * s ** 3 + 3 * s ** 2;
      return {
        x: h00 * from.x + h10 * T * v.x + h01 * to.x,
        y: h00 * from.y + h10 * T * v.y + h01 * to.y,
      };
    }
  }
}

/** Position and velocity `t` ms into the plan; after the end, at rest on `to`. */
export function evaluatePath(plan: PathPlan, t: number): PathSample {
  const T = plan.durationMs;
  if (!(T > 0) || t >= T)
    return { position: { ...plan.to }, velocity: { x: 0, y: 0 }, progress: 1 };
  const clamped = Math.max(0, t);
  const s = clamped / T;
  const position = positionAt(plan, s);
  if (plan.curve === "hermite") {
    // Exact derivative, so the retarget's start velocity is reproduced.
    const v = plan.startVelocity ?? { x: 0, y: 0 };
    const d00 = 6 * s * s - 6 * s;
    const d10 = 3 * s * s - 4 * s + 1;
    const d01 = -6 * s * s + 6 * s;
    return {
      position,
      progress: s,
      velocity: {
        x: (d00 * plan.from.x + d01 * plan.to.x) / T + d10 * v.x,
        y: (d00 * plan.from.y + d01 * plan.to.y) / T + d10 * v.y,
      },
    };
  }
  const h = Math.min(0.5, T / 100);
  const a = positionAt(plan, Math.max(0, clamped - h) / T);
  const b = positionAt(plan, Math.min(T, clamped + h) / T);
  const span = Math.min(T, clamped + h) - Math.max(0, clamped - h);
  return { position, progress: s, velocity: { x: (b.x - a.x) / span, y: (b.y - a.y) / span } };
}

/** A new trip from where she is now, keeping her current velocity (§6.1 rule 3). */
export function retargetPath(
  current: Pick<PathSample, "position" | "velocity">,
  to: Point,
  durationMs: number,
): PathPlan {
  return {
    curve: "hermite",
    from: { ...current.position },
    to: { ...to },
    durationMs,
    startVelocity: { ...current.velocity },
  };
}

/** Walk-cycle frame from travel progress, not time: one frame per stride. */
export function walkFrame(
  progress: number,
  distance: number,
  frames: number,
  stridePx = 28,
): number {
  if (frames <= 0) return 0;
  const strides = Math.floor((Math.max(0, Math.min(1, progress)) * distance) / stridePx);
  return strides % frames;
}
