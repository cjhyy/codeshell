import type { MimiCompanionState } from "../../../shared/mimi-companion";
import { packCueMs, packMove } from "./character-pack";
import { spriteCharacter } from "./sprite-characters";

export const SPRITE_ANIMATIONS = {
  idle: { row: 0, frames: 6 },
  right: { row: 1, frames: 8 },
  left: { row: 2, frames: 8 },
  waving: { row: 3, frames: 4 },
  typing: { row: 3, frames: 4 },
  jumping: { row: 4, frames: 5 },
  failed: { row: 5, frames: 8 },
  waiting: { row: 6, frames: 6 },
  running: { row: 7, frames: 6 },
  review: { row: 8, frames: 6 },
} as const;

export function spriteAnimation(
  state: MimiCompanionState,
  moving: "left" | "right" | null,
  cueActive = true,
): keyof typeof SPRITE_ANIMATIONS {
  if (moving) return moving;
  if (!cueActive) return "idle";
  if (state.activity.action === "error") return "failed";
  switch (state.activity.action) {
    case "complete":
      return "jumping";
    case "observe":
      return "review";
    case "click":
      // Clicking into a field reads as settling in to type; controls get a tap.
      return state.element === "text" ? "typing" : "waving";
    case "key":
    case "type":
      return "typing";
    case "scroll":
    case "working":
    case "drag":
      return "running";
    default:
      return "idle";
  }
}

/** How long a finished run is celebrated (or regretted) before rest. The host
 * holds the same activity a little longer (COMPLETE_DWELL_MS / ERROR_DWELL_MS). */
export const COMPLETE_CUE_MS = 1_600;
export const ERROR_CUE_MS = 1_800;

/** One-shot gesture budget. Typing instead follows the operation's start/end. */
export function companionCueDuration(state: MimiCompanionState): number {
  if (state.activity.action === "complete") return COMPLETE_CUE_MS;
  if (state.activity.action === "error") return ERROR_CUE_MS;
  const performer = spriteCharacter(state.appearance).performer;
  const move = performer && packMove(performer.pack, state, true, null);
  const pack = move && packCueMs(performer.pack.moves[move]!);
  if (pack) return pack;
  return state.activity.action === "idle"
    ? 0
    : Math.min(800, SPRITE_ANIMATIONS[spriteAnimation(state, null)].frames * 100);
}
