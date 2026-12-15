import {
  createTaskInboxActions,
  type TaskInboxActionAdapter,
  type TaskExecutorContext,
} from "./task-inbox-actions.js";
import type { DiskTaskSession } from "./task-session-observations.js";
import type { TaskInboxSourceReader } from "./task-inbox-projector.js";
import { listTaskInboxSnapshot } from "./task-inbox-store.js";
import type { TaskRefreshClaim } from "./task-refresh-schedule.js";
import type { ProjectionBatch, TaskChangeIntent } from "./task-projection.js";
import {
  parseTaskInboxIntent,
  type TaskInboxActionRequest,
  type TaskInboxIntent,
  type TaskInboxIntentResult,
  type TaskInboxListQuery,
  type TaskInboxRecordV1,
  type TaskInboxSnapshot,
  type TaskInboxVisibility,
  type TaskSource,
} from "./task-inbox-types.js";

export type TaskInboxStorageCommand = <T>(command: string, payload?: unknown) => Promise<T | null>;
export interface HostedTaskInboxOptions {
  command: TaskInboxStorageCommand;
  onRefreshDue?: (listener: () => void) => () => void;
  readers: TaskInboxSourceReader[];
  adapters: TaskInboxActionAdapter[];
  enabled?: () => boolean;
  onError?: (error: unknown) => void;
}
interface Change {
  version: number;
  changed: boolean;
  count?: number;
}

/** Main supplies live executor observations. The writer owns records, intents,
 * versioning and mirrors; this cache serves the existing synchronous listeners. */
