import { logger } from "../logging/logger.js";
import type { SessionManager } from "./session-manager.js";

export type StopStateStore = Partial<
  Pick<SessionManager, "readSessionState" | "updateSessionState">
>;

/** Stop is effective in memory before we attempt any I/O. Field-level updates
 * merge with Goal progress and with the final writes of the cancelled run. */
export function recordSessionStop(
  sessions: StopStateStore | undefined,
  sessionId: string,
  stopped: boolean,
): void {
  try {
    const state = sessions?.readSessionState?.(sessionId);
    if (!state || state.ephemeral || (state.backgroundStopped === true) === stopped) return;
    sessions?.updateSessionState?.(sessionId, { backgroundStopped: stopped || undefined });
  } catch (error) {
    logger.warn("session.stop_persist_failed", { sessionId, stopped, error: String(error) });
  }
}
