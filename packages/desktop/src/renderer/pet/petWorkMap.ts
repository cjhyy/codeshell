import type {
  PetExternalSessionLocator,
  PetPendingDecision,
  PetSessionProjection,
} from "../../preload/types";
import { petExternalSessionLocator } from "./petExternalSession";

/** Structured work group derived from projection state, never from title/summary text. */
export type PetWorkGroup = "running" | "pending" | "completed" | "other";

export type PetWorkState =
  | "needs-action"
  | "running"
  | "queued"
  | "failed"
  | "cancelled"
  | "completed"
  | "idle";

export interface PetWorkItem {
  id: string;
  group: PetWorkGroup;
  state: PetWorkState;
  workspace?: string;
  title: string;
  modelLabel?: string;
  detail?: string;
  lastActivityAt: number;
  /** Present when this item is an external-CLI (Codex/Claude) session. */
  external?: NonNullable<PetSessionProjection["external"]>;
  /** Highest-risk pending decision summary for this item, when waiting. */
  risk?: { level: "high" | "medium" | "low"; toolName?: string };
  navigation: {
    agentSessionId: string;
    requestId?: string;
    routeGeneration?: number;
    external?: PetExternalSessionLocator;
  };
}

/** Shared Tailwind tone classes for a pending decision's risk level. */
export const RISK_TONE: Record<"high" | "medium" | "low", string> = {
  high: "bg-status-err/15 text-status-err",
  medium: "bg-status-warn/15 text-status-warn",
  low: "bg-muted text-muted-foreground",
};

export interface PetWorkBucket {
  group: PetWorkGroup;
  items: PetWorkItem[];
}

export interface PetWorkspaceWorkGroup {
  workspace?: string;
  buckets: PetWorkBucket[];
  latestActivityAt: number;
}

export interface PetWorkMap {
  groups: PetWorkspaceWorkGroup[];
  /** All included work, newest first, including rows the display limits omit.
   *  Search and filters group it on demand (see groupWorkItems). */
  allItems?: PetWorkItem[];
  counts: Record<PetWorkGroup, number>;
  itemIds: Record<PetWorkGroup, string[]>;
  dismissedCount: number;
  hiddenCount: number;
  /** Retained for the footer contract; structured classification keeps it at 0. */
  unclassifiedCount: number;
}

const GROUP_ORDER: readonly PetWorkGroup[] = ["running", "pending", "completed", "other"];

/** Branch order in the work inbox: what needs the user first. */
export const PET_WORK_BRANCH_ORDER: readonly PetWorkGroup[] = [
  "pending",
  "running",
  "completed",
  "other",
];

const DISPLAY_LIMITS: Record<PetWorkGroup, number> = {
  running: 16,
  pending: 16,
  completed: 8,
  other: 8,
};

/**
 * Pure, presentation-only projection. Classification is derived exclusively
 * from the projection's structured state (runState / terminal / pending
 * decisions), never from title/summary text. Any session that does not match a
 * concrete state falls into the "other" bucket so nothing is ever hidden.
 *
 * Actionable follow-ups deliberately do not come from this generic session
 * projection. They have one canonical source: the summarized rows rendered by
 * PetFollowUpSection and exposed to Mimi through FollowUps/ManageFollowUp.
 * A terminal-completed session is therefore simply "completed", whether its
 * worker is still idle or has already been reclaimed.
 */
function classify(
  session: PetSessionProjection,
  pending: PetPendingDecision | undefined,
): { group: PetWorkGroup; state: PetWorkState } {
  if (pending) return { group: "pending", state: "needs-action" };
  if (session.pendingDecisionCount > 0) return { group: "pending", state: "needs-action" };
  if (session.runState === "running") return { group: "running", state: "running" };
  if (session.runState === "queued") return { group: "running", state: "queued" };
  if (session.terminal?.status === "failed") return { group: "other", state: "failed" };
  if (session.terminal?.status === "cancelled") return { group: "other", state: "cancelled" };
  if (session.terminal?.status === "completed") {
    return { group: "completed", state: "completed" };
  }
  return { group: "other", state: "idle" };
}

