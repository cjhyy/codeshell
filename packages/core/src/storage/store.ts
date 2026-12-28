import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Worker, type MessagePort } from "node:worker_threads";
import { releaseLease } from "./database.js";
import type { StorageStatement } from "./driver.js";

/** Requests in flight per storage thread before new ones are refused. */
export const MAX_PENDING_STORAGE_REQUESTS = 1024;

/** A store that fell back to JSON tries its database again, less and less often. */
const REOPEN_FIRST_MS = 1_000;
const REOPEN_MAX_MS = 60_000;

export interface StateStorage {
  /** Falls to "json" when the database fails, and returns to "sqlite" once it opens again. */
  readonly mode: "sqlite" | "json";
  /** A named read on the read thread, in one committed WAL snapshot. Null when
   * SQL is off, or when this call stayed busy after bounded backoff. */
  query<T>(name: string, payload?: unknown): Promise<T | null>;
  /** False means the transaction was not acknowledged. JSON remains authoritative. */
  write(statements: readonly StorageStatement[]): Promise<boolean>;
  /** Null before dispatch if no worker is available. A failed in-flight command
   * rejects, including indeterminate results if the worker died during a mutation. */
  request<T>(command: string, payload?: unknown): Promise<T | null>;
  close(): Promise<void>;
}

const jsonOnly: StateStorage = {
  mode: "json",
  query: async () => null,
  write: async () => false,
  request: async () => null,
  close: async () => {},
};

