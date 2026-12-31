import { logger } from "../logging/logger.js";
import type { SessionManager } from "./session-manager.js";

export type StopStateStore = Partial<
  Pick<SessionManager, "readSessionState" | "updateSessionState" | "getStorageDir" | "exists">
>;

type Write = {
  sessions: StopStateStore;
  sessionId: string;
  stopped: boolean;
  target?: { startedAt?: number; runId?: string };
};

// A cold Stop and a live turn can use different readers of the same directory.
// Keep only the latest intent, and never replay it against a replacement run.
const pending = new Map<string | StopStateStore, Map<string, Write>>();
let timer: ReturnType<typeof setTimeout> | undefined;

function flush() {
  for (const writes of pending.values()) for (const write of [...writes.values()]) persist(write);
}

function persist(write: Write): boolean {
  const { sessions, sessionId, stopped, target } = write;
  const key = sessions.getStorageDir?.() ?? sessions;
  const writes = pending.get(key);
  const discard = () => {
    if (writes?.delete(sessionId) && !writes.size) pending.delete(key);
    if (!pending.size && timer) {
      clearInterval(timer);
      timer = undefined;
      process.off("exit", flush);
    }
  };
  try {
    const state = sessions.readSessionState?.(sessionId);
    if (!state && sessions.exists?.(sessionId)) throw Error("Session state unavailable");
    if (
      state &&
      !state.ephemeral &&
      (state.backgroundStopped === true) !== stopped &&
      (!target ||
        (target.runId === state.runId &&
          (target.startedAt === undefined || target.startedAt === state.startedAt)))
    ) {
      write.target = { startedAt: state.startedAt, runId: state.runId };
      sessions.updateSessionState?.(
        sessionId,
        { backgroundStopped: stopped || undefined },
        state.runId,
      );
    }
    discard();
    return true;
  } catch (error) {
    if (!writes?.has(sessionId))
      logger.warn("session.stop_persist_failed", { sessionId, stopped, error: String(error) });
    // A cold read failure gives us no proof of which run was stopped. A later
    // successful read could belong to another run. Keep only a previously
    // identified write of the same intent, never an unbound retry.
    if (!write.target) {
      if (writes?.get(sessionId)?.stopped !== stopped) discard();
      return false;
    }
    if (!writes) pending.set(key, new Map([[sessionId, write]]));
    else writes.set(sessionId, write);
    if (!timer) {
      timer = setInterval(flush, 5000);
      timer.unref();
      process.once("exit", flush);
    }
    return false;
  }
}

/** Stop takes effect in memory before I/O. A newer user turn supersedes a failed write. */
export function recordSessionStop(
  sessions: StopStateStore | undefined,
  sessionId: string,
  stopped: boolean,
  activeRunId?: string,
): boolean {
  if (!sessions) return true;
  const target = activeRunId ? { runId: activeRunId } : undefined;
  return persist({ sessions, sessionId, stopped, target });
}

export function retrySessionStop(
  sessions: StopStateStore | undefined,
  sessionId: string,
  previouslySaved = true,
): boolean {
  const write = sessions && pending.get(sessions.getStorageDir?.() ?? sessions)?.get(sessionId);
  // No pending write may also mean the initial read failed before we knew
  // which run to target. Only a successful retry can clear that warning.
  return write ? persist(write) : previouslySaved;
}