function itemFromSession(
  session: PetSessionProjection,
  pending: PetPendingDecision | undefined,
): PetWorkItem {
  const { group, state } = classify(session, pending);
  const externalLocator = petExternalSessionLocator(session);
  const idPrefix =
    group === "pending"
      ? `pending:${session.agentSessionId}:${pending?.requestId ?? "self"}`
      : `${group}:${session.agentSessionId}`;
  return {
    id: idPrefix,
    group,
    state,
    workspace: session.workspaceDisplayName,
    title: session.title ?? session.workspaceDisplayName ?? session.agentSessionId.slice(-8),
    ...(session.modelLabel ? { modelLabel: session.modelLabel } : {}),
    detail: pending?.title ?? session.summary,
    lastActivityAt: pending
      ? Math.max(session.lastActivityAt, pending.createdAt)
      : session.lastActivityAt,
    ...(session.external ? { external: { ...session.external } } : {}),
    ...(pending?.riskLevel || pending?.toolName
      ? {
          risk: {
            level: pending.riskLevel ?? "low",
            ...(pending.toolName ? { toolName: pending.toolName } : {}),
          },
        }
      : {}),
    navigation: {
      agentSessionId: session.agentSessionId,
      requestId: pending?.requestId,
      routeGeneration: pending?.routeGeneration,
      ...(externalLocator ? { external: externalLocator } : {}),
    },
  };
}

function pendingWithoutSession(pending: PetPendingDecision): PetWorkItem {
  return {
    id: `pending:${pending.agentSessionId}:${pending.requestId}`,
    group: "pending",
    state: "needs-action",
    title: pending.title,
    detail: pending.kind === "ask_user" ? "需要回答" : pending.toolName,
    lastActivityAt: pending.createdAt,
    ...(pending.riskLevel || pending.toolName
      ? {
          risk: {
            level: pending.riskLevel ?? "low",
            ...(pending.toolName ? { toolName: pending.toolName } : {}),
          },
        }
      : {}),
    navigation: {
      agentSessionId: pending.agentSessionId,
      requestId: pending.requestId,
      routeGeneration: pending.routeGeneration,
    },
  };
}

export function groupWorkItems(items: readonly PetWorkItem[]): PetWorkspaceWorkGroup[] {
  const groupsByWorkspace = new Map<string, PetWorkspaceWorkGroup>();
  for (const item of items) {
    const key = item.workspace ?? "";
    const group = groupsByWorkspace.get(key) ?? {
      workspace: item.workspace,
      buckets: GROUP_ORDER.map((g) => ({ group: g, items: [] as PetWorkItem[] })),
      latestActivityAt: 0,
    };
    group.buckets.find((bucket) => bucket.group === item.group)!.items.push(item);
    group.latestActivityAt = Math.max(group.latestActivityAt, item.lastActivityAt);
    groupsByWorkspace.set(key, group);
  }
  return [...groupsByWorkspace.values()]
    .map((group) => ({
      ...group,
      buckets: group.buckets.filter((bucket) => bucket.items.length > 0),
    }))
    .sort((left, right) => right.latestActivityAt - left.latestActivityAt);
}

export function buildPetWorkMap(
  sessions: readonly PetSessionProjection[],
  pending: readonly PetPendingDecision[],
  options: {
    dismissedIds?: ReadonlySet<string>;
    excludedSessionIds?: ReadonlySet<string>;
    workspaceFilter?: string;
  } = {},
): PetWorkMap {
  const sessionsById = new Map(sessions.map((session) => [session.agentSessionId, session]));
  const pendingSessions = new Set<string>();
  const items: PetWorkItem[] = [];
  for (const decision of pending) {
    if (options.excludedSessionIds?.has(decision.agentSessionId)) continue;
    pendingSessions.add(decision.agentSessionId);
    const session = sessionsById.get(decision.agentSessionId);
    items.push(session ? itemFromSession(session, decision) : pendingWithoutSession(decision));
  }
  for (const session of sessions) {
    if (
      options.excludedSessionIds?.has(session.agentSessionId) ||
      pendingSessions.has(session.agentSessionId)
    )
      continue;
    items.push(itemFromSession(session, undefined));
  }

  const dismissedCount = items.filter((item) => options.dismissedIds?.has(item.id)).length;
  const included = items
    .filter((item) => !options.dismissedIds?.has(item.id))
    .filter((item) => !options.workspaceFilter || item.workspace === options.workspaceFilter);
  included.sort((left, right) => right.lastActivityAt - left.lastActivityAt);

  const counts = Object.fromEntries(
    GROUP_ORDER.map((group) => [group, included.filter((i) => i.group === group).length]),
  ) as Record<PetWorkGroup, number>;
  const itemIds = Object.fromEntries(
    GROUP_ORDER.map((group) => [group, included.filter((i) => i.group === group).map((i) => i.id)]),
  ) as Record<PetWorkGroup, string[]>;

  const visible = GROUP_ORDER.flatMap((group) =>
    included.filter((item) => item.group === group).slice(0, DISPLAY_LIMITS[group]),
  );
  return {
    groups: groupWorkItems(visible),
    allItems: included,
    counts,
    itemIds,
    dismissedCount,
    hiddenCount: included.length - visible.length,
    unclassifiedCount: 0,
  };
}