export function createHostedTaskInboxService(options: HostedTaskInboxOptions) {
  let current: TaskInboxSnapshot = { version: 0, errors: [], records: [] };
  const readers = new Map(options.readers.map((r) => [r.source, r]));
  const listeners = new Set<(snapshot: TaskInboxSnapshot) => void>();
  const sources = [...readers.keys()];
  let ready = false,
    closed = false;
  let tail: Promise<unknown> = Promise.resolve();
  let started = false;
  let scheduleRequested = false;
  let stopping: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    return work.finally(() => pending.delete(work));
  }
  const enabled = () => !closed && (options.enabled?.() ?? true);
  function snapshot(visibility: TaskInboxVisibility = "visible") {
    const records = current.records.filter(
      (r) => visibility === "all" || Boolean(r.hidden) === (visibility === "hidden"),
    );
    return structuredClone({ ...current, records });
  }
  function queue<T>(fn: () => Promise<T>): Promise<T> {
    const work = tail.then(fn);
    tail = work.catch(() => {});
    return work;
  }
  async function issue<T>(name: string, payload?: unknown): Promise<T> {
    const reply = await options.command<T>(name, payload);
    if (reply === null) {
      ready = false;
      throw new Error("Task Host is reconnecting");
    }
    return reply;
  }
  async function publish(version?: number) {
    if (closed || (ready && current.version === version)) return;
    current = await issue<TaskInboxSnapshot>("tasks/snapshot", { visibility: "all" });
    ready = true;
    for (const listener of listeners) {
      try {
        listener(snapshot());
      } catch {
        /* A closed window cannot block another subscriber. */
      }
    }
  }
  async function ingest(batches: ProjectionBatch[]) {
    if (closed) return;
    const change = await issue<Change>("tasks/reconcile", { sources: batches });
    await publish(change.version);
  }
  async function refresh() {
    if (!enabled()) return;
    scheduleRequested = true;
    const claim = await issue<TaskRefreshClaim | false>("tasks/refresh", {
      type: "claim",
      sources,
    });
    if (closed) return;
    if (!claim) {
      if (!ready) await publish();
      return;
    }
    try {
      let diskSessions: DiskTaskSession[] | undefined;
      const readErrors: unknown[] = [];
      const perSource = await Promise.all(
        claim.sources.map(async ({ source, keys }) => {
          const reader = readers.get(source);
          if (!reader) return [];
          if (!keys || !reader.readOne) {
            try {
              // Neither read can outlive the queue tail, even if its sibling fails first.
              const [records, observed] = await Promise.allSettled([
                Promise.resolve().then(() => reader.read()),
                Promise.resolve().then(() => reader.observeDiskSessions?.()),
              ]);
              if (records.status === "rejected") {
                if (observed.status === "rejected") readErrors.push(observed.reason);
                throw records.reason;
              }
              if (observed.status === "rejected") throw observed.reason;
              if (observed.value) diskSessions = observed.value;
              return [{ source, records: records.value, complete: true }];
            } catch (error) {
              readErrors.push(error);
              return [{ source, error: sourceError(error), complete: true }];
            }
          }
          const changes: ProjectionBatch[] = [];
          for (let from = 0; !closed && from < keys.length; from += 32) {
            const chunk = await Promise.all(
              keys.slice(from, from + 32).map(async ([id, old]) => {
                try {
                  const records = await reader.readOne!(id);
                  if (records.some((r) => r.source !== source || r.sourceId !== id))
                    throw new Error("Unexpected task key");
                  return { source, records, removedKeys: old };
                } catch (error) {
                  readErrors.push(error);
                  return { source, error: sourceError(error), removedKeys: old };
                }
              }),
            );
            changes.push(...chunk);
          }
          return changes;
        }),
      );
      // Stop releases the active claim. Never commit observations after withdrawal.
      if (closed) {
        // The withdrawn batch cannot carry read failures to the usual snapshot.
        if (readErrors.length === 1) options.onError?.(readErrors[0]);
        if (readErrors.length > 1)
          options.onError?.(
            new AggregateError(readErrors, `${readErrors.length} inbox reads failed`),
          );
        return;
      }
      const change = await issue<Change>("tasks/refresh", {
        type: "commit",
        token: claim.token,
        sources: perSource.flat(),
        sessions: diskSessions,
      });
      await publish(change.version);
    } catch (error) {
      ready = false;
      if (!closed)
        await issue("tasks/refresh", { type: "retry", token: claim.token }).catch((retryError) =>
          options.onError?.(retryError),
        );
      throw error;
    }
  }
  const quiet = (work: Promise<unknown>) => {
    void track(work).catch((error) => options.onError?.(error));
  };
  function markDirty(source: TaskSource, id: string) {
    if (enabled() && readers.has(source))
      quiet(issue("tasks/refresh", { type: "dirty", source, id }));
  }
  const releaseRefresh = options.onRefreshDue?.(() => {
    if (enabled()) quiet(queue(refresh));
  });
  const actions = createTaskInboxActions({
    adapters: options.adapters,
    onProjectionError: options.onError,
    projector: {
      get: async (key) =>
        (await options.command<TaskInboxRecordV1>("tasks/get", { taskKey: key })) ?? undefined,
      ingest: (r) => queue(() => ingest([{ source: r.source, records: [r] }])),
    },
  });
  async function updateIntent(intent: TaskChangeIntent, assertCurrent?: () => void) {
    if (!enabled()) throw new Error("Task inbox is unavailable");
    assertCurrent?.();
    const result = await issue<Change>("tasks/intent", intent);
    await publish(result.version);
    return result;
  }
  return {
    list: (query: TaskInboxListQuery = {}) => listTaskInboxSnapshot(current, query),
    get: (key: string) => {
      const r = current.records.find((r) => r.taskKey === key);
      return r && structuredClone(r);
    },
    snapshot,
    subscribe(listener: (snapshot: TaskInboxSnapshot) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reconcile: (visibility: TaskInboxVisibility = "visible") =>
      queue(async () => {
        await refresh();
        return snapshot(visibility);
      }),
    markDirty,
    hostRestarted() {
      ready = false;
      if (enabled()) quiet(queue(refresh));
    },
    scheduleRefresh(source?: TaskSource) {
      if (!enabled()) return;
      quiet(issue("tasks/refresh", source ? { type: "dirty", source } : { type: "hot" }));
    },
    applyIntent: (
      input: TaskInboxIntent,
      assertCurrent?: () => void,
    ): Promise<TaskInboxIntentResult> =>
      queue(async () => {
        if (!enabled()) return { status: "unavailable" };
        try {
          const result = await updateIntent(parseTaskInboxIntent(input), assertCurrent);
          return { status: "ok", count: result.count };
        } catch (error) {
          if (error instanceof Error && error.message === "Task changed; refresh before acting")
            return { status: "stale", message: error.message };
          if (
            error instanceof Error &&
            error.message === "Task must be ended or interrupted before deletion"
          )
            return { status: "rejected", message: error.message };
          throw error;
        }
      }),
    sessionIntent: (intent: Extract<TaskChangeIntent, { sessionId: string }>) =>
      queue(async () => {
        if (closed) return;
        try {
          const result = await issue<Change>("tasks/intent", intent);
          if (enabled()) await publish(result.version);
          else ready = false;
        } catch (error) {
          // The source's archive/delete has already committed. Its durable
          // state is re-observed on reconnect, independently of this UI.
          ready = false;
          options.onError?.(error);
        }
      }),
    act: (request: TaskInboxActionRequest, ctx: TaskExecutorContext) =>
      enabled()
        ? track(actions.act(request, ctx))
        : Promise.resolve({ status: "unavailable" as const }),
    start() {
      if (started || closed) return;
      started = true;
      scheduleRequested = true;
      quiet(issue("tasks/refresh", { type: "activate", sources }).then(() => queue(refresh)));
    },
    dispose(): Promise<void> {
      if (stopping) return stopping;
      if (!closed) {
        closed = true;
        releaseRefresh?.();
        listeners.clear();
      }
      // Background calls report via quiet; actions report to their callers.
      // Drain them before observing the final queue tail they may have extended.
      stopping = Promise.allSettled([...pending])
        .then(async () => {
          await tail;
          if (scheduleRequested) await issue("tasks/refresh", { type: "stop" });
        })
        .catch((error) => {
          stopping = undefined;
          throw error;
        });
      return stopping;
    },
  };
}
function sourceError(error: unknown): string {
  return error instanceof Error
    ? error.message.slice(0, 2048) || "Source unavailable"
    : "Source unavailable";
}
