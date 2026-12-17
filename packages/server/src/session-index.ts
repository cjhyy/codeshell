import { lstatSync, watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { openStateStorage, type StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { assertSessionFileId } from "@cjhyy/code-shell-host/session-files";
import { sessionHistoryNotifications } from "./session-history-notifications.js";
import {
  requestSessionHistoryRead,
  type SessionHistoryReadCommand,
  type SessionHistoryReadReply,
} from "./session-history-read.js";
import { listDiskSessions, listSessions, type DesktopSessionSummary } from "./sessions-service.js";
import type { SessionHistoryRow, SessionIndexPage } from "./session-index-reads.js";

function rootIsDirectory(root: string): boolean {
  try {
    const info = lstatSync(root);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

export type HubSessionCandidate = { dir: string; lastActiveAt: number; transcriptExists: boolean };

type ListOptions = Parameters<typeof listDiskSessions>[0];
const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const sibling = (name: string) => new URL(`./${name}${ext}`, import.meta.url);

export interface SessionIndex {
  hubCandidates(): Promise<HubSessionCandidate[] | undefined>;
  history(): Promise<DesktopSessionSummary[]>;
  list(options: ListOptions): ReturnType<typeof listDiskSessions>;
  changed(id: string): Promise<void>;
  outputPublished(sessionId: string): void;
  projectDirectory?(ids: readonly string[]): Promise<void>;
  /**
   * 历史索引的私有读取（四个 v3 读方法和附件定位），在业务存储线程里先续投
   * 再查询。调用方是已核对登记、访问权限和根目录的 Host：`command.context`
   * 只放它自己核实的事实，`command.params` 才是客户端参数。没有配置
   * `historyDirectory`、存储不可用或已关闭时为 `unavailable`。
   */
  readHistory<Command extends SessionHistoryReadCommand>(
    command: Command,
  ): Promise<SessionHistoryReadReply<Command>>;
  reconcile(): Promise<void>;
  close(): Promise<void>;
}

export function createSessionIndex(
  root: string,
  options: {
    workerUrl?: URL;
    readerUrl?: URL;
    /** Must register `sessionIndexReads` on its read thread. */
    storage?: Promise<StateStorage>;
    /** 注入已有 storage 时，其启动配置也须包含同一个历史目录。 */
    historyDirectory?: string;
    /** Write-only lane serving `serveSessionIndexMaintenance`. */
    maintenance?: Promise<StateStorage>;
    maintenanceUrl?: URL;
  } = {},
): SessionIndex {
  const sessionsRoot = resolve(root);
  const storage =
    options.storage ??
    openStateStorage(sessionsRoot, {
      workerUrl: options.workerUrl ?? sibling("session-index-worker"),
      readerUrl: options.readerUrl ?? sibling("session-index-reader"),
      workerConfig: options.historyDirectory
        ? { historyDirectory: resolve(options.historyDirectory) }
        : undefined,
    });
  const notifications = options.historyDirectory ? sessionHistoryNotifications(storage) : undefined;
  const maintenance =
    options.maintenance ??
    openStateStorage(sessionsRoot, {
      workerUrl: options.maintenanceUrl ?? sibling("session-index-maintenance"),
      reader: false,
    });
  let closed = false;
  // Reads wait for the first full pass; an unreconciled index is never served.
  let usable = false;
  let watcher: FSWatcher | undefined;
  let watchedInode: number | undefined;
  const dirty = new Map<string, number>();
  const queued = new Set<string>();
  let revision = 0;
  let batch: Promise<void> | undefined;
  let full: Promise<void> | undefined;

  async function reconcile(ids?: string[]) {
    const db = await maintenance;
    if (closed || db.mode !== "sqlite") return;
    try {
      const ok = await db.request<boolean>("sessions/reconcile", ids);
      if (!ok) usable = false;
      else if (!ids) usable = true;
    } catch {
      // A failed incremental update invalidates this snapshot until a full
      // pass succeeds. JSON remains authoritative and available in the interim.
      usable = false;
    }
  }

  function changed(id: string): Promise<void> {
    if (closed) return Promise.resolve();
    assertSessionFileId(id);
    dirty.set(id, ++revision);
    queued.add(id);
    return (batch ??= Promise.resolve().then(async () => {
      while (queued.size && !closed) {
        const ids: string[] = [];
        for (const key of queued) {
          ids.push(key);
          queued.delete(key);
          if (ids.length === 512) break;
        }
        const watermark = revision;
        await reconcile(ids);
        for (const key of ids) if ((dirty.get(key) ?? 0) <= watermark) dirty.delete(key);
      }
      batch = undefined;
    }));
  }

  // A non-recursive watch picks up legacy clients creating/removing directories.
  // Changes within old sessions are reconciled periodically. Current Desktop
  // writers notify the Host after committing state.json.
  function watchRoot() {
    try {
      const info = lstatSync(sessionsRoot);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        watcher?.close();
        watcher = undefined;
        return;
      }
      if (watcher && watchedInode === info.ino) return;
      watcher?.close();
      watchedInode = info.ino;
      const next = watch(sessionsRoot, { persistent: false }, (_event, name) => {
        if (name && /^[A-Za-z0-9_.-]{1,128}$/.test(name) && name !== "." && !name.includes(".."))
          void changed(name);
      });
      watcher = next;
      next.on("error", () => {
        next.close();
        if (next === watcher) watcher = undefined;
      });
    } catch {
      watcher?.close();
      watcher = undefined;
    }
  }

  function reconcileAll(): Promise<void> {
    if (closed) return Promise.resolve();
    watchRoot();
    return (full ??= reconcile().finally(() => {
      full = undefined;
    }));
  }

  watchRoot();
  const initial = reconcileAll();
  const timer = setInterval(() => {
    void reconcileAll();
  }, 60_000);
  timer.unref();
  return {
    async hubCandidates() {
      // Serve the first page from files while the initial SQLite scan runs.
      if (closed || !usable) return;
      const db = await storage;
      if (closed || !usable || db.mode !== "sqlite" || dirty.size || !rootIsDirectory(sessionsRoot))
        return;
      const queryRevision = revision;
      try {
        const rows =
          await db.query<Array<{ dir: string; lastActiveAt: number; hasTranscript: number }>>(
            "sessions/hubCandidates",
          );
        if (!rows || closed || !usable || dirty.size || revision !== queryRevision) return;
        return rows.map((row) => {
          assertSessionFileId(row.dir);
          if (
            row.dir.startsWith(".pending-") ||
            row.dir.startsWith("qchat-") ||
            !Number.isFinite(row.lastActiveAt) ||
            (row.hasTranscript !== 0 && row.hasTranscript !== 1)
          )
            throw Error("Invalid session list candidate");
          return {
            dir: row.dir,
            lastActiveAt: row.lastActiveAt,
            transcriptExists: row.hasTranscript === 1,
          };
        });
      } catch {
        return;
      }
    },
    async history() {
      const db = await storage;
      await initial;
      if (!closed && usable && db.mode === "sqlite") {
        const rows = await db.query<SessionHistoryRow[]>("sessions/history");
        if (rows) {
          if (!watcher) watchRoot();
          const indexed = new Map<string, DesktopSessionSummary | null>();
          for (const { file, title, ...row } of rows) {
            indexed.set(row.id, file ? { ...row, file, ...(title !== null && { title }) } : null);
          }
          // A CLI/SDK can publish the first session after this Host starts. One
          // non-recursive name listing finds it without reopening indexed files.
          const summaries = await listSessions(sessionsRoot, indexed);
          for (const row of summaries) if (!indexed.has(row.id)) void changed(row.id);
          return summaries;
        }
      }
      return (
        (await (await maintenance)
          .request<DesktopSessionSummary[]>("sessions/historyFallback")
          .catch(() => undefined)) ?? listSessions(sessionsRoot)
      );
    },
    async list(options) {
      const db = await storage;
      await initial;
      if (
        !closed &&
        usable &&
        db.mode === "sqlite" &&
        !(options.sessionId && dirty.has(options.sessionId)) &&
        // The index deliberately outlives a missing root; never list its rows
        // as if the Sessions were still on disk.
        rootIsDirectory(sessionsRoot)
      ) {
        // Null when the index cannot answer or the read stayed busy.
        const page = await db.query<SessionIndexPage>("sessions/list", options).catch(() => null);
        if (page && "publishedIds" in page) {
          // The file-backed catalog reapplies scope, order and paging while
          // maintenance repairs the affected index rows.
          for (const id of page.publishedIds) void changed(id);
        } else if (page) {
          if (!options.sessionId || page.sessions.length || options.cursor) return page;
          // A legacy writer can create its directory, allow the watcher to run,
          // then atomically publish state.json. Recover this ID without scanning
          // other Sessions or waiting for the next minute-long reconciliation.
          const current = await listDiskSessions(options, sessionsRoot);
          if (current.sessions.length) void changed(options.sessionId);
          return current;
        }
      }
      return listDiskSessions(options, sessionsRoot);
    },
    changed,
    async projectDirectory(ids) {
      if (closed || !notifications) return;
      for (const id of ids.slice(0, 8)) notifications.publish(id);
      await notifications.drain();
    },
    outputPublished(sessionId) {
      if (!closed) notifications?.publish(sessionId);
    },
    async readHistory(command) {
      if (closed || !options.historyDirectory) return { status: "unavailable" };
      return requestSessionHistoryRead(storage, command);
    },
    reconcile: reconcileAll,
    async close() {
      closed = true;
      clearInterval(timer);
      watcher?.close();
      await notifications?.drain();
      await batch;
      await full;
      if (!options.storage) await (await storage).close();
      if (!options.maintenance) await (await maintenance).close();
    },
  };
}
