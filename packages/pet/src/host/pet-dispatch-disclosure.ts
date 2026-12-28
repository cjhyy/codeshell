import { isPermissionMode } from "@cjhyy/code-shell-core/browser/session";
/** The bounded Session, Workspace and reusable-Session lists a manager turn may see. */
import {
  petExecutionOptions,
  type PetReusableSessionOption,
  type PetExecutionOption,
  type PetWorkspaceOption,
  type PetFollowUpItem,
  type PetFollowUpWake,
} from "../index.js";
import type { PetReusableSessionCandidate } from "./pet-dispatch-contracts.js";
import {
  NO_WORKSPACE_ID,
  normalizeWorkspacePath,
  reusableSessionId,
  workspaceIdForPath,
} from "./pet-dispatch-helpers.js";
import type { DesktopPetProjectionSnapshot } from "./pet-state-aggregator.js";

/**
 * Exported for tests. The aggregator snapshot is ordered by agentSessionId,
 * so the bounded window must re-rank by recency before truncating — otherwise
 * with >25 sessions Mimi would see an id-alphabetical subset.
 */
export function boundedWorld(snapshot: DesktopPetProjectionSnapshot): Record<string, unknown> {
  return {
    version: snapshot.version,
    generation: snapshot.generation,
    observedAt: snapshot.observedAt,
    workerState: snapshot.workerState,
    sessions: [...snapshot.sessions]
      // Defense in depth: never place ephemeral quick-chat metadata in the
      // trusted runtime context sent to Mimi, even if an older projection
      // producer accidentally includes it.
      .filter((session) => !session.agentSessionId.startsWith("qchat-"))
      .sort((left, right) => right.lastActivityAt - left.lastActivityAt)
      .slice(0, 25)
      .map((session) => ({
        agentSessionId: session.agentSessionId,
        title: session.title,
        workspace: session.workspaceDisplayName,
        runState: session.runState,
        phase: session.phase,
        summary: session.summary,
        queueDepth: session.queueDepth,
        pendingDecisionCount: session.pendingDecisionCount,
        observedAt: session.freshness.observedAt,
      })),
    pending: snapshot.pending
      .filter(
        (pending) => pending.status === "pending" && !pending.agentSessionId.startsWith("qchat-"),
      )
      .slice(0, 25)
      .map((pending) => ({
        agentSessionId: pending.agentSessionId,
        kind: pending.kind,
        title: pending.kind === "ask_user" ? "需要用户回答" : pending.title,
        toolName: pending.toolName,
        riskLevel: pending.riskLevel,
        createdAt: pending.createdAt,
      })),
  };
}

/** Offer the listed Workspaces under opaque ids, with their bounded execution targets. */
export function discloseWorkspaces(
  listedWorkspaces: readonly { path: string; name: string }[],
  directories: readonly { workspacePath: string | null; targets: PetExecutionOption[] }[],
  preferredProjectPath: string | undefined,
) {
  const workspacePathById = new Map<string, string | null>([[NO_WORKSPACE_ID, null]]);
  const workspaceIdByPath = new Map<string, string>();
  const petWorkspaces: PetWorkspaceOption[] = [
    {
      id: NO_WORKSPACE_ID,
      name: "No workspace",
      description: "Use only when the execution task is unrelated to every listed Workspace.",
    },
  ];
  for (const workspace of listedWorkspaces.slice(0, 63)) {
    if (!workspace.path || [...workspacePathById.values()].includes(workspace.path)) continue;
    const id = workspaceIdForPath(workspace.path);
    workspacePathById.set(id, workspace.path);
    workspaceIdByPath.set(normalizeWorkspacePath(workspace.path), id);
    petWorkspaces.push({
      id,
      name: workspace.name,
      description:
        workspace.path === preferredProjectPath
          ? `${workspace.path} (currently active)`
          : workspace.path,
    });
  }
  // Bound the extra ledger data without trimming identifiers. A
  // partially visible directory must never confer additional authority.
  let remaining = 24_000;
  for (const workspace of petWorkspaces) {
    const directory = directories.find(
      (row) => row.workspacePath === workspacePathById.get(workspace.id),
    );
    if (!directory) continue;
    const targets = petExecutionOptions(directory.targets);
    if (!targets) continue;
    const size = JSON.stringify(targets).length;
    if (size > remaining) continue;
    workspace.executionTargets = targets;
    remaining -= size;
  }
  return { workspacePathById, workspaceIdByPath, petWorkspaces };
}

