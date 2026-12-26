/** When the character leaves for each step of a batch, so that the show and
 * the driver's work fall together. The driver reports nothing until the end,
 * so this runs on the request's own pace; the end of the call corrects it. */
import type { CuaStepCue } from "./batch-plan.js";

export interface StepBeat {
  /** Position in the plan. */
  position: number;
  /** Leave for the step this long after the driver got the batch. */
  at: number;
  /** Be there this long after leaving. Absent: she is there already. */
  arriveMs?: number;
  /** From being there to touching the control. */
  contactMs: number;
  /** There is this much time in all before she has to leave. Absent: nothing
   * follows, the gesture takes its natural time. */
  performMs?: number;
  /** The driver is done with this step well before the next trip. */
  settleAt?: number;
  /** A drag leaves its pickup point now, and takes that long. */
  dropAt?: number;
  dropMs?: number;
}

/** What happens on stage, in order. */
export interface StepMoment {
  at: number;
  kind: "step" | "drop" | "settle" | "end";
  beat: StepBeat;
}

/** From the driver starting a step to its input reaching the app. */
export const STEP_REACH_MS = 95;
/** A tap or a key is seen through for this long after its contact. */
const FOLLOW_THROUGH_MS = 130;
/** The longest trip including its wind-up; a longer pause is spent standing. */
const LONGEST_LEAD_MS = 520;
/** Raising the paw takes this share of a trip, and never longer than that. */
const WIND_UP_SHARE = 0.4;
const LONGEST_WIND_UP_MS = 220;
/** Standing still this long needs its own end to the typing or dragging. */
const SETTLE_MS = 250;

/** What the driver has finished is shown at this pace, step after step. */
const CATCH_UP = { arriveMs: 220, contactMs: 110, performMs: 260 };
export const CATCH_UP_STEP_MS = CATCH_UP.arriveMs + CATCH_UP.performMs;

const oneShot = (step: CuaStepCue) => step.action === "click" || step.action === "key";

export function stepTimeline(steps: readonly CuaStepCue[], delayMs = 0): StepBeat[] {
  let begin = 0;
  const work = steps.map((step) => {
    begin += step.waitMs ?? 0;
    const input = begin + STEP_REACH_MS;
    const done = begin + step.ms;
    begin = done + delayMs;
    return { input, done, busyUntil: oneShot(step) ? input + FOLLOW_THROUGH_MS : done };
  });
  const beats = work.map(({ input }, position): StepBeat => {
    // The input waited until she stood at the first step.
    if (!position && !steps[0]!.waitMs) return { position, at: 0, contactMs: input };
    const free = position ? work[position - 1]!.busyUntil : 0;
    const lead = Math.max(0, Math.min(LONGEST_LEAD_MS, input - free));
    const contactMs = Math.round(Math.min(LONGEST_WIND_UP_MS, lead * WIND_UP_SHARE));
    const at = Math.round(Math.max(free, input - lead));
    return { position, at, arriveMs: Math.max(0, input - at - contactMs), contactMs };
  });
  return beats.map((beat, position) => {
    const step = steps[position]!;
    const next = beats[position + 1];
    const { done, input } = work[position]!;
    const settles = next && !oneShot(step) && next.at - done >= SETTLE_MS;
    return {
      ...beat,
      ...(next ? { performMs: Math.max(0, next.at - beat.at - (beat.arriveMs ?? 0)) } : {}),
      ...(settles ? { settleAt: done } : {}),
      ...(step.drop ? { dropAt: input, dropMs: step.dropMs } : {}),
    };
  });
}

/** What the driver finished before she could show it: these positions, in turn. */
export function catchUpTimeline(
  steps: readonly CuaStepCue[],
  positions: readonly number[],
): StepBeat[] {
  return positions.map((position, index) => {
    const at = index * CATCH_UP_STEP_MS;
    const { arriveMs, performMs } = CATCH_UP;
    return {
      position,
      at,
      ...CATCH_UP,
      ...(steps[position]!.drop ? { dropAt: at + arriveMs, dropMs: performMs } : {}),
    };
  });
}

export function stepMoments(beats: readonly StepBeat[], ends = false): StepMoment[] {
  const moments = beats.flatMap((beat): StepMoment[] => [
    { at: beat.at, kind: "step", beat },
    ...(beat.dropAt !== undefined ? [{ at: beat.dropAt, kind: "drop" as const, beat }] : []),
    ...(beat.settleAt !== undefined ? [{ at: beat.settleAt, kind: "settle" as const, beat }] : []),
  ]);
  const last = beats.at(-1);
  if (!ends || !last) return moments;
  const over = last.at + (last.arriveMs ?? 0) + (last.performMs ?? 0);
  return [...moments, { at: over, kind: "end", beat: last }];
}
