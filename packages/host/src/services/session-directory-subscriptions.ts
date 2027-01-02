import { randomUUID } from "node:crypto";
import {
  sessionAccessRevoked,
  sessionV3,
  sessionV3Notifications,
  type SessionDirectoryEntry,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { DirectorySnapshot } from "./session-directory-query.js";
import { DirectoryError, directoryMethods, observeDirectory } from "./session-directory-service.js";

const upsert = "session-v2/session/upserted";
const removed = "session-v2/session/removed";
type Watch = {
  epoch: string;
  id: string;
  projectId?: string;
  n: number;
  rows: Map<string, SessionDirectoryEntry>;
  queueVersions?: Record<string, number>;
  teamVersions?: Record<string, number>;
  versions: Map<string, number>;
  seen: Set<string>;
  version: number;
};
export type DirectoryNotice = {
  method: typeof upsert | typeof removed | "host/streamResync";
  params: Record<string, unknown>;
};
type Options = {
  hostId: string;
  snapshot(projectId?: string): Promise<DirectorySnapshot>;
  current(): boolean;
  send(notice: DirectoryNotice): boolean;
  interval?: number;
};

function version(snapshot: DirectorySnapshot, id?: string) {
  return id === undefined ? snapshot.sequence : snapshot.versions[id]!;
}

/** One instance per physical connection. Single-flight pulls coalesce changes
 * from the worker, live waiters, mounts and defaults. Never enqueue snapshots. */
export class SessionDirectorySubscriptions {
  private readonly watches = new Map<string, Watch>();
  private timer?: ReturnType<typeof setInterval>;
  private wake?: ReturnType<typeof setTimeout>;
  private unobserve?: () => void;
  private dirty = new Set<string | undefined>();
  private reading = false;
  private generation = 0;
  private resync = false;
  private readonly attempts = new Map<string | undefined, symbol>();
  constructor(private readonly options: Options) {}

  async handle(method: string, params: unknown) {
    if (method === directoryMethods.unsubscribe) {
      const parsed = sessionV3[method].params.safeParse(params);
      if (!parsed.success) throw new DirectoryError(-32602, "无效的订阅参数");
      if (parsed.data.hostId !== this.options.hostId)
        throw new DirectoryError(sessionAccessRevoked, "订阅已失效");
      this.watches.delete(parsed.data.subscriptionId);
      if (!this.watches.size) this.stop();
      return {};
    }
    const parsed = sessionV3[directoryMethods.subscribe].params.safeParse(params);
    if (!parsed.success) throw new DirectoryError(-32602, "无效的订阅参数");
    const { hostId, projectId } = parsed.data;
    if (hostId !== this.options.hostId)
      throw new DirectoryError(sessionAccessRevoked, "订阅已失效");
    const generation = this.generation;
    const attempt = Symbol();
    this.attempts.set(projectId, attempt);
    let snapshot: DirectorySnapshot;
    try {
      snapshot = await this.options.snapshot(projectId);
      if (
        !this.options.current() ||
        generation !== this.generation ||
        this.attempts.get(projectId) !== attempt ||
        snapshot.hostId !== hostId ||
        version(snapshot, projectId) === undefined
      )
        throw new DirectoryError(sessionAccessRevoked, "订阅已失效");
    } finally {
      if (this.attempts.get(projectId) === attempt) this.attempts.delete(projectId);
    }
    for (const watch of this.watches.values())
      if (watch.projectId === projectId) this.watches.delete(watch.id);
    const id = randomUUID(),
      directoryVersion = version(snapshot, projectId);
    this.watches.set(id, {
      id,
      epoch: snapshot.epoch,
      projectId,
      n: 0,
      version: directoryVersion,
      seen: new Set(),
      queueVersions: snapshot.queueVersions,
      teamVersions: snapshot.teamVersions,
      rows: new Map(snapshot.sessions.map((s) => [s.sessionId, s])),
      versions: new Map(Object.entries(snapshot.versions)),
    });
    this.unobserve ??= observeDirectory(hostId, (project) => this.invalidate(project));
    this.timer ??= setInterval(() => void this.flush(true), this.options.interval ?? 4000);
    this.timer.unref?.();
    return { subscriptionId: id, directoryVersion, epoch: snapshot.epoch };
  }

  /** Capture before dispatch, commit only after the transport accepted the reply.
   * A resubscribe during the read must not inherit the old recipient's ids. */
  captureList() {
    const ids = [...this.watches.keys()];
    return (page: SessionV3Result<"session-v2/sessions/list">) => this.listed(page, ids);
  }

  /** The subscriber confirms first, buffers notices, then lists. In particular
   * never compare a global sequence with a project's listing barrier. */
  listed(
    page: SessionV3Result<"session-v2/sessions/list">,
    ids: Iterable<string> = this.watches.keys(),
  ) {
    if (page.hostId !== this.options.hostId || !this.options.current()) return;
    for (const id of ids) {
      const watch = this.watches.get(id);
      if (!watch) continue;
      if (watch.projectId !== undefined && watch.projectId !== page.projectId) continue;
      const prior = watch.versions.get(page.projectId) ?? 0;
      // Even a late response disclosed its ids. A newer snapshot may already
      // have removed them while they were still unseen. Never rewind its rows.
      if (page.directoryVersion > prior) watch.versions.set(page.projectId, page.directoryVersion);
      for (const row of page.sessions) {
        watch.seen.add(row.sessionId);
        if (!watch.rows.has(row.sessionId)) this.invalidate(page.projectId);
        if (page.directoryVersion > prior) watch.rows.set(row.sessionId, row);
      }
    }
  }

  invalidate(projectId?: string) {
    if (!this.watches.size) return;
    this.dirty.add(projectId);
    this.schedule();
  }

  private schedule() {
    if (this.wake || this.reading || !this.watches.size) return;
    this.wake = setTimeout(() => {
      this.wake = undefined;
      void this.flush();
    }, 400);
    this.wake.unref?.();
  }

  private stop() {
    this.unobserve?.();
    this.unobserve = undefined;
    this.dirty.clear();
    clearTimeout(this.wake);
    this.wake = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }
  close() {
    this.generation++;
    this.attempts.clear();
    this.stop();
    this.resync = false;
    this.watches.clear();
  }

  private emit(watch: Watch, method: typeof upsert | typeof removed, payload: object) {
    if (!this.options.current() || !this.watches.has(watch.id)) return false;
    const params = sessionV3Notifications[method].parse({
      subscriptionId: watch.id,
      n: ++watch.n,
      directoryVersion: watch.version,
      ...payload,
    });
    if (this.options.send({ method, params })) return true;
    this.resync = true;
    return false;
  }

  async flush(reconcile = false) {
    if (!this.watches.size) return;
    if (!this.options.current()) return this.close();
    if (reconcile) this.dirty.add(undefined);
    if (this.reading) return;
    if (!this.dirty.size && !this.resync) return;
    const dirty = this.dirty;
    this.dirty = new Set();
    this.reading = true;
    try {
      if (this.resync) {
        if (this.options.send({ method: "host/streamResync", params: { sessionIds: [] } }))
          this.close();
        return;
      }
      let count = 0;
      const watches = [...this.watches.values()];
      // A global snapshot covers this connection's authorized project views.
      // Never share the rows with another connection, even for the same device.
      const global = watches.some((w) => w.projectId === undefined);
      let shared: DirectorySnapshot | undefined;
      for (const watch of watches) {
        if (!this.watches.has(watch.id)) continue;
        if (watch.projectId !== undefined && !dirty.has(undefined) && !dirty.has(watch.projectId))
          continue;
        let snapshot: DirectorySnapshot;
        try {
          snapshot = global
            ? (shared ??= await this.options.snapshot())
            : await this.options.snapshot(watch.projectId);
        } catch (error) {
          if (!this.watches.has(watch.id)) continue;
          if (!this.options.current()) return this.close();
          if (error instanceof DirectoryError) {
            if (error.code === sessionAccessRevoked) {
              if (global) return this.close();
              this.watches.delete(watch.id);
              continue;
            }
            if (error.code === -32012 || error.code === -32021) {
              if (global) break;
              continue;
            }
          }
          throw error;
        }
        if (!this.watches.has(watch.id)) continue;
        if (!this.options.current() || this.options.hostId !== snapshot.hostId) return this.close();
        if (watch.epoch !== snapshot.epoch) {
          this.resync = true;
          return;
        }
        const next = version(snapshot, watch.projectId);
        if (next === undefined) {
          this.watches.delete(watch.id);
          continue;
        }
        if (
          next < watch.version ||
          [...watch.versions].some(
            ([id, v]) => snapshot.versions[id] !== undefined && snapshot.versions[id]! < v,
          )
        )
          continue;
        watch.version = next;
        const current = new Map(
          snapshot.sessions
            .filter((row) => watch.projectId === undefined || row.projectId === watch.projectId)
            .map((row) => [row.sessionId, row]),
        );
        for (const [sessionId, row] of current) {
          // Invalidate the existing authenticated view. No private payload or
          // new wire field is exposed to older directory subscribers. A lead's
          // row likewise tells clients to read its team's record again.
          if (watch.queueVersions?.[sessionId] === snapshot.queueVersions?.[sessionId] &&
              watch.teamVersions?.[sessionId] === snapshot.teamVersions?.[sessionId] &&
              JSON.stringify(watch.rows.get(sessionId)) === JSON.stringify(row)) continue;
          if (++count > 4096) {
            this.resync = true;
            return;
          }
          if (!this.emit(watch, upsert, { session: row })) return;
          watch.seen.add(sessionId);
        }
        for (const id of watch.seen) {
          if (current.has(id)) continue;
          if (++count > 4096) {
            this.resync = true;
            return;
          }
          if (!this.emit(watch, removed, { hostId: snapshot.hostId, sessionId: id })) return;
          watch.seen.delete(id);
        }
        watch.rows = current;
        watch.queueVersions = snapshot.queueVersions;
        watch.teamVersions = snapshot.teamVersions;
        watch.versions =
          watch.projectId === undefined
            ? new Map(Object.entries(snapshot.versions))
            : new Map([[watch.projectId, next]]);
      }
      if (!this.watches.size) this.stop();
    } catch {
      this.resync = true;
    } finally {
      this.reading = false;
      if (this.dirty.size || this.resync) this.schedule();
    }
  }
}