/** Offer idle Sessions of the disclosed Workspaces, follow-up sources first. */
export function discloseReusableSessions({
  reusableSessionCandidates,
  listedFollowUps,
  workspaceIdByPath,
  snapshot,
  petSessionId,
  hostWake,
}: {
  reusableSessionCandidates: PetReusableSessionCandidate[];
  listedFollowUps: readonly PetFollowUpItem[];
  workspaceIdByPath: ReadonlyMap<string, string>;
  snapshot: DesktopPetProjectionSnapshot;
  petSessionId: string;
  hostWake: PetFollowUpWake | undefined;
}) {
  const unavailableSessionIds = new Set(
    snapshot.sessions
      .filter(
        (session) =>
          session.runState === "running" ||
          session.runState === "queued" ||
          session.pendingDecisionCount > 0,
      )
      .map((session) => session.agentSessionId),
  );
  const reusableSessionById = new Map<
    string,
    PetReusableSessionCandidate & { workspaceId: string }
  >();
  const reusableSessionCounts = new Map<string, number>();
  const petReusableSessions: PetReusableSessionOption[] = [];
  const followUpSelectors = new Set(listedFollowUps.map((item) => item.sessionSelector));
  const orderedReusableSessions = reusableSessionCandidates.sort((left, right) => {
    const leftIsFollowUp = followUpSelectors.has(reusableSessionId(left.sessionId));
    const rightIsFollowUp = followUpSelectors.has(reusableSessionId(right.sessionId));
    return Number(rightIsFollowUp) - Number(leftIsFollowUp);
  });
  for (const candidate of orderedReusableSessions) {
    if (
      petReusableSessions.length >= 32 ||
      !candidate.sessionId ||
      candidate.sessionId === petSessionId ||
      (hostWake && candidate.sessionId !== hostWake.sourceSessionId) ||
      unavailableSessionIds.has(candidate.sessionId)
    ) {
      continue;
    }
    const workspaceId =
      candidate.workspacePath === null
        ? NO_WORKSPACE_ID
        : workspaceIdByPath.get(normalizeWorkspacePath(candidate.workspacePath));
    const id = reusableSessionId(candidate.sessionId);
    const isFollowUp = followUpSelectors.has(id);
    if (!workspaceId || (!isFollowUp && (reusableSessionCounts.get(workspaceId) ?? 0) >= 6)) {
      continue;
    }
    if (reusableSessionById.has(id)) continue;
    reusableSessionById.set(id, { ...candidate, workspaceId });
    reusableSessionCounts.set(workspaceId, (reusableSessionCounts.get(workspaceId) ?? 0) + 1);
    petReusableSessions.push({
      id,
      workspaceId,
      name: candidate.title.slice(0, 120) || "Untitled Session",
      description: `status=${candidate.status ?? "idle"}; updated=${
        Number.isFinite(candidate.updatedAt)
          ? new Date(candidate.updatedAt).toISOString()
          : "unknown"
      }`,
    });
  }
  return { reusableSessionById, petReusableSessions };
}

/** Supply only the modes of Sessions already selected for this manager turn. */
export async function describeSessionPermissions(
  read: import("./pet-dispatch-contracts.js").PetDispatchOptions["sessionPermissions"],
  sessions: PetReusableSessionOption[],
  ids: string[],
): Promise<void> {
  if (!read || !ids.length) return;
  try {
    const modes = await read(ids);
    sessions.forEach((session, index) => {
      const mode = modes.get(ids[index]!);
      if (isPermissionMode(mode)) session.permission = mode;
    });
  } catch {
    // A missing preview does not change the Host's admission at launch.
  }
}
