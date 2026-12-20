import type { MobileServerEvent } from "@cjhyy/code-shell-core";

export function rawApprovalResolvedRequestId(raw: unknown): string | null {
  const obj = raw as Record<string, unknown> | null;
  if (!obj || obj.method !== "agent/approvalResolved") return null;
  const params = obj.params as Record<string, unknown> | null;
  const requestId = params?.requestId;
  return typeof requestId === "string" && requestId ? requestId : null;
}

export interface ApprovalRoute {
  requestId: string;
  roomId?: string;
  sessionId?: string;
  connectionId?: string;
  generation?: number;
}

export function approvalRouteKey(route: ApprovalRoute): string {
  if (route.roomId !== undefined) return JSON.stringify(["room", route.roomId, route.requestId]);
  return JSON.stringify([
    route.sessionId ?? null,
    route.connectionId ?? null,
    route.generation ?? null,
    route.requestId,
  ]);
}

export function approvalMatchesRoute(approval: ApprovalRoute, route: ApprovalRoute): boolean {
  if (approval.roomId !== route.roomId) return false;
  if (
    (approval.connectionId !== undefined || approval.generation !== undefined) &&
    (route.sessionId !== approval.sessionId ||
      route.connectionId !== approval.connectionId ||
      route.generation !== approval.generation)
  )
    return false;
  return (
    approval.requestId === route.requestId &&
    (route.sessionId === undefined || approval.sessionId === route.sessionId) &&
    (route.connectionId === undefined || approval.connectionId === route.connectionId) &&
    (route.generation === undefined || approval.generation === route.generation)
  );
}

export function rawApprovalResolvedRoute(raw: unknown): ApprovalRoute | undefined {
  const requestId = rawApprovalResolvedRequestId(raw);
  if (!requestId) return undefined;
  const params = (raw as { params: Record<string, unknown> }).params;
  return {
    requestId,
    ...(typeof params.sessionId === "string" ? { sessionId: params.sessionId } : {}),
    ...(typeof params.connectionId === "string" ? { connectionId: params.connectionId } : {}),
    ...(typeof params.generation === "number" ? { generation: params.generation } : {}),
  };
}

export function removeResolvedApproval<T extends { requestId: string }>(
  approvals: T[],
  requestId: string,
): T[] {
  return approvals.filter((approval) => approval.requestId !== requestId);
}

export function markSessionUnread(
  unreadSessionIds: Set<string>,
  sessionId: string,
  activeSessionId?: string,
): Set<string> {
  if (!sessionId || sessionId === activeSessionId || unreadSessionIds.has(sessionId)) {
    return unreadSessionIds;
  }
  const next = new Set(unreadSessionIds);
  next.add(sessionId);
  return next;
}

export function clearUnreadSession(unreadSessionIds: Set<string>, sessionId?: string): Set<string> {
  if (!sessionId || !unreadSessionIds.has(sessionId)) return unreadSessionIds;
  const next = new Set(unreadSessionIds);
  next.delete(sessionId);
  return next;
}

export function pruneUnreadSessions(
  unreadSessionIds: Set<string>,
  sessionIds: Iterable<string>,
): Set<string> {
  const known = new Set(sessionIds);
  let changed = false;
  for (const id of unreadSessionIds) {
    if (!known.has(id)) {
      changed = true;
      break;
    }
  }
  if (!changed) return unreadSessionIds;
  const next = new Set<string>();
  for (const id of unreadSessionIds) {
    if (known.has(id)) next.add(id);
  }
  return next;
}

export interface RemoteAppOptions {
  /** Browser host features may observe notifications without opening a second
   * transport or changing the session/room reducer's ownership. */
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Keep navigation across projects independent of the selected conversation.
   * Omitted for legacy clients whose session catalog follows the selected project. */
  sessionCatalog?: "all";
  /** Discover and open standalone CLI histories alongside CodeShell sessions. */
  externalCliSessions?: boolean;
  /** Scan the selected project for older CLI histories only while its browser is open. */
  discoverExternalCliSessions?: boolean;
  externalRoomApprovals?: boolean;
  /** The workbench renders and answers external Goal consent requests. */
  externalGoalConsent?: boolean;
}

export function isStandaloneRoomEvent(event: MobileServerEvent): boolean {
  return (
    event.type.startsWith("ccRoom.") ||
    (event.type.startsWith("room.") && event.type !== "room.projects.ok") ||
    ("target" in event && event.target?.kind === "room")
  );
}
