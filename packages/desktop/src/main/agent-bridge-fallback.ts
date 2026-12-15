// packages/desktop/src/main/agent-bridge-fallback.ts
//
// No-worker fallback replies for the agent bridge, split into its OWN module
// (no electron import) so it is unit-testable under bun without an Electron
// runtime. AgentBridge imports from here.

import type { SessionManager } from "@cjhyy/code-shell-core";

/** Minimal shape of a parsed inbound JSON-RPC line the bridge cares about. */
export interface ParsedRpc {
  id?: number | string;
  method?: string;
  params?: {
    cwd?: string;
    sessionId?: string;
    clientMessageId?: string;
    injected?: boolean;
    sourceSessionId?: string;
    targetSessionId?: string;
    forkKind?: "side";
    quickChatClaimId?: string;
    type?: string;
    objective?: string;
    paused?: boolean;
    expectedGoalId?: string;
    expectedRevision?: number;
    goalControlMethod?: string;
    goalControlAdmission?: unknown;
  };
}

export function isGoalControlMutation(method: unknown): method is string {
  return (
    method === "agent/goalUpdate" ||
    method === "agent/goalDelete" ||
    method === "agent/goalClear" ||
    method === "agent/goalExtend"
  );
}

export interface QuickChatForkRequest {
  requestId: number | string;
  sessionId: string;
  sourceSessionId?: string;
  ownerId: number;
  claimId: string;
}

export type QuickChatRunRequest = QuickChatForkRequest;

export function quickChatRunSessionId(parsed: ParsedRpc): string | null {
  const sessionId = parsed.params?.sessionId;
  return parsed.method === "agent/run" &&
    typeof sessionId === "string" &&
    /^qchat-[A-Za-z0-9.-]+$/.test(sessionId)
    ? sessionId
    : null;
}

export function quickChatRunRequest(
  parsed: ParsedRpc,
  ownerId: number,
): QuickChatRunRequest | null {
  const sessionId = quickChatRunSessionId(parsed);
  const quickChatClaimId = parsed.params?.quickChatClaimId;
  if (
    sessionId === null ||
    parsed.id === undefined ||
    typeof quickChatClaimId !== "string" ||
    !quickChatClaimId
  ) {
    return null;
  }
  return {
    requestId: parsed.id,
    sessionId,
    ownerId,
    claimId: quickChatClaimId,
  };
}

export function quickChatForkRequest(
  parsed: ParsedRpc,
  ownerId: number,
): QuickChatForkRequest | null {
  const { sourceSessionId, targetSessionId, quickChatClaimId } = parsed.params ?? {};
  if (
    parsed.method !== "agent/forkSession" ||
    parsed.id === undefined ||
    typeof targetSessionId !== "string" ||
    !/^qchat-[A-Za-z0-9.-]+$/.test(targetSessionId) ||
    typeof quickChatClaimId !== "string" ||
    !quickChatClaimId
  ) {
    return null;
  }
  return {
    requestId: parsed.id,
    sessionId: targetSessionId,
    ...(typeof sourceSessionId === "string" && sourceSessionId ? { sourceSessionId } : {}),
    ownerId,
    claimId: quickChatClaimId,
  };
}

export function forkSourceSessionId(parsed: ParsedRpc): string | null {
  const sourceSessionId = parsed.params?.sourceSessionId;
  return parsed.method === "agent/forkSession" &&
    typeof sourceSessionId === "string" &&
    sourceSessionId.length > 0
    ? sourceSessionId
    : null;
}

export function compactQuerySessionId(parsed: ParsedRpc): string | null {
  const sid = parsed.params?.sessionId;
  if (
    parsed.method === "agent/query" &&
    parsed.params?.type === "compact" &&
    typeof sid === "string" &&
    sid.length > 0
  ) {
    return sid;
  }
  return null;
}

/**
 * Un-pausing a goal is a drive request: Core must queue its continuation turn,
 * so (like run/fork/compact) it has to reach a live worker, not the disk fallback.
 */
export function goalResumeSessionId(parsed: ParsedRpc): string | null {
  const sid = parsed.params?.sessionId;
  const isUpdate =
    parsed.method === "agent/goalUpdate" ||
    (parsed.method === "agent/admittedGoalControl" &&
      parsed.params?.goalControlMethod === "agent/goalUpdate");
  return isUpdate && parsed.params?.paused === false && typeof sid === "string" && sid.length > 0
    ? sid
    : null;
}

/**
 * When no worker subprocess is live, decide whether the bridge can answer a
 * request WITHOUT the worker — and return the JSON-RPC response line to send,
 * or null to fall through to the "dropped" path.
 *
 * Two classes are answerable off-process:
 *   - Read-only registry queries (backgroundShells / backgroundWork): the
 *     in-RAM registry is gone with the worker, so the honest answer is "empty".
 *     Answering keeps the renderer's rpc() from hanging its 30s timeout (#7).
 *   - Disk-backed goal ops (goalGet / goalClear): a persistent goal lives ONLY
 *     in state.json, so it outlives the worker. Reading/clearing it needs only
 *     SessionManager, not a live Engine. Without this, "Clear goal" did nothing
 *     for an aborted goal session (worker already exited) — the goal was
 *     uncancellable from the UI. Mirrors core server.ts's disk-fallback intent.
 *
 * Requests with no `id` (notifications) and worker-only ops (run/cancel/approve)
 * return null — the caller drops them as before.
 */