export async function openStateStorage(
  sessionsRoot: string,
  options: {
    workerUrl?: URL;
    workerConfig?: unknown;
    workerPorts?: readonly MessagePort[];
    /** Module calling `serveStorageReader` with this store's named reads. */
    readerUrl?: URL;
    readerConfig?: unknown;
    /** False for a write-only lane, such as index maintenance. */
    reader?: boolean;
  } = {},
): Promise<StateStorage> {
  if (!sessionsRoot) throw new Error("Storage requires an explicit sessions root");
  const token = randomUUID();
  const ts = import.meta.url.endsWith(".ts");
  const defaultEntry = ts ? "./entry.ts" : "./entry.js";
  const defaultReader = ts ? "./reader-entry.ts" : "./reader-entry.js";
  let worker: Worker;
  try {
    worker = new Worker(options.workerUrl ?? new URL(defaultEntry, import.meta.url), {
      workerData: { sessionsRoot: resolve(sessionsRoot), token, config: options.workerConfig },
      transferList: options.workerPorts && [...options.workerPorts],
    });
  } catch {
    return jsonOnly;
  }

  let reader: Worker | undefined;
  let writerFile = false;
  let lease: string | undefined;
  let stopped = false;
  let closing: Promise<void> | undefined;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let sequence = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

  const readerPending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  let readerGone: Promise<unknown> = Promise.resolve();
  const dropReader = () => {
    const old = reader;
    reader = undefined;
    for (const entry of readerPending.values()) entry.resolve(null);
    readerPending.clear();
    if (old) readerGone = old.terminate().catch(() => {});
  };
  let publishedAt = 0;
  let reopenDelay = REOPEN_FIRST_MS;
  let reopenTimer: ReturnType<typeof setTimeout> | undefined;
  let reopening: Promise<void> = Promise.resolve();
  /** Set by every failure, so a database lost while it reopens is not published. */
  let lost = false;
  /** Reader failures turn the whole store to JSON before more domain work. */
  const disable = () => {
    dropReader();
    if (writerFile && performance.now() - publishedAt > REOPEN_MAX_MS)
      reopenDelay = REOPEN_FIRST_MS;
    writerFile = false;
    void send({ type: "disable" }).catch(() => {});
    scheduleReopen();
  };
  function scheduleReopen() {
    if (stopped || closing || reopenTimer) return;
    reopenTimer = setTimeout(() => {
      reopenTimer = undefined;
      reopening = reopen().catch(scheduleReopen);
    }, reopenDelay);
    reopenTimer.unref();
    reopenDelay = Math.min(reopenDelay * 2, REOPEN_MAX_MS);
  }
  async function reopen() {
    // The writer may only set a damaged file aside after this reader let go of it.
    await readerGone;
    if (stopped || closing) return;
    lost = false;
    await publish(await send<{ file?: string; retry: boolean }>({ type: "reopen" }));
  }
  /** The store answers from SQL only with both threads on the same database. */
  async function publish(opened: { file?: string; retry: boolean }) {
    if (stopped || closing) return;
    if (!opened.file) {
      if (opened.retry) scheduleReopen();
      return;
    }
    const reading = options.reader === false || (await startReader(opened.file));
    if (stopped || closing) return dropReader();
    if (reading && !lost) {
      publishedAt = performance.now();
      writerFile = true;
      return;
    }
    // The worker must be back in JSON mode before the next domain command.
    dropReader();
    await send({ type: "disable" }).catch(() => {});
    scheduleReopen();
  }
  function startReader(file: string): Promise<boolean> {
    return new Promise((settle) => {
      let next: Worker;
      try {
        next = new Worker(options.readerUrl ?? new URL(defaultReader, import.meta.url), {
          workerData: { file, sessionsRoot: resolve(sessionsRoot), config: options.readerConfig },
        });
      } catch {
        settle(false);
        return;
      }
      let started = false;
      const fail = () => {
        if (!started) settle(false);
        else if (reader === next) disable();
      };
      next.once("error", fail);
      next.once("exit", fail);
      next.on("message", (message) => {
        if (message.type === "ready") {
          started = true;
          if (!message.ok) {
            void next.terminate();
            settle(false);
            return;
          }
          reader = next;
          next.unref();
          settle(true);
          return;
        }
        const waiter = readerPending.get(message.id);
        if (!waiter) return;
        readerPending.delete(message.id);
        if (message.unavailable) {
          waiter.resolve(null);
          if (reader === next) disable();
        } else if (message.busy) waiter.resolve(null);
        else if (message.error !== undefined) waiter.reject(new Error(message.error));
        else waiter.resolve(message.value);
        if (!readerPending.size) next.unref();
      });
    });
  }
  const stop = () => {
    stopped = true;
    dropReader();
    for (const entry of pending.values())
      entry.reject(new Error("Storage worker exited before acknowledging a request"));
    pending.clear();
    resolveReady();
  };
  worker.once("error", stop);
  worker.once("exit", () => {
    stop();
    // A worker may exit abruptly; release its handle only after both the
    // writer and this host's reader are gone.
    void readerGone.then(() => releaseLease(lease));
  });
  function send<T>(message: Record<string, unknown>): Promise<T> {
    if (stopped) return Promise.reject(new Error("Storage worker is unavailable"));
    if (pending.size >= MAX_PENDING_STORAGE_REQUESTS)
      return Promise.reject(new Error("Storage queue is full"));
    const id = ++sequence;
    worker.ref();
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        worker.postMessage({ ...message, id });
      } catch (error) {
        pending.delete(id);
        reject(error);
        if (!pending.size) worker.unref();
      }
    });
  }
  worker.on("message", (message) => {
    if (message.type === "lease") {
      lease = message.file;
      return;
    }
    if (message.type === "ready") {
      void publish(message).finally(() => {
        if (!pending.size) worker.unref();
        resolveReady();
      });
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.unavailable) {
      lost = true;
      if (writerFile) disable();
    }
    if (message.error !== undefined)
      waiter.reject(
        Object.assign(new Error(message.error), message.name && { name: message.name }),
      );
    else waiter.resolve(message.value);
    if (!pending.size) worker.unref();
  });
  await ready;
  return {
    get mode() {
      return writerFile && !stopped ? "sqlite" : "json";
    },
    async query<T>(name: string, payload?: unknown): Promise<T | null> {
      const current = reader;
      if (closing || !current || !writerFile) return null;
      if (readerPending.size >= MAX_PENDING_STORAGE_REQUESTS)
        throw new Error("Storage read queue is full");
      const id = ++sequence;
      current.ref();
      return new Promise<T | null>((resolve, reject) => {
        readerPending.set(id, { resolve: (value) => resolve(value as T | null), reject });
        try {
          current.postMessage({ id, name, payload });
        } catch (error) {
          readerPending.delete(id);
          if (!readerPending.size) current.unref();
          reject(error as Error);
        }
      });
    },
    async write(statements) {
      if (closing || !writerFile) return false;
      return send<boolean>({ type: "write", statements }).catch(() => false);
    },
    async request<T>(command: string, payload?: unknown) {
      if (stopped || closing) return null;
      return send<T>({ type: "command", command, payload });
    },
    close() {
      if (!closing) {
        clearTimeout(reopenTimer);
        dropReader();
        writerFile = false;
        closing = (stopped ? Promise.resolve() : send<void>({ type: "close" })).finally(
          async () => {
            await worker.terminate();
            await reopening;
            await readerGone;
            releaseLease(lease);
          },
        );
      }
      return closing;
    },
  };
}
