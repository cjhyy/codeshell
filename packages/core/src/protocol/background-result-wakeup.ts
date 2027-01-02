import { randomUUID } from "node:crypto";
import type { Engine } from "../engine/engine.js";
import { unnamedRunPermission } from "../engine/run-workspace.js";
import { logger } from "../logging/logger.js";
import { isPermissionMode, type PermissionMode } from "../permission-mode.js";
import { continuationPermission } from "../profile/permission-ceiling.js";
import { recordedRunPermission, sessionPermissions } from "../session/run-permission-profile.js";
import type { StreamEvent } from "../types.js";
import {
  notificationQueue,
  type NotificationQueue,
} from "../tool-system/builtin/agent-notifications.js";
import type { ApprovalRouter } from "../tool-system/permission.js";
import type { ChatSession, TurnOpts } from "./chat-session.js";
import type { ChatSessionManager } from "./chat-session-manager.js";
import { deliveredReports } from "../session/work-order-dispatch.js";
import type { TeamWake, WorkOrderReport } from "../session/work-order.js";
import { repliedTeamWake } from "./work-order-host.js";
import type { WorkspaceContext } from "../workspace/workspace-context.js";
import {
  BackgroundContinuationController,
  BackgroundResultDelivery,
} from "../session/background-continuation.js";
import type { BackgroundParkHost } from "./background-park.js";
import { backgroundParkWorkspaceKey } from "../runtime/background-wait.js";

interface BackgroundRunWorkspace {
  cwd?: string;
  workspaceContext?: WorkspaceContext;
}

/** What the Host lets a turn that no client sent run with. */
export interface BackgroundRunAdmission {
  permissionMode: PermissionMode;
  model?: string;
  effort?: string;
  /** Only for a team lead whose current round got a result. */
  team?: TeamWake;
}

/** Asks the Host for that decision. `run` is the permission of the turn this one goes on from,
 * `received` the member results it hands to a team lead. */
export type AdmitBackgroundRun = (
  session: ChatSession,
  run: PermissionMode,
  received?: WorkOrderReport[],
) => Promise<BackgroundRunAdmission>;

/** The Host's reply as such a decision. It may narrow `run`, never widen it. */
export function backgroundRunAdmission(
  reply: unknown,
  run?: PermissionMode,
): BackgroundRunAdmission {
  const { ok, permissionMode, model, effort } = reply as Record<string, unknown>;
  if (
    ok !== true ||
    !isPermissionMode(permissionMode) ||
    (run && continuationPermission(run, permissionMode) !== permissionMode) ||
    (model !== undefined && typeof model !== "string") ||
    (effort !== undefined && typeof effort !== "string")
  )
    throw Error("Background turn refused");
  const team = repliedTeamWake(reply);
  return { permissionMode, model, effort, ...(team && { team }) };
}

export function admittedTurnOpts({
  permissionMode,
  model,
  effort,
}: BackgroundRunAdmission): Pick<TurnOpts, "permissionMode" | "planMode" | "modelSelection"> {
  return {
    permissionMode,
    planMode: permissionMode === "plan",
    ...(model && { modelSelection: { key: model, effort } }),
  };
}

interface BackgroundResultWakeOptions {
  sessionId: string;
  manager: ChatSessionManager | null;
  rehydrate(sessionId: string): Promise<ChatSession | null>;
  approvalRouter: ApprovalRouter;
  onStream(event: StreamEvent): void;
  wakeRemaining?: () => void;
  notificationMailbox?: NotificationQueue;
  backgroundPark?: BackgroundParkHost;
  admitBackground?: AdmitBackgroundRun;
  /** Reconstruct fresh host authority for a cold, project-bound Session. */
  resolveWorkspace?(session: ChatSession): Promise<BackgroundRunWorkspace>;
}

/** The permission the Session's last turn ran with. No record of it means asking. */
export function lastRunPermission(session: ChatSession, sessionId: string): PermissionMode {
  return recordedRunPermission(session.engine.getSessionManager?.().readSessionState(sessionId));
}

/** Where no Host decides: `run`, held to what a turn that names no permission gets. */
export function heldRunPermission({ engine, id }: ChatSession, run: PermissionMode) {
  const own =
    engine.getConfig?.().permissionMode ?? unnamedRunPermission(engine.getSessionManager?.(), id);
  return continuationPermission(run, own);
}

/**
 * `captured` for the turn that goes on from it. What the Session allows is
 * read when that turn comes, not when it is queued.
 */
export function continuedTurnOpts(
  session: ChatSession,
  captured: TurnOpts,
  admit?: AdmitBackgroundRun,
): TurnOpts {
  return {
    ...captured,
    continues: true,
    admit: async () => {
      const run = captured.planMode
        ? "plan"
        : (captured.permissionMode ?? lastRunPermission(session, session.id));
      if (admit) return admittedTurnOpts(await admit(session, run));
      const { engine, id } = session;
      // The captured turn was given `run`; a record only narrows it.
      const own =
        engine.getConfig?.().permissionMode ??
        sessionPermissions(engine.getSessionManager?.(), id).own;
      return admittedTurnOpts({ permissionMode: continuationPermission(run, own) });
    },
  };
}

