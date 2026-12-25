import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Worker, type MessagePort } from "node:worker_threads";
import { releaseLease } from "./database.js";
import type { StorageStatement } from "./driver.js";

/** Requests in flight per storage thread before new ones are refused. */
export const MAX_PENDING_STORAGE_REQUESTS = 1024;

export interface StateStorage {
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
  /** Reader failures turn the whole store to JSON before more domain work. */
  const disable = () => {
    dropReader();
    writerFile = false;
    void send({ type: "disable" }).catch(() => {});
  };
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
      const file = message.file as string | undefined;
      if (!file) {
        worker.unref();
        resolveReady();
        return;
      }
      if (options.reader === false) {
        writerFile = true;
        worker.unref();
        resolveReady();
        return;
      }
      void startReader(file).then((ok) => {
        if (ok) {
          writerFile = true;
          worker.unref();
          resolveReady();
        } else {
          // The worker must enter JSON mode before the first domain command.
          void send({ type: "disable" }).then(resolveReady, resolveReady);
        }
      });
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.unavailable && writerFile) disable();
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
      if (closing || !current) return null;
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
        dropReader();
        writerFile = false;
        closing = (stopped ? Promise.resolve() : send<void>({ type: "close" })).finally(
          async () => {
            await worker.terminate();
            await readerGone;
            releaseLease(lease);
          },
        );
      }
      return closing;
    },
  };
}
