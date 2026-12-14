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

interface ApprovalResolution extends ApprovalRoute {
  /** Sessions it resolved; `undefined` when the route names none. */
  sessions: (string | undefined)[];
  observed: number;
  /** A local deadline, not an announcement; a repeat replaces the earlier one. */
  expired?: true;
}

/** Announcements remembered per connection to recognise a repeated resolution. */
const RESOLUTION_HISTORY = 512;

/** Host timers clamp longer delays to 1 ms; re-arm instead. */
const MAX_TIMER_DELAY = 2_147_483_647;

/** Both announcements of one resolution, possibly one with and one without its worker route. */
function sameResolution(a: ApprovalRoute, b: ApprovalRoute): boolean {
  const compatible = <T>(x: T | undefined, y: T | undefined) =>
    x === undefined || y === undefined || x === y;
  return (
    a.requestId === b.requestId &&
    a.roomId === b.roomId &&
    a.sessionId === b.sessionId &&
    compatible(a.connectionId, b.connectionId) &&
    compatible(a.generation, b.generation)
  );
}

/**
 * Which listed sessions wait for a person, for list badges only (never an
 * actionable card). The Host's complete waiting set from the latest accepted
 * catalog reply is authoritative for every row, registered or legacy. Requests
 * observed live after that reply was requested are added until they resolve
 * or expire. The waiting set is per session, so a resolution cannot prove its
 * session has nothing else waiting: when the set reports that session, or a
 * reply requested before the resolution reports it, the Host is asked again.
 * A request whose deadline passes is treated the same way, because the Host
 * may announce no resolution for it. A waiting set that already counted such a
 * request keeps reporting its session after the deadline, so the deadline of a
 * request the set superseded is kept (never shown) and, once it passes while
 * the current set still reports that session, the Host is asked again.
 * Nothing from an earlier connection is shown.
 */
export class SessionApprovalBadges {
  private connected = false;
  private snapshot: Set<string> | undefined;
  private readonly live = new Map<string, LiveApprovalBadge>();
  /** Requests with a deadline that a waiting set reporting their session superseded. */
  private readonly counted = new Map<string, LiveApprovalBadge>();
  /** Resolutions newer than some catalog reply still to arrive. */
  private resolutions: ApprovalResolution[] = [];
  private announced: ApprovalRoute[] = [];
  private rowFlags = false;
  private clock = 0;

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

  /**
   * Returns true when a session the reply reports was resolved after `mark`:
   * the reply may predate that resolution, so a fresh one is needed.
   */
  applySnapshot(ids: readonly string[] | undefined, mark: number, now: number): boolean {
    if (!this.connected) return false;
    // A deadline that passed before this reply, even if no timer ran yet, is newer than it.
    this.expire(now);
    if (!ids) {
      // An older Host only flags the rows of each page it sends.
      this.rowFlags = true;
      return false;
    }
    this.snapshot = new Set(ids);
    for (const [key, entry] of this.live) {
      if (entry.observed > mark) continue;
      this.live.delete(key);
      if (entry.expiresAt !== undefined) this.counted.set(key, entry);
    }
    // A set without the session proves none of its requests still waits.
    for (const [key, { sessionId }] of this.counted)
      if (!this.snapshot.has(sessionId)) this.counted.delete(key);
    // Later catalog requests are marked after every resolution kept here.
    this.resolutions = this.resolutions.filter((resolution) => resolution.observed > mark);
    return this.resolutions.some(({ sessions }) =>
      sessions.some((id) => (id === undefined ? ids.length > 0 : this.snapshot!.has(id))),
    );
  }

  /** The same route republished (for example without a deadline) replaces its entry. */
  observeRequest(request: Omit<LiveApprovalBadge, "observed">, now: number): boolean {
    if (!this.connected) return false;
    const key = approvalRouteKey(request);
    // Renewed, cancelled or expired: its old deadline no longer applies.
    this.counted.delete(key);
    if (request.expiresAt !== undefined && request.expiresAt <= now) {
      // An older reply may still count it; a later one is requested after this.
      this.recordExpiry(request);
      return this.live.delete(key);
    }
    this.live.set(key, { ...request, observed: ++this.clock });
    return true;
  }

