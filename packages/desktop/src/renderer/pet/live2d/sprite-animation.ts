import type { MimiCompanionState } from "../../../shared/mimi-companion";
import { gestureKind } from "./acting";
import { naturalMs } from "./sprite-act";
import { spriteCharacter } from "./sprite-characters";

/** How long a finished run is celebrated (or regretted) before rest. The host
 * holds the same activity a little longer (RUN_END_RESET_MS). */
export const COMPLETE_CUE_MS = 1_600;
export const ERROR_CUE_MS = 1_800;
const HOLD_MS = 120;

/** One-shot gesture budget: enough for any gesture the character may pick.
 * Typing instead follows the operation's start/end. */
export function companionCueDuration(state: MimiCompanionState): number {
  if (state.activity.action === "complete") return COMPLETE_CUE_MS;
  if (state.activity.action === "error") return ERROR_CUE_MS;
  const { acts, gestures } = spriteCharacter(state.appearance).acting;
  const kind = gestureKind(state);
  const names = (kind && gestures[kind]) ?? [];
  return names.length ? Math.max(...names.map((name) => naturalMs(acts[name]!))) + HOLD_MS : 0;
}
