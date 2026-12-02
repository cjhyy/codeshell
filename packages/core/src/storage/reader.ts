import { parentPort, workerData } from "node:worker_threads";
import { isBusy, sqliteDriver, type StorageDatabase } from "./driver.js";

export { isBusy };

export interface StorageReaderContext {
  /** Read-only, `query_only` connection; each handler runs in one WAL snapshot. */
  db: Pick<StorageDatabase, "all" | "get">;
  sessionsRoot: string;
  config?: unknown;
}

/** Named read queries. Closures cannot cross threads, so the code lives here. */
export type StorageReadHandlers = Record<
  string,
  (ctx: StorageReaderContext, payload: unknown) => unknown | Promise<unknown>
>;

/** Attempts before a busy read is answered as `busy` for this call only. */
export const READ_BUSY_ATTEMPTS = 4;
const backoffMs = (attempt: number) => 5 * 4 ** (attempt - 1);

function isSqlite(error: unknown): boolean {
  const sql = error as { code?: unknown; errcode?: unknown };
  return (
    Number.isInteger(sql?.errcode) ||
    (typeof sql?.code === "string" && sql.code.startsWith("SQLITE_")) ||
    (typeof sql?.code === "string" && sql.code === "ERR_SQLITE_ERROR")
  );
}

interface ReadMessage {
  id: number;
  name: string;
  payload: unknown;
  attempt: number;
}

/**
 * Entry point for the storage read thread. Reads never run on the Host's
 * scheduling thread. A busy database is retried with bounded backoff and the
 * request goes back to the end of the queue between attempts; when attempts
 * run out only that call reports `busy`, and SQL mode stays on. Any other
 * SQLite failure closes the connection and reports `unavailable`.
 */
export async function serveStorageReader(handlers: StorageReadHandlers = {}): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error("Storage reader requires a parent");
  const { file, sessionsRoot, config } = workerData as {
    file: string;
    sessionsRoot: string;
    config?: unknown;
  };
  let db: StorageDatabase | undefined;
  try {
    const open = sqliteDriver();
    if (!open) throw new Error("Read-only driver unavailable");
    db = open(file, true);
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=0");
  } catch {
    db?.close();
    port.postMessage({ type: "ready", ok: false });
    return;
  }
  const queue: ReadMessage[] = [];
  let draining = false;
  let closed = false;
  let closeAfterDrain: (() => void) | undefined;
  const run = async (message: ReadMessage) => {
    if (closed || !db) {
      port.postMessage({ id: message.id, unavailable: true, error: "Storage reader is closed" });
      return;
    }
    const handler = Object.hasOwn(handlers, message.name) ? handlers[message.name] : undefined;
    if (!handler) {
      port.postMessage({ id: message.id, error: "Unknown storage read" });
      return;
    }
    const ctx: StorageReaderContext = { db, sessionsRoot, config };
    let value: unknown;
    try {
      db.exec("BEGIN DEFERRED");
      try {
        // Reads run one at a time, so an async handler keeps this snapshot to itself.
        value = await handler(ctx, message.payload);
        db?.exec("COMMIT");
      } catch (error) {
        try {
          db?.exec("ROLLBACK");
        } catch {
          /* BEGIN or the failed statement may already have ended it. */
        }
        throw error;
      }
    } catch (error) {
      if (isBusy(error)) {
        if (message.attempt < READ_BUSY_ATTEMPTS) {
          const next = { ...message, attempt: message.attempt + 1 };
          setTimeout(() => enqueue(next), backoffMs(message.attempt)).unref?.();
        } else port.postMessage({ id: message.id, busy: true });
        return;
      }
      if (isSqlite(error)) {
        // No stale results after a device or schema failure.
        closed = true;
        db?.close();
        db = undefined;
        port.postMessage({
          id: message.id,
          unavailable: true,
          error: error instanceof Error ? error.message : "Storage read failed",
        });
        return;
      }
      port.postMessage({
        id: message.id,
        error: error instanceof Error ? error.message : "Storage read failed",
      });
      return;
    }
    port.postMessage({ id: message.id, value });
  };
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      for (let message = queue.shift(); message; message = queue.shift()) {
        await run(message);
        // Yield so retries and new requests interleave fairly.
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      draining = false;
      closeAfterDrain?.();
    }
  };
  const enqueue = (message: ReadMessage) => {
    queue.push(message);
    void drain();
  };
  port.on("message", (message: { type?: string; id: number; name: string; payload: unknown }) => {
    if (message.type === "close") {
      // Let the read in progress finish; queued reads report unavailable.
      closed = true;
      const finish = () => {
        db?.close();
        db = undefined;
        port.postMessage({ id: message.id, value: true });
        port.close();
      };
      if (!draining) finish();
      else closeAfterDrain = finish;
      return;
    }
    enqueue({ id: message.id, name: message.name, payload: message.payload, attempt: 1 });
  });
  port.postMessage({ type: "ready", ok: true });
}
