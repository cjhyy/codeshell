import type { ComponentType } from "react";
import type { MimiCompanionAction, MimiCompanionState } from "../../../shared/mimi-companion";
import type { PathCurve } from "./companion-motion";
import type { ActTempo, BallFlight } from "./sprite-act";

/** The way to the next place of work. */
export interface CharacterTrip {
  id: number;
  curve?: PathCurve;
  ms: number;
  distance: number;
  toLeft: boolean;
  /** Mostly up or down. */
  vertical: boolean;
}

/** One presentation contract for every character renderer. */
export interface CharacterActorProps {
  state: MimiCompanionState;
  reducedMotion: boolean;
  moving: "left" | "right" | null;
  cueActive: boolean;
  /** An operation has begun, and she is about to set off for it. */
  approaching?: boolean;
  trip?: CharacterTrip;
  /** When the gesture touches its target, and how long there is for it. */
  tempo?: ActTempo;
  onReady(): void;
  onError(message: string): void;
  /** A one-shot move reached its contact frame (the paw meets the target). */
  onContact?(activityId: string): void;
  /** The ball leaves for the target; whoever listens draws it in the air. */
  onThrow?(flight: BallFlight): void;
  /** The motion composer's pick among equivalent gestures (kick / stomp / point). */
  pose?: string;
}

/** What an appearance can actually perform. CUA never depends on it: a
 * missing action degrades through `fallback`, then to idle. */
export interface EffectSet {
  kind: "sprite";
  supports: ReadonlySet<MimiCompanionAction>;
  fallback: Partial<Record<MimiCompanionAction, MimiCompanionAction>>;
  /** Actions that loop while their operation runs; the rest play once. */
  loop: ReadonlySet<MimiCompanionAction>;
}

export interface CharacterRenderer {
  id: MimiCompanionState["appearance"];
  label: string;
  Actor: ComponentType<CharacterActorProps>;
  effects: EffectSet;
}

/** Resolve an action to one the effect set supports, never inventing motion. */
export function effectAction(set: EffectSet, action: MimiCompanionAction): MimiCompanionAction {
  let current = action;
  for (let hops = 0; hops < 4; hops++) {
    if (set.supports.has(current)) return current;
    const next = set.fallback[current];
    if (!next) break;
    current = next;
  }
  return "idle";
}

const ALL_ACTIONS: readonly MimiCompanionAction[] = [
  "idle",
  "observe",
  "click",
  "type",
  "scroll",
  "drag",
  "key",
  "working",
  "complete",
  "error",
];

/** The bundled sprite atlas has a row for every action (see sprite-animation). */
export const SPRITE_EFFECTS: EffectSet = {
  kind: "sprite",
  supports: new Set(ALL_ACTIONS),
  fallback: {},
  loop: new Set(["type", "key", "working", "scroll", "drag"]),
};