export function buildNoChildFallbackReply(
  parsed: ParsedRpc,
  sessions: SessionManager,
  claimGoalControl?: () => boolean,
): string | null {
  const { id } = parsed;
  const guarded = parsed.method === "agent/admittedGoalControl";
  const method = guarded ? parsed.params?.goalControlMethod : parsed.method;
  if (id === undefined) return null;
  const respond = (result: unknown): string => JSON.stringify({ jsonrpc: "2.0", id, result });
  const cannotClaim = () => guarded && !claimGoalControl?.();
  const revoked = () =>
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32005, message: "Goal control expired or was revoked" },
    });
  if (guarded && !isGoalControlMutation(method)) return revoked();

  switch (method) {
    case "agent/backgroundShells":
      return respond({ shells: [] });
    case "agent/backgroundWork":
      return respond({ items: [] });
    case "agent/goalGet": {
      const sid = parsed.params?.sessionId;
      if (typeof sid !== "string" || !sid) return null;
      const goal = sessions.readActiveGoal(sid);
      // Same shape as core goalGetPayload; inlined because this module must
      // stay free of runtime imports (review-draft-response-gate loads it in a VM).
      const progress = goal ? sessions.readGoalProgress(sid) : undefined;
      return respond({
        ok: true,
        goal: goal ? goal.objective : null,
        ...(goal?.goalId ? { goalId: goal.goalId } : {}),
        ...(goal?.revision ? { revision: goal.revision } : {}),
        ...(goal?.setAtMs ? { setAtMs: goal.setAtMs } : {}),
        paused: goal?.paused === true,
        ...(goal?.paused === true && goal.pauseReason ? { pauseReason: goal.pauseReason } : {}),
        ...(goal && progress && progress.goalId === goal.goalId
          ? {
              progress: {
                rounds: progress.rounds,
                activeMs: progress.activeMs,
                ...(progress.runningSinceMs !== undefined
                  ? { runningSinceMs: progress.runningSinceMs }
                  : {}),
              },
            }
          : {}),
      });
    }
    case "agent/goalUpdate": {
      const sid = parsed.params?.sessionId;
      if (typeof sid !== "string" || !sid) return null;
      const objective =
        typeof parsed.params?.objective === "string" ? parsed.params.objective : undefined;
      const paused = typeof parsed.params?.paused === "boolean" ? parsed.params.paused : undefined;
      if (objective === undefined && paused === undefined) return null;
      // Writing paused:false to disk without a worker would report the goal as
      // resumed while nothing continues it. Keep it paused and say why.
      if (paused === false)
        return JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: "The agent worker could not be started; the goal is still paused.",
          },
        });
      const expectedGoalId = parsed.params?.expectedGoalId;
      const expectedRevision = parsed.params?.expectedRevision;
      if (
        typeof expectedGoalId !== "string" ||
        !expectedGoalId ||
        typeof expectedRevision !== "number" ||
        !Number.isInteger(expectedRevision) ||
        expectedRevision < 1
      ) {
        return null;
      }
      if (cannotClaim()) return revoked();
      const updated = sessions.updateActiveGoal(sid, {
        objective,
        paused,
        expectedGoalId,
        expectedRevision,
      })?.goal;
      return respond({
        ok: true,
        updated: !!updated,
        ...(updated
          ? {
              goal: updated.objective,
              ...(updated.goalId ? { goalId: updated.goalId } : {}),
              ...(updated.revision ? { revision: updated.revision } : {}),
              paused: updated.paused === true,
            }
          : {}),
      });
    }
    case "agent/goalDelete": {
      const sid = parsed.params?.sessionId;
      if (typeof sid !== "string" || !sid) return null;
      const expectedGoalId = parsed.params?.expectedGoalId;
      const expectedRevision = parsed.params?.expectedRevision;
      if (
        typeof expectedGoalId !== "string" ||
        !expectedGoalId ||
        typeof expectedRevision !== "number" ||
        !Number.isInteger(expectedRevision) ||
        expectedRevision < 1
      ) {
        return null;
      }
      if (cannotClaim()) return revoked();
      const deleted = sessions.clearActiveGoal(sid, {
        goalId: expectedGoalId,
        revision: expectedRevision,
      });
      return respond({ ok: true, deleted });
    }
    case "agent/goalClear": {
      const sid = parsed.params?.sessionId;
      if (typeof sid !== "string" || !sid) return null;
      const { expectedGoalId, expectedRevision } = parsed.params ?? {};
      const conditional = expectedGoalId !== undefined || expectedRevision !== undefined;
      if (
        conditional &&
        (typeof expectedGoalId !== "string" ||
          !expectedGoalId ||
          typeof expectedRevision !== "number" ||
          !Number.isInteger(expectedRevision) ||
          expectedRevision < 1)
      )
        return respond({ ok: true, cleared: false });
      if (cannotClaim()) return revoked();
      const cleared = sessions.clearActiveGoal(
        sid,
        conditional ? { goalId: expectedGoalId, revision: expectedRevision } : undefined,
      );
      return respond({ ok: true, cleared });
    }
    default:
      return null;
  }
}
