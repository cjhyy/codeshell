import { recordSessionStop } from "../session/stop-state.js";
import { trackRunStart } from "./run-start-claims.js";
import { isGoalCutOff, releaseGoalDriver, type GoalConfig } from "../goal/lifecycle.js";
import { logger } from "../logging/logger.js";
import type { PermissionMode } from "../permission-mode.js";
import type { SessionManager } from "../session/session-manager.js";
import type { StreamEvent } from "../types.js";
import {
  admittedTurnOpts,
  lastRunPermission,
  type BackgroundRunAdmission,
} from "./background-result-wakeup.js";
import type { ChatSession, TurnOpts } from "./chat-session.js";
import type { ChatSessionManager } from "./chat-session-manager.js";

const CUT_OFF_TASK =
  "<system-reminder>\n上次退出时，这个持久目标的执行或它等待的后台任务被中断，被中断的后台任务不会再返回结果。这是 CodeShell 的自动继续，不是用户的新消息。请先核对实际进展，再读取当前持久目标并继续执行。\n</system-reminder>";

/** The expected Goal version is still the one a dead process was driving. */
export function isCutOffGoalVersion(
  sessions: SessionManager,
  sessionId: string,
  expected: { expectedGoalId?: string; expectedRevision?: number },
): boolean {
  const lifecycle = sessions.readSessionState(sessionId)?.goalLifecycle;
  return (
    isGoalCutOff(lifecycle) &&
    lifecycle?.goalId === expected.expectedGoalId &&
    lifecycle?.revision === expected.expectedRevision
  );
}

/**
 * Nothing drove the goal when its last process ended: the user stopped it, or
 * its run had ended. A result left over from that process must not restart it.
 */
export function isGoalLeftIdle(sessions: SessionManager, sessionId: string): boolean {
  const state = sessions.readSessionState(sessionId);
  if (state?.backgroundStopped) return true;
  const lifecycle = state?.goalLifecycle;
  return !!lifecycle && lifecycle.phase !== "terminal" && !lifecycle.driver;
}

/** A Stop for a session no engine holds: its goal may still be parked on background work. */
export function releaseStoredGoal(sessions: SessionManager, sessionId: string): boolean {
  const saved = recordSessionStop(sessions, sessionId, true);
  try {
    const state = sessions.exists(sessionId) ? sessions.readSessionState(sessionId) : undefined;
    if (state?.goalLifecycle)
      sessions.recordGoalProgress(state, state.goalLifecycle.goalId, {}, releaseGoalDriver);
  } catch (error) {
    logger.warn("goal.driver_persist_failed", { sessionId, error: String(error) });
  }
  return saved;
}

/**
 * Queue the synthetic continuation turn of a resumed Goal. A cold Session is
 * rebuilt from disk. The workspace is resolved like any other Core-started
 * turn (background wakeups, async answers) before the turn runs. Resolves null
 * when no interactive Session can run it.
 */
export async function queueGoalResumeTurn(input: {
  sessionId: string;
  goal: GoalConfig;
  existing?: ChatSession;
  /** The process driving the Goal died; nobody asked for this turn. */
  interrupted?: boolean;
  /** Mimi resumes it: nobody chose this turn's permission either. */
  continues?: boolean;
  /**
   * The Host's settings for this turn. `run` is the permission of the turn it
   * continues; without one the user asked, and the Session's own applies.
   */
  admit?(session: ChatSession, run?: PermissionMode): Promise<BackgroundRunAdmission>;
  manager: ChatSessionManager;
  wire(session: ChatSession): void;
  resolveWorkspace(session: ChatSession): Promise<Pick<TurnOpts, "cwd" | "workspaceContext">>;
  onStream(event: StreamEvent): void;
  approvalRouter: TurnOpts["approvalRouter"];
  onEnd(): void;
}): Promise<{ completion: Promise<boolean> } | null> {
  const start = new AbortController();
  const untrack = trackRunStart(input.manager, input.sessionId, start);
  try {
    let session = input.existing;
    if (!session) {
      session =
        (await input.manager.getOrCreatePersisted(input.sessionId, {}, true, {
          signal: start.signal,
        })) ?? undefined;
      if (!session) return null;
      input.wire(session);
    }
    if (session.engine.isHeadless()) return null;
    // Mimi's explicit Resume keeps the run's permission ceiling, but lifts Stop.
    const automatic = input.interrupted;
    if (automatic && session.isBackgroundStopped()) return null;
    const workspace = await input.resolveWorkspace(session);
    const admitted = await input.admit?.(
      session,
      input.interrupted || input.continues
        ? lastRunPermission(session, input.sessionId)
        : undefined,
    );
    // Same answer as for a Goal driven by an external runtime.
    if (admitted?.permissionMode === "plan")
      throw new Error("计划模式下不能继续目标，请先切换权限模式。");
    start.signal.throwIfAborted();
    if (
      (automatic && session.isBackgroundStopped()) ||
      input.manager.isUnavailable(input.sessionId) ||
      input.manager.get(input.sessionId) !== session
    )
      return null;
    return {
      completion: session
        .enqueueGoalResumeTurn(
          input.goal,
          {
            ...workspace,
            ...(admitted && admittedTurnOpts(admitted)),
            onStream: input.onStream,
            approvalRouter: input.approvalRouter,
          },
          input.interrupted ? CUT_OFF_TASK : undefined,
        )
        .finally(input.onEnd),
    };
  } finally {
    untrack();
  }
}