/**
 * Claim pending background results for one synthetic continuation.
 * Busy sessions are awaited so a completion cannot fall into the gap between
 * the notification bus callback and the interactive run-boundary re-check.
 */
export async function wakeSessionForBackgroundResults({
  sessionId,
  manager,
  rehydrate,
  approvalRouter,
  onStream,
  wakeRemaining,
  notificationMailbox = notificationQueue,
  backgroundPark,
  admitBackground,
  resolveWorkspace,
}: BackgroundResultWakeOptions): Promise<boolean> {
  const pending = () => {
    const parked = backgroundPark?.status(sessionId) ?? "inactive";
    return (
      parked === "ready" ||
      (parked === "inactive" && notificationMailbox.hasWakeableResults(sessionId))
    );
  };
  if (!manager) {
    logger.debug("bg_wakeup.skipped", { sessionId, reason: "no_chat_manager" });
    return false;
  }
  if (manager.isUnavailable(sessionId)) {
    logger.debug("bg_wakeup.skipped", { sessionId, reason: "session_unavailable" });
    return false;
  }
  if (!pending()) {
    logger.debug("bg_wakeup.skipped", { sessionId, reason: "no_pending_results" });
    return false;
  }
  let session = manager.get(sessionId) ?? (await rehydrate(sessionId));
  if (!session) {
    logger.debug("bg_wakeup.skipped", { sessionId, reason: "session_missing" });
    return false;
  }

  let runWorkspace: BackgroundRunWorkspace;
  for (;;) {
    if (manager.isUnavailable(sessionId) || manager.get(sessionId) !== session) {
      logger.debug("bg_wakeup.skipped", { sessionId, reason: "session_owner_changed" });
      return false;
    }
    while (session.isBusy()) {
      logger.debug("bg_wakeup.waiting_for_idle", {
        sessionId,
        pendingCount: notificationMailbox.getSnapshot(sessionId).length,
      });
      await session.settled;
      if (manager.isUnavailable(sessionId)) {
        logger.debug("bg_wakeup.skipped", {
          sessionId,
          reason: "session_became_unavailable",
        });
        return false;
      }
      const current = manager.get(sessionId);
      if (!current) {
        logger.debug("bg_wakeup.skipped", { sessionId, reason: "session_evicted_after_settle" });
        return false;
      }
      session = current;
    }

    // Headless/automation runs are one-shot and have no continuation consumer.
    if (session.engine.isHeadless()) {
      logger.debug("bg_wakeup.skipped", { sessionId, reason: "headless" });
      return false;
    }
    // A user Stop must win over a later background completion.
    if (session.wasCancelledSinceLastTurn()) {
      logger.debug("bg_wakeup.skipped", { sessionId, reason: "cancelled_since_last_turn" });
      return false;
    }

    if (!pending()) {
      logger.debug("bg_wakeup.skipped", { sessionId, reason: "no_pending_results" });
      return false;
    }
    const resolvedEngine = session.engine;
    const settledBeforeResolution = session.settled;
    try {
      if (resolveWorkspace) {
        runWorkspace = await resolveWorkspace(session);
      } else {
        const resolver = (
          session.engine as Engine & {
            resolveSessionRunWorkspace?: (sessionId: string) => BackgroundRunWorkspace;
          }
        ).resolveSessionRunWorkspace;
        runWorkspace = resolver?.call(session.engine, sessionId) ?? {};
      }
    } catch (error) {
      // Resolve before draining so an unavailable authoritative worktree context
      // leaves the completion recoverable by a later user run.
      logger.warn("bg_wakeup.workspace_unavailable", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    // Host resolution yields to other turns, Stop, close and root migration.
    // Validate ownership before consuming anything, and never carry a context
    // across an intervening run boundary even when that run already finished.
    if (manager.isUnavailable(sessionId) || manager.get(sessionId) !== session) {
      logger.debug("bg_wakeup.skipped", { sessionId, reason: "session_owner_changed" });
      return false;
    }
    if (session.wasCancelledSinceLastTurn()) {
      logger.debug("bg_wakeup.skipped", { sessionId, reason: "cancelled_since_last_turn" });
      return false;
    }
    if (
      session.isBusy() ||
      session.engine !== resolvedEngine ||
      session.settled !== settledBeforeResolution
    ) {
      continue;
    }
    break;
  }

  const owner = session;
  const ownerEngine = owner.engine;
  const ownerBoundary = owner.settled;
  const continuation = new BackgroundContinuationController(notificationMailbox, sessionId, {
    isCurrent: () =>
      !manager.isUnavailable(sessionId) &&
      manager.get(sessionId) === owner &&
      owner.engine === ownerEngine &&
      owner.settled === ownerBoundary,
    isStopped: () => owner.isBackgroundStopped(),
    isEligible: () =>
      !owner.isBusy() &&
      !owner.engine.isHeadless() &&
      owner.engine.isGoalContinuationBlocked?.(sessionId) !== true,
  });
  const parked = backgroundPark?.status(sessionId) ?? "inactive";
  const pendingParkClaim =
    parked === "ready" && continuation.canContinue()
      ? backgroundPark?.claimForWake(
          sessionId,
          runWorkspace.cwd,
          backgroundParkWorkspaceKey(runWorkspace.workspaceContext),
          () => continuation.canContinue(),
        )
      : undefined;
  const parkClaim = pendingParkClaim instanceof Promise ? await pendingParkClaim : pendingParkClaim;
  const delivery = parkClaim
    ? new BackgroundResultDelivery({
        message: parkClaim.message,
        acknowledge: () => {
          parkClaim.accept();
          return true;
        },
        restore: () => {
          parkClaim.finish();
          return 0;
        },
      })
    : parked === "inactive"
      ? continuation.claim()
      : undefined;
  if (!delivery) {
    logger.debug("bg_wakeup.skipped", { sessionId, reason: "no_pending_results" });
    return false;
  }
  const task = `<system-reminder>\n${delivery.message}\n</system-reminder>`;
  // A woken turn may itself wait again. Re-parking while delivering a parked
  // result is chained and bounded by the ledger, so it cannot loop forever.
  const parkOrigin = parkClaim?.origin ?? delivery.origin ?? `background-wake:${randomUUID()}`;
  const received = deliveredReports(sessionId, delivery);
  let dispatchStarted = false;
  try {
    let admitted: BackgroundRunAdmission | undefined;
    if (admitBackground) {
      try {
        admitted = await admitBackground(
          session,
          parkClaim?.permissionMode ?? lastRunPermission(session, sessionId),
          received,
        );
      } catch {
        logger.warn("bg_wakeup.admission_refused", { sessionId });
        return false;
      }
    }
    // The Host round trip can race Stop, eviction or an intervening user turn.
    if (admitBackground && !continuation.canContinue()) return false;
    delivery.assertCurrent();
    // The Host only judged the members' replies. Any other result wakes as usual.
    if (admitted?.team?.wait && received.length === delivery.results.length) {
      const held = new Set(delivery.ids);
      delivery.finish();
      // A result that arrived meanwhile found this wake in flight. Look again
      // once it is over, or the last reply of the step would wake nobody.
      setImmediate(() => {
        const rows = notificationMailbox.getSnapshot(sessionId);
        if (
          rows.some(
            (row) => row.kind === "result" && row.delivery === "idle-drain" && !held.has(row.id),
          )
        )
          wakeRemaining?.();
      });
      return false;
    }
    const result = await session.enqueueTurn(task, {
      injected: true,
      ...(parkClaim && { permissionMode: parkClaim.permissionMode }),
      ...(admitted && admittedTurnOpts(admitted)),
      ...(admitted?.team && { teamWake: admitted.team }),
      trigger: "background_wake",
      ...(delivery.ids.length && { backgroundDelivery: delivery }),
      backgroundParkOrigin: parkOrigin,
      ...(backgroundPark && {
        prepareBackgroundPark: backgroundPark.prepare(sessionId, parkOrigin, !!parkClaim),
      }),
      ...(!parkClaim && { assertCanStart: () => delivery.assertCurrent() }),
      ...(parkClaim && {
        assertCanStart: () => {
          if (owner.wasCancelledSinceLastTurn() || !parkClaim.begin())
            throw new Error("Background wait is no longer owned by this turn");
          dispatchStarted = true;
        },
      }),
      ...runWorkspace,
      onStream: (event) => {
        // Native terminal events are synthesized by the host. Its returned
        // outcome below also has to confirm that a model turn actually ran.
        if (event.type !== "turn_complete") delivery.observe(event);
        onStream(event);
      },
      approvalRouter,
    });
    // Native counts attempted model turns before dispatch. A failed request
    // with turnCount=1 is not evidence that the provider accepted this result.
    if (result.turnCount > 0 && result.reason === "completed") delivery.accept();
    if (!delivery.wasAccepted) {
      const restored = delivery.finish();
      logger.warn("bg_wakeup.turn_not_started", {
        sessionId,
        restored,
        reason: result.reason,
        text: result.text.slice(0, 500),
      });
      return false;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const restored = delivery.finish();
    if (delivery.withdrawn) {
      // A mixed claim was built before withdrawal. Its original text cannot be
      // sent, but the unaffected results still need their own automatic wake.
      if (restored > 0) wakeRemaining?.();
      return false;
    }
    if (parkClaim && !dispatchStarted) return false;
    logger.warn("bg_wakeup.turn_failed", { sessionId, error: message, restored });
    // A setup failure can occur before the turn loop emits its own terminal
    // event. Clear renderer busy state; only an unaccepted result is restored
    // for a later turn, because a partial response may already have acted on it.
    onStream({ type: "error", error: message || "background wakeup failed" });
    return false;
  } finally {
    delivery.finish();
  }
  return true;
}
