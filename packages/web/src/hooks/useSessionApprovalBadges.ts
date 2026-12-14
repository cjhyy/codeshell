import { useEffect, useState } from "react";
import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import type { WorkSessionSnapshot } from "./mobileSessionReads.js";
import { approvalMatchesRoute, approvalRouteKey, type ApprovalRoute } from "./remoteAppSync.js";

/** Registered (v2) rows plus the legacy rows they do not supersede, newest first. */
export function listedWorkSessions(
  workRead: WorkSessionSnapshot,
  legacySessions: readonly MobileSessionMeta[],
  projects: readonly MobileProjectMeta[],
): MobileSessionMeta[] {
  if (workRead.status === "upgrade" || workRead.status === "denied") return [];
  const workProjects = new Map(projects.map((project) => [project.id, project]));
  const registered = new Set(workRead.sessions.map(({ sessionId }) => sessionId));
  const v2 = workRead.sessions.map<MobileSessionMeta>((row) => ({
    id: row.sessionId,
    title: row.title,
    cwd: workProjects.get(row.projectId)?.path ?? "",
    updatedAt: row.createdAt,
    createdAt: row.createdAt,
    origin: "desktop",
  }));
  return [...v2, ...legacySessions.filter(({ id }) => !registered.has(id))].sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
}

interface LiveApprovalBadge extends ApprovalRoute {
  sessionId: string;
  observed: number;
  expiresAt?: number;
}

/**
 * Which listed sessions wait for a person, for list badges only (never an
 * actionable card). The Host's complete waiting set from the latest accepted
 * catalog reply is authoritative for every row, registered or legacy. Requests
 * observed live after that reply was requested are added until it resolves or
 * expires; a resolution for a session the snapshot reports cannot prove that
 * session has nothing else waiting, so it asks for a fresh snapshot.
 * Nothing from an earlier connection is shown.
 */
export class SessionApprovalBadges {
  private connected = false;
  private snapshot: Set<string> | undefined;
  private readonly live = new Map<string, LiveApprovalBadge>();
  private readonly resolved = new Set<string>();
  private rowFlags = false;
  private clock = 0;
  private staleAfter = 0;

  /** A new connection: forget everything until its Host answers again. */
  connect(): void {
    this.reset();
    this.connected = true;
  }

  disconnect(): void {
    this.reset();
    this.connected = false;
  }

  /** Mark recorded when a catalog request is sent. */
  mark(): number {
    return ++this.clock;
  }

  /** Returns true when a resolution arrived after `mark`, so the reply may be stale. */
  applySnapshot(ids: readonly string[] | undefined, mark: number): boolean {
    if (!this.connected) return false;
    if (!ids) {
      // An older Host only flags the rows of each page it sends.
      this.rowFlags = true;
      return false;
    }
    this.snapshot = new Set(ids);
    for (const [key, entry] of this.live) if (entry.observed <= mark) this.live.delete(key);
    return this.staleAfter > mark;
  }

  observeRequest(request: Omit<LiveApprovalBadge, "observed">, now: number): boolean {
    if (!this.connected) return false;
    if (request.expiresAt !== undefined && request.expiresAt <= now) return false;
    if (this.resolved.has(JSON.stringify([request.sessionId, request.requestId]))) return false;
    this.live.set(approvalRouteKey(request), { ...request, observed: ++this.clock });
    return true;
  }

  /** Returns true when the Host must be asked for a fresh waiting set. */
  observeResolution(route: ApprovalRoute): boolean {
    // CLI room approvals belong to rooms, not listed sessions.
    if (!this.connected || route.roomId !== undefined) return false;
    // The Host and its worker may both announce one resolution.
    const repeated =
      route.sessionId !== undefined &&
      this.resolved.has(JSON.stringify([route.sessionId, route.requestId]));
    const sessions = new Set<string | undefined>();
    for (const [key, entry] of this.live) {
      if (!approvalMatchesRoute(entry, route)) continue;
      this.live.delete(key);
      sessions.add(entry.sessionId);
      this.resolved.add(JSON.stringify([entry.sessionId, entry.requestId]));
    }
    if (!sessions.size) sessions.add(route.sessionId);
    if (route.sessionId !== undefined)
      this.resolved.add(JSON.stringify([route.sessionId, route.requestId]));
    const stale =
      !repeated &&
      [...sessions].some((id) =>
        id === undefined ? !!this.snapshot?.size : this.snapshot?.has(id),
      );
    if (stale) this.staleAfter = ++this.clock;
    return stale;
  }

  /** Badge for one listed row; `rowFlag` is the row's own catalog flag. */
  badges(now: number): (id: string, rowFlag?: boolean) => boolean {
    if (!this.connected) return () => false;
    const waiting = new Set(this.snapshot);
    for (const entry of this.live.values())
      if (entry.expiresAt === undefined || entry.expiresAt > now) waiting.add(entry.sessionId);
    const rowFlags = !this.snapshot && this.rowFlags;
    return (id, rowFlag) => waiting.has(id) || (rowFlags && rowFlag === true);
  }

  nextDeadline(): number | undefined {
    const deadlines = [...this.live.values()].flatMap((entry) =>
      entry.expiresAt === undefined ? [] : [entry.expiresAt],
    );
    return deadlines.length ? Math.min(...deadlines) : undefined;
  }

  private reset(): void {
    this.snapshot = undefined;
    this.rowFlags = false;
    this.live.clear();
    this.resolved.clear();
    this.staleAfter = 0;
  }
}

/** React binding: every change re-renders the listed rows; deadlines retire badges. */
export function useSessionApprovalBadges(enabled: boolean) {
  const [version, setVersion] = useState(0);
  const [badges] = useState(() => {
    const tracker = new SessionApprovalBadges();
    const changed = <T>(result: T): T => {
      setVersion((value) => value + 1);
      return result;
    };
    return {
      tracker,
      mark: () => tracker.mark(),
      connect: () => enabled && changed(tracker.connect()),
      disconnect: () => enabled && changed(tracker.disconnect()),
      snapshot: (ids: readonly string[] | undefined, mark: number) =>
        enabled && changed(tracker.applySnapshot(ids, mark)),
      request: (route: ApprovalRoute & { expiresAt?: number }) =>
        enabled &&
        route.sessionId !== undefined &&
        tracker.observeRequest({ ...route, sessionId: route.sessionId }, Date.now()) &&
        changed(true),
      /** True when the Host must be asked for a fresh waiting set. */
      resolve: (route: ApprovalRoute) => enabled && changed(tracker.observeResolution(route)),
      project: <T extends { id: string; awaitingApproval?: boolean }>(rows: T[]): T[] => {
        const badge = tracker.badges(Date.now());
        return rows.map(
          ({ awaitingApproval, ...row }) =>
            (badge(row.id, awaitingApproval) ? { ...row, awaitingApproval: true } : row) as T,
        );
      },
    };
  });
  useEffect(() => {
    const deadline = badges.tracker.nextDeadline();
    if (deadline === undefined) return;
    const timer = setTimeout(
      () => setVersion((value) => value + 1),
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [badges, version]);
  return [badges, version] as const;
}
