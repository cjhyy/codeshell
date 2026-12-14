import type { MobileServerEvent } from "@cjhyy/code-shell-core";

export interface SessionReplayEntry {
  seq: number;
  event: unknown;
}

export interface SessionReplaySelection {
  events: unknown[];
  cursor: number;
}

/** The Main process owns one sequence domain; legacy peers omit its epoch. */
export interface SessionStreamCursor {
  epoch?: string;
  appliedSeq: number;
  observedSeq: number;
  awaitingSnapshot: boolean;
  /** A selected durable history has no cursor linking it to this live log. */
  historyUnpaired?: boolean;
}

export function alignSessionEpoch(cursor: SessionStreamCursor, epoch?: string): boolean {
  if (!epoch || epoch === cursor.epoch) return false;
  // A legacy cursor is also untrusted when the peer first supplies an epoch.
  // Missing epoch on a later legacy packet must not erase a known domain.
  cursor.epoch = epoch;
  cursor.appliedSeq = 0;
  cursor.observedSeq = 0;
  // A history read without an associated cursor remains unpaired even when
  // the next packet is the first one to identify another Main lifetime.
  if (!cursor.historyUnpaired) cursor.historyUnpaired = undefined;
  return true;
}

export function selectSessionReplayEntries(
  entries: SessionReplayEntry[],
  appliedSeq: number,
): SessionReplaySelection {
  let cursor = appliedSeq;
  const events: unknown[] = [];
  for (const entry of entries) {
    if (entry.seq > appliedSeq) {
      events.push(entry.event);
      if (entry.seq > cursor) cursor = entry.seq;
    }
  }
  return { events, cursor };
}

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

export function roomMessageSeq(msg: unknown): number | undefined {
  const seq = (msg as { seq?: unknown } | null)?.seq;
  return typeof seq === "number" && Number.isFinite(seq) ? seq : undefined;
}

export function markRoomSeqApplied(
  appliedSeqs: Map<string, Set<number>>,
  roomId: string,
  seq: number,
): void {
  let set = appliedSeqs.get(roomId);
  if (!set) {
    set = new Set<number>();
    appliedSeqs.set(roomId, set);
  }
  set.add(seq);
  if (set.size > 1000) {
    const sorted = [...set].sort((a, b) => a - b);
    for (const old of sorted.slice(0, set.size - 1000)) set.delete(old);
  }
}

export function filterNewRoomMessages(
  roomId: string,
  messages: unknown[],
  appliedSeqs: Map<string, Set<number>>,
): unknown[] {
  const seen = appliedSeqs.get(roomId);
  const next: unknown[] = [];
  for (const msg of messages) {
    const seq = roomMessageSeq(msg);
    if (seq !== undefined && seen?.has(seq)) continue;
    next.push(msg);
  }
  return next;
}

export function maxRoomSeq(current: number, messages: unknown[], latestSeq?: number): number {
  let next = typeof latestSeq === "number" && Number.isFinite(latestSeq) ? latestSeq : current;
  for (const msg of messages) {
    const seq = roomMessageSeq(msg);
    if (seq !== undefined && seq > next) next = seq;
  }
  return next;
}

export function noteSessionSeq(
  latestSeqs: Map<string, number>,
  sessionId: string,
  seq: number,
): boolean {
  if (!Number.isFinite(seq)) return false;
  const current = latestSeqs.get(sessionId) ?? 0;
  if (seq <= current) return false;
  latestSeqs.set(sessionId, seq);
  return true;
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

/**
 * Merge one session-list page into the rows already shown. A first page
 * replaces the list unless `retain` keeps older loaded rows (new activity may
 * have moved them to a later page); an appended page adds to it. Rows the page
 * does not carry take their approval badge from the host's complete waiting
 * set, so a handled approval stops showing; an older host without that set
 * leaves them as they were.
 */
export function mergeSessionListPage<T extends { id: string; awaitingApproval?: boolean }>(
  previous: readonly T[],
  page: { sessions: readonly T[]; awaitingApprovalSessionIds?: readonly string[] },
  { append, retain }: { append: boolean; retain: boolean },
): T[] {
  if (!append && !retain) return [...page.sessions];
  const waiting = page.awaitingApprovalSessionIds && new Set(page.awaitingApprovalSessionIds);
  const withBadge = (row: T): T => {
    if (!waiting || waiting.has(row.id) === Boolean(row.awaitingApproval)) return row;
    const { awaitingApproval: _stale, ...rest } = row;
    return (waiting.has(row.id) ? { ...rest, awaitingApproval: true } : rest) as T;
  };
  if (append) {
    const byId = new Map(previous.map((row) => [row.id, withBadge(row)]));
    for (const row of page.sessions) byId.set(row.id, row);
    return [...byId.values()];
  }
  const refreshed = new Set(page.sessions.map((row) => row.id));
  return [...page.sessions, ...previous.filter((row) => !refreshed.has(row.id)).map(withBadge)];
}

export interface RemoteAppOptions {
  /** The native workbench negotiates one output owner per selected Session. */
  workSessionV2?: boolean;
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
