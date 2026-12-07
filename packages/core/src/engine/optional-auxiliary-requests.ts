import { AsyncLocalStorage } from "node:async_hooks";
import { currentUsageOwner } from "../cost-ledger/context.js";
import { LLMError, LLMQuotaError } from "../exceptions.js";
import type { LLMClientBase } from "../llm/client-base.js";
import { logger } from "../logging/logger.js";

type Purpose = "title" | "tool_summary";
type Skip = "cancelled" | "deadline" | "superseded" | "capacity" | "circuit_open";
type Refusal = "authentication" | "quota";

interface PendingRequest {
  key?: string;
  dispatch(): void;
  discard(reason: Skip): void;
}

interface Connection {
  queue: PendingRequest[];
  running: boolean;
  failures: number;
  cooldownUntil: number;
}

const MAX_CONNECTIONS = 128;
const MAX_PER_CONNECTION = 8;
/** Optional work that cannot start soon is stale; skipping it costs nothing. */
const QUEUE_DEADLINE_MS = 6_000;
/** Once sent, the provider bills the request: give a slow model time to answer. */
const RUN_DEADLINE_MS = 90_000;
const COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 300_000;

function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof LLMQuotaError) return "quota";
  if (!error || typeof error !== "object") return;
  const direct = "status" in error ? error.status : undefined;
  const status =
    typeof direct === "number"
      ? direct
      : error instanceof LLMError
        ? error.details?.status
        : undefined;
  if (status === 401 || status === 403) return "authentication";
}

type AuxiliaryRoute = Partial<Pick<LLMClientBase, "getAuxiliaryConnectionKey">>;

// Clients outside LLMClientBase (custom hosts, fixtures) may not expose a
// connection key; each such client object then gets its own queue.
const unkeyedRoutes = new WeakMap<object, string>();
let unkeyedSequence = 0;

function connectionKeyOf(client: AuxiliaryRoute): string {
  const key = client.getAuxiliaryConnectionKey?.();
  if (typeof key === "string") return key;
  let fallback = unkeyedRoutes.get(client);
  if (!fallback) {
    fallback = `unkeyed:${++unkeyedSequence}`;
    unkeyedRoutes.set(client, fallback);
  }
  return fallback;
}

export class OptionalAuxiliaryRequests {
  private readonly connections = new Map<string, Connection>();

  constructor(
    private readonly deadlines = { queueMs: QUEUE_DEADLINE_MS, runMs: RUN_DEADLINE_MS },
  ) {}

  submit<T>(
    client: AuxiliaryRoute,
    purpose: Purpose,
    callerSignal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    if (callerSignal?.aborted) {
      logger.debug("llm.optional_auxiliary_skipped", { purpose, reason: "cancelled" });
      return Promise.resolve(undefined);
    }
    const owner = currentUsageOwner();
    let route: string;
    try {
      route = connectionKeyOf(client);
    } catch (error) {
      logger.debug("llm.optional_auxiliary_skipped", {
        purpose,
        reason: "unroutable",
        error: error instanceof Error ? error.message : String(error),
      });
      return Promise.resolve(undefined);
    }
    const id = JSON.stringify([owner?.ledger.namespace ?? "default", route]);
    const connection = this.connection(id);
    if (!connection) {
      logger.debug("llm.optional_auxiliary_skipped", { purpose, reason: "capacity" });
      return Promise.resolve(undefined);
    }
    if (connection.cooldownUntil > Date.now()) {
      logger.debug("llm.optional_auxiliary_skipped", { purpose, reason: "circuit_open" });
      return Promise.resolve(undefined);
    }

    const key = owner?.runId
      ? JSON.stringify([owner.ledger.namespace, owner.accountingSessionId, owner.runId, purpose])
      : undefined;
    if (key) connection.queue.find((request) => request.key === key)?.discard("superseded");
    if (connection.queue.length >= MAX_PER_CONNECTION) {
      logger.debug("llm.optional_auxiliary_skipped", { purpose, reason: "capacity" });
      return Promise.resolve(undefined);
    }

    // Restore the originating run's usage owner and request context even when
    // a different Session frees this connection and dispatches the queued job.
    const resumeContext = AsyncLocalStorage.snapshot();
    const controller = new AbortController();
    return new Promise<T | undefined>((resolve) => {
      let settled = false;
      let dispatched = false;
      const finish = (result?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onAbort);
        resolve(result);
      };
      const request: PendingRequest = {
        key,
        discard(reason) {
          if (settled) return;
          const queued = connection.queue.indexOf(request);
          if (queued >= 0) connection.queue.splice(queued, 1);
          controller.abort(new DOMException("Optional model work ended", "AbortError"));
          finish();
          logger.debug(
            dispatched ? "llm.optional_auxiliary_cancelled" : "llm.optional_auxiliary_skipped",
            { purpose, reason },
          );
        },
        dispatch: () => {
          dispatched = true;
          clearTimeout(timer);
          timer = setTimeout(() => request.discard("deadline"), this.deadlines.runMs);
          timer.unref?.();
          void resumeContext(async () => {
            try {
              const result = await operation(controller.signal);
              if (!controller.signal.aborted) {
                if (connection.failures)
                  logger.info("llm.optional_auxiliary_recovered", { purpose });
                connection.failures = 0;
                connection.cooldownUntil = 0;
              }
              finish(result);
            } catch (error) {
              const refusal = !controller.signal.aborted && refusalOf(error);
              if (refusal) this.openCircuit(connection, purpose, refusal);
              finish();
            } finally {
              connection.running = false;
              this.pump(id, connection);
            }
          });
        },
      };
      const onAbort = () => request.discard("cancelled");
      let timer = setTimeout(() => request.discard("deadline"), this.deadlines.queueMs);
      timer.unref?.();
      connection.queue.push(request);
      callerSignal?.addEventListener("abort", onAbort, { once: true });
      if (callerSignal?.aborted) request.discard("cancelled");
      this.pump(id, connection);
    });
  }

  private connection(id: string): Connection | undefined {
    let connection = this.connections.get(id);
    if (connection) return connection;
    if (this.connections.size >= MAX_CONNECTIONS) {
      const now = Date.now();
      const expired = [...this.connections].find(
        ([, entry]) => !entry.running && !entry.queue.length && entry.cooldownUntil <= now,
      );
      if (!expired) return;
      this.connections.delete(expired[0]);
    }
    connection = { queue: [], running: false, failures: 0, cooldownUntil: 0 };
    this.connections.set(id, connection);
    return connection;
  }

  private openCircuit(connection: Connection, purpose: Purpose, reason: Refusal): void {
    const delay = Math.min(COOLDOWN_MS * 2 ** Math.min(connection.failures, 3), MAX_COOLDOWN_MS);
    connection.failures += 1;
    connection.cooldownUntil = Date.now() + delay;
    logger.warn("llm.optional_auxiliary_unavailable", { purpose, reason, cooldownMs: delay });
  }

  private pump(id: string, connection: Connection): void {
    if (connection.running) return;
    if (connection.cooldownUntil > Date.now()) {
      for (const request of connection.queue.slice()) request.discard("circuit_open");
      return;
    }
    const request = connection.queue.shift();
    if (request) {
      connection.running = true;
      request.dispatch();
    } else if (!connection.failures) {
      this.connections.delete(id);
    }
  }
}

export const optionalAuxiliaryRequests = new OptionalAuxiliaryRequests();
