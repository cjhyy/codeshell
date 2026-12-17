import { randomUUID } from "node:crypto";
import {
  sessionAccessRevoked,
  sessionV3,
  sessionV3Notifications,
  type SessionDirectoryEntry,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { DirectorySnapshot } from "./session-directory-query.js";
import { DirectoryError, directoryMethods } from "./session-directory-service.js";

const upsert = "session-v2/session/upserted";
const removed = "session-v2/session/removed";
type Watch = {
  epoch: string;
  id: string;
  projectId?: string;
  n: number;
  rows: Map<string, SessionDirectoryEntry>;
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
      rows: new Map(snapshot.sessions.map((s) => [s.sessionId, s])),
      versions: new Map(Object.entries(snapshot.versions)),
    });
    this.timer ??= setInterval(() => void this.flush(), this.options.interval ?? 400);
    this.timer.unref?.();
    return { subscriptionId: id, directoryVersion, epoch: snapshot.epoch };
  }

  /** The subscriber confirms first, buffers notices, then lists. In particular
   * never compare a global sequence with a project's listing barrier. */
  listed(page: SessionV3Result<"session-v2/sessions/list">) {
    for (const watch of this.watches.values()) {
      if (watch.projectId !== undefined && watch.projectId !== page.projectId) continue;
      const prior = watch.versions.get(page.projectId) ?? 0;
      if (page.directoryVersion >= prior) {
        watch.versions.set(page.projectId, page.directoryVersion);
        for (const row of page.sessions) {
          watch.seen.add(row.sessionId);
          watch.rows.set(row.sessionId, row);
        }
      }
    }
  }

  private stop() {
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

  async flush() {
    if (this.reading) return;
    this.reading = true;
    try {
      if (!this.options.current()) return this.close();
      if (this.resync) {
        if (this.options.send({ method: "host/streamResync", params: { sessionIds: [] } }))
          this.close();
        return;
      }
      let count = 0;
      for (const watch of [...this.watches.values()]) {
        const snapshot = await this.options.snapshot(watch.projectId);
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
        const current = new Map(snapshot.sessions.map((row) => [row.sessionId, row]));
        for (const [sessionId, row] of current) {
          if (JSON.stringify(watch.rows.get(sessionId)) === JSON.stringify(row)) continue;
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
        watch.versions = new Map(Object.entries(snapshot.versions));
      }
      if (!this.watches.size) this.stop();
    } catch (error) {
      if (error instanceof DirectoryError && (error.code === -32012 || error.code === -32021))
        return;
      this.resync = true;
    } finally {
      this.reading = false;
    }
  }
}