  /** Returns true when the current waiting set may be stale and must be requested again. */
  observeResolution(route: ApprovalRoute): boolean {
    // CLI room approvals belong to rooms, not listed sessions.
    if (!this.connected || route.roomId !== undefined) return false;
    const sessions = new Set<string | undefined>();
    for (const known of [this.live, this.counted])
      for (const [key, entry] of known) {
        if (!approvalMatchesRoute(entry, route)) continue;
        known.delete(key);
        sessions.add(entry.sessionId);
      }
    if (this.announced.some((seen) => sameResolution(seen, route))) return false;
    this.announced = [...this.announced.slice(1 - RESOLUTION_HISTORY), route];
    if (!sessions.size) sessions.add(route.sessionId);
    this.resolutions.push({ ...route, sessions: [...sessions], observed: ++this.clock });
    return [...sessions].some((id) =>
      id === undefined ? !!this.snapshot?.size : this.snapshot?.has(id),
    );
  }

  /**
   * Drops requests whose deadline has passed; true when any was dropped. Like a
   * resolution, each expiry is newer than the catalog requests already sent, so a
   * reply to one of them that still reports its session asks the Host again once.
   */
  expire(now: number): boolean {
    return this.retire(now).changed;
  }

  /**
   * Expires passed deadlines; `recheck` when the current waiting set still
   * reports a session whose request expired, so only a fresh set can tell
   * whether anything else in it waits.
   */
  retire(now: number): { changed: boolean; recheck: boolean } {
    let changed = false;
    let recheck = false;
    for (const known of [this.live, this.counted])
      for (const [key, entry] of known)
        if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
          known.delete(key);
          this.recordExpiry(entry);
          changed = true;
          recheck ||= !!this.snapshot?.has(entry.sessionId);
        }
    return { changed, recheck };
  }

  /** Not an announcement: a later resolution or a reused request id stays unaffected. */
  private recordExpiry(entry: ApprovalRoute & { sessionId: string }) {
    const { requestId, roomId, sessionId, connectionId, generation } = entry;
    const route = { requestId, roomId, sessionId, connectionId, generation };
    const key = approvalRouteKey(route);
    this.resolutions = this.resolutions.filter((r) => !r.expired || approvalRouteKey(r) !== key);
    this.resolutions.push({
      ...route,
      sessions: [sessionId],
      observed: ++this.clock,
      expired: true,
    });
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
    let next: number | undefined;
    for (const known of [this.live, this.counted])
      for (const { expiresAt } of known.values())
        if (expiresAt !== undefined && (next === undefined || expiresAt < next)) next = expiresAt;
    return next;
  }

  private reset(): void {
    this.snapshot = undefined;
    this.rowFlags = false;
    this.live.clear();
    this.counted.clear();
    this.resolutions = [];
    this.announced = [];
  }
}

/** React binding: every change re-renders the listed rows; deadlines retire badges. */
export function useSessionApprovalBadges(enabled: boolean) {
  const [version, setVersion] = useState(0);
  const [badges] = useState(() => {
    const tracker = new SessionApprovalBadges();
    /** Asks the connection's Host for a fresh waiting set; dropped with the connection. */
    let recheck: (() => unknown) | undefined;
    const changed = <T>(result: T): T => {
      setVersion((value) => value + 1);
      return result;
    };
    return {
      tracker,
      /** Expires passed deadlines first: a request sent after them needs no second check. */
      mark: () => {
        if (enabled && tracker.expire(Date.now())) changed(true);
        return tracker.mark();
      },
      connect: (onRecheck?: () => unknown) => {
        recheck = onRecheck;
        return enabled && changed(tracker.connect());
      },
      disconnect: () => {
        recheck = undefined;
        return enabled && changed(tracker.disconnect());
      },
      /** A passed deadline made the current waiting set uncertain. */
      recheck: () => recheck?.(),
      snapshot: (ids: readonly string[] | undefined, mark: number) =>
        enabled && changed(tracker.applySnapshot(ids, mark, Date.now())),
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      const deadline = badges.tracker.nextDeadline();
      if (deadline === undefined) return;
      const delay = Math.min(MAX_TIMER_DELAY, Math.max(0, deadline - Date.now()));
      timer = setTimeout(() => {
        // Re-render only when a deadline was retired; the next effect arms the next one.
        const { changed, recheck } = badges.tracker.retire(Date.now());
        if (recheck) badges.recheck();
        if (changed) setVersion((value) => value + 1);
        else arm();
      }, delay);
    };
    arm();
    return () => clearTimeout(timer);
  }, [badges, version]);
  return [badges, version] as const;
}
