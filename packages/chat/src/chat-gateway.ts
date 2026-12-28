import type { ChannelAdapter, ChannelMessage, OutgoingMessage } from "./channel.js";
import { GatewayRunners } from "./gateway-runners.js";
import {
  DeliveryQueue,
  UnroutableDeliveryError,
  type DeliveryQueueConfig,
} from "./delivery-queue.js";
import { raceAbort } from "./lifecycle.js";
import type { WebhookIngressConfig } from "./webhook.js";

export interface ChatContext {
  readonly message: ChannelMessage;
  readonly adapter: ChannelAdapter;
  reply(message: OutgoingMessage): Promise<void>;
}

export type ChatMiddleware = ((
  context: ChatContext,
  next: () => Promise<void>,
) => Promise<void>) & {
  /** Side-effect-free ingress check, before attachments are downloaded or persisted. */
  acceptsMessage?: (message: ChannelMessage, adapter: ChannelAdapter) => boolean;
};

/** Serialize routing decisions, releasing the lane before downstream model work. */
export function createOrderedChatRouting(...routing: ChatMiddleware[]): ChatMiddleware {
  const lanes = new WeakMap<ChannelAdapter, Map<string, Promise<void>>>();
  return async (context, next) => {
    let conversations = lanes.get(context.adapter);
    if (!conversations) lanes.set(context.adapter, (conversations = new Map()));
    const key = JSON.stringify([context.message.target, context.message.threadId ?? ""]);
    const previous = conversations.get(key) ?? Promise.resolve();
    let resolve!: () => void;
    const current = new Promise<void>((done) => {
      resolve = done;
    });
    conversations.set(key, current);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      resolve();
      if (conversations.get(key) === current) conversations.delete(key);
    };
    await previous;
    let index = -1;
    const dispatch = async (position: number): Promise<void> => {
      if (position <= index)
        throw new Error("Chat routing middleware called next() more than once");
      index = position;
      const middleware = routing[position];
      if (middleware) await middleware(context, () => dispatch(position + 1));
      else {
        // Mimi must accept same-conversation followers while its turn runs.
        release();
        await next();
      }
    };
    try {
      await dispatch(0);
    } finally {
      release();
    }
  };
}

export interface ChatGatewayOptions {
  adapters: ChannelAdapter[];
  /** Stable inbox identity for an adapter without its own accountId. */
  inboxAccountId?: (adapter: ChannelAdapter) => string;
  webhook?: Partial<WebhookIngressConfig>;
  delivery?: Partial<DeliveryQueueConfig>;
  adapterRestart?: Partial<{ baseMs: number; maxMs: number; healthyResetMs: number }>;
  onError?: (error: unknown, message: ChannelMessage) => void;
  onAdapterState?: (state: AdapterRuntimeState) => void;
}

export interface AdapterRuntimeState {
  id: string;
  channel: string;
  state: "starting" | "running" | "backoff" | "stopped";
  attempts: number;
  error?: string;
}

export interface ChatAllowlistRule {
  targetIds: Iterable<string>;
  userIds?: Iterable<string>;
}

const DEFAULT_WEBHOOK_CONFIG: WebhookIngressConfig = {
  host: "127.0.0.1",
  port: 8787,
  maxBodyBytes: 1_048_576,
  healthPath: "/healthz",
  readyPath: "/readyz",
  requestTimeoutMs: 15_000,
};

const DEFAULT_DELIVERY_CONFIG: DeliveryQueueConfig = {
  maxPending: 1_000,
  maxConcurrent: 4,
  maxPerTarget: 1,
  retryBaseMs: 1_000,
  retryMaxMs: 30_000,
  completedTtlMs: 7 * 24 * 60 * 60 * 1_000,
};

/**
 * Transport-agnostic chat runtime. It owns channel lifecycles and webhook ingress,
 * while application behavior is supplied entirely through middleware.
 */
export class ChatGateway {
  private readonly middleware: ChatMiddleware[] = [];
  private readonly adapters: ChannelAdapter[];
  private readonly inboxAccountId?: ChatGatewayOptions["inboxAccountId"];
  private readonly webhook: WebhookIngressConfig;
  private readonly delivery: DeliveryQueueConfig;
  private readonly adapterRestart: { baseMs: number; maxMs: number; healthyResetMs: number };
  private readonly onError: NonNullable<ChatGatewayOptions["onError"]>;
  private readonly onAdapterState?: ChatGatewayOptions["onAdapterState"];
  private readonly adapterStates = new Map<string, AdapterRuntimeState>();
  private queue?: DeliveryQueue;
  private startedAt?: number;
  private update?: (adapters: ChannelAdapter[]) => Promise<void>;

  /** Retain the durable queue and unaffected connections during account changes. */
  async replaceAdapters(adapters: ChannelAdapter[]): Promise<void> {
    if (!this.update) throw new Error("ChatGateway is not ready");
    await this.update([...adapters]);
  }

  constructor(options: ChatGatewayOptions) {
    this.adapters = [...options.adapters];
    this.inboxAccountId = options.inboxAccountId;
    this.webhook = { ...DEFAULT_WEBHOOK_CONFIG, ...options.webhook };
    this.delivery = { ...DEFAULT_DELIVERY_CONFIG, ...options.delivery };
    this.adapterRestart = {
      baseMs: options.adapterRestart?.baseMs ?? 1_000,
      maxMs: options.adapterRestart?.maxMs ?? 30_000,
      healthyResetMs: options.adapterRestart?.healthyResetMs ?? 30_000,
    };
    this.onAdapterState = options.onAdapterState;
    this.onError =
      options.onError ??
      ((error, message) => {
        console.error(
          `[chat] ${message.channel} message failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  use(middleware: ChatMiddleware): this {
    this.middleware.push(middleware);
    return this;
  }

  async dispatch(adapter: ChannelAdapter, message: ChannelMessage): Promise<void> {
    if (message.channel !== adapter.channel) {
      throw new Error(
        `Adapter ${adapter.channel} emitted a message for channel ${message.channel}`,
      );
    }
    const context: ChatContext = {
      message,
      adapter,
      reply: (outgoing) =>
        message.threadId
          ? adapter.send(message.target, outgoing, { threadId: message.threadId })
          : adapter.send(message.target, outgoing),
    };
    let index = -1;
    const next = async (position: number): Promise<void> => {
      if (position <= index) throw new Error("Chat middleware called next() more than once");
      index = position;
      const current = this.middleware[position];
      if (current) await current(context, () => next(position + 1));
    };
    await next(0);
  }

  async run(signal: AbortSignal): Promise<void> {
    if (this.startedAt !== undefined) throw new Error("ChatGateway is already running");
    const routes = (adapters: ChannelAdapter[]) =>
      routableAdapterIds(adapters, Boolean(this.delivery.path), this.inboxAccountId);
    const adapterById = routes(this.adapters);
    // Resolve old single-account inbox entries once at startup. A retry after
    // a credentials change must never pick whichever account is now alone.
    const legacyRoutes = new Map<string, string>();
    for (const [id, adapter] of adapterById) {
      if (this.adapters.filter((a) => a.channel === adapter.channel).length === 1)
        legacyRoutes.set(`${adapter.channel}:0`, id);
    }
    const queue = new DeliveryQueue(
      this.delivery,
      async (adapterId, message) => {
        const id = legacyRoutes.get(adapterId) ?? adapterId;
        await this.dispatch(resolveDurableAdapter(adapterById, id), message);
      },
      this.onError,
    );
    const runners = new GatewayRunners(
      this.webhook,
      () => this.healthSnapshot(),
      this.superviseAdapter.bind(this),
    );
    const receive = (id: string, adapter: ChannelAdapter) => this.receiver(id, adapter, queue);
    let stopFailure: { error: unknown } | undefined;
    this.startedAt = Date.now();
    this.queue = queue;
    try {
      await queue.start();
      if (!signal.aborted) {
        const initial = new Map(adapterById);
        adapterById.clear();
        await runners.replace(adapterById, initial, receive);
        let tail = Promise.resolve();
        this.update = (adapters) => {
          const updated = tail.then(async () => {
            if (signal.aborted || this.queue !== queue) return;
            const next = routes(adapters);
            await runners.replace(adapterById, next, receive);
            if (this.queue !== queue) return;
            this.adapters.splice(0, this.adapters.length, ...adapters);
            for (const id of this.adapterStates.keys()) {
              if (!next.has(id)) this.adapterStates.delete(id);
            }
          });
          tail = updated.catch(() => undefined);
          return updated;
        };
        await runners.wait(signal);
      }
    } finally {
      this.update = undefined;
      const settled = runners.close();
      try {
        // Settle inbox writes before the caller releases the single-instance lease.
        await queue.stop();
      } catch (error) {
        stopFailure = { error };
      }
      await settled;
      this.queue = undefined;
      this.startedAt = undefined;
    }
    // Propagate a shutdown error only if startup and all runners succeeded.
    if (stopFailure) throw stopFailure.error;
  }

  private receiver(adapterId: string, adapter: ChannelAdapter, queue: DeliveryQueue) {
    return async (message: ChannelMessage) => {
      if (message.channel !== adapter.channel) throw new Error("Adapter message channel mismatch");
      if (this.middleware.some((m) => m.acceptsMessage?.(message, adapter) === false)) return;
      // Completed and pending records predate stable account identities.
      const legacyAdapterId =
        adapterId.startsWith(`${adapter.channel}@`) &&
        this.adapters.filter((candidate) => candidate.channel === adapter.channel).length === 1
          ? `${adapter.channel}:0`
          : undefined;
      await queue.enqueue(adapterId, message, legacyAdapterId);
    };
  }

  healthSnapshot(): Record<string, unknown> {
    const adapters = [...this.adapterStates.values()];
    return {
      status:
        this.startedAt !== undefined &&
        adapters.length === this.adapters.length &&
        adapters.every(({ state }) => state === "running")
          ? "ready"
          : "degraded",
      startedAt: this.startedAt,
      // Host-supplied inbox identities may be derived from credentials. Never
      // publish them from the webhook server's public health endpoint.
      adapters: this.inboxAccountId ? adapters.map(({ id: _id, ...state }) => state) : adapters,
      inbox: this.queue?.status() ?? { pending: 0, inFlight: 0, delayed: 0, deadLetters: 0 },
    };
  }

  private async superviseAdapter(
    id: string,
    adapter: ChannelAdapter,
    handler: (message: ChannelMessage) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    let attempts = 0;
    while (!signal.aborted) {
      this.setAdapterState({ id, channel: adapter.channel, state: "starting", attempts });
      let active = true;
      let readyAt: number | undefined;
      const resetAfterHealthyRun = () => {
        if (readyAt !== undefined && Date.now() - readyAt >= this.adapterRestart.healthyResetMs)
          attempts = 0;
      };
      const ready = () => {
        if (!active || signal.aborted) return;
        readyAt ??= Date.now();
        resetAfterHealthyRun();
        if (
          this.adapterStates.get(id)?.state !== "running" ||
          this.adapterStates.get(id)?.attempts !== attempts
        ) {
          this.setAdapterState({ id, channel: adapter.channel, state: "running", attempts });
        }
      };
      try {
        await adapter.run(
          async (message) => {
            ready();
            await handler(message);
          },
          signal,
          {
            ready,
            unavailable: (error) => {
              if (!active || signal.aborted) return;
              resetAfterHealthyRun();
              readyAt = undefined;
              this.setAdapterState({
                id,
                channel: adapter.channel,
                state: "starting",
                attempts,
                ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}),
              });
            },
          },
        );
        if (signal.aborted) break;
        throw new Error("adapter exited unexpectedly");
      } catch (error) {
        active = false;
        if (signal.aborted) break;
        resetAfterHealthyRun();
        attempts += 1;
        const delay = Math.min(
          this.adapterRestart.maxMs,
          this.adapterRestart.baseMs * 2 ** Math.min(attempts - 1, 10),
        );
        this.setAdapterState({
          id,
          channel: adapter.channel,
          state: "backoff",
          attempts,
          error: error instanceof Error ? error.message : String(error),
        });
        await abortableDelay(delay, signal);
      } finally {
        active = false;
      }
    }
    this.setAdapterState({ id, channel: adapter.channel, state: "stopped", attempts });
  }

  private setAdapterState(state: AdapterRuntimeState): void {
    this.adapterStates.set(state.id, state);
    this.onAdapterState?.({ ...state });
  }
}

const MAX_ACCOUNT_ID_LENGTH = 128;

/**
 * Delivery-queue records persist the adapter id and are replayed on the next
 * run, so the id must keep naming the same account across config edits.
 * Adapter or host account IDs use `channel@account`. Others keep the historic
 * per-channel ordinal (`channel:0`), which is stable only while the channel has
 * one adapter — a durable gateway therefore requires account identities for a
 * multi-account channel instead of letting a reorder swap accounts.
 */
function routableAdapterIds(
  adapters: readonly ChannelAdapter[],
  durable: boolean,
  fallback?: ChatGatewayOptions["inboxAccountId"],
): Map<string, ChannelAdapter> {
  const perChannel = new Map<string, Array<{ adapter: ChannelAdapter; accountId?: string }>>();
  for (const adapter of adapters) {
    const accountId = adapter.accountId ?? fallback?.(adapter);
    if (
      accountId !== undefined &&
      (typeof accountId !== "string" ||
        !accountId ||
        accountId.length > MAX_ACCOUNT_ID_LENGTH ||
        /[\u0000-\u001f\u007f]/u.test(accountId))
    ) {
      throw new Error(`Chat adapter ${adapter.channel} has an invalid accountId`);
    }
    perChannel.set(adapter.channel, [
      ...(perChannel.get(adapter.channel) ?? []),
      { adapter, accountId },
    ]);
  }
  const byId = new Map<string, ChannelAdapter>();
  for (const [channel, members] of perChannel) {
    if (durable && members.length > 1 && members.some(({ accountId }) => !accountId)) {
      throw new Error(
        `Durable chat delivery needs a unique accountId for every ${channel} adapter`,
      );
    }
    for (const [ordinal, { adapter, accountId }] of members.entries()) {
      const id = accountId ? `${channel}@${accountId}` : `${channel}:${ordinal}`;
      if (byId.has(id)) {
        throw new Error(`Duplicate ${channel} adapter accountId: ${accountId}`);
      }
      byId.set(id, adapter);
    }
  }
  return byId;
}

/** Resolve a persisted adapter id without ever falling back to another account. */
function resolveDurableAdapter(
  adapterById: ReadonlyMap<string, ChannelAdapter>,
  adapterId: string,
): ChannelAdapter {
  const exact = adapterById.get(adapterId);
  if (exact) return exact;
  const legacy = /^(.+):(\d+)$/u.exec(adapterId);
  const channel = legacy?.[1] ?? adapterId.slice(0, Math.max(0, adapterId.indexOf("@")));
  const members = [...adapterById.values()].filter((adapter) => adapter.channel === channel);
  if (legacy && members.length > 0) {
    // The ordinal no longer identifies an account. Keep the durable record for
    // the operator rather than dropping it or delivering through a guess.
    throw new Error(`Chat adapter ${adapterId} is ambiguous; configure account identities`);
  }
  // A durable record survived a config change that removed its adapter.
  // Signal unroutable so the queue drops it instead of retrying forever.
  throw new UnroutableDeliveryError("Chat adapter no longer exists for this channel");
}

/** Deny-by-default allowlist middleware for multi-channel gateways. */
export function createAllowlistMiddleware(
  rules: Readonly<Record<string, ChatAllowlistRule>>,
): ChatMiddleware {
  const normalized = new Map(
    Object.entries(rules).map(([channel, rule]) => [
      channel,
      {
        targets: new Set(rule.targetIds),
        users: rule.userIds ? new Set(rule.userIds) : undefined,
      },
    ]),
  );
  const acceptsMessage = (message: ChannelMessage): boolean => {
    const rule = normalized.get(message.channel);
    return Boolean(
      rule?.targets.has(message.target) && (!rule.users?.size || rule.users.has(message.senderId)),
    );
  };
  const middleware: ChatMiddleware = async ({ message }, next) => {
    if (acceptsMessage(message)) await next();
  };
  middleware.acceptsMessage = acceptsMessage;
  return middleware;
}

/** Fixed-window per-sender limiter; rejected messages never reach expensive middleware. */
export function createRateLimitMiddleware(
  maxMessages: number,
  windowMs = 60_000,
  onLimited?: (message: ChannelMessage) => void,
): ChatMiddleware {
  if (!Number.isSafeInteger(maxMessages) || maxMessages <= 0 || windowMs <= 0) {
    throw new Error("invalid chat rate limit");
  }
  const buckets = new Map<string, { startedAt: number; count: number }>();
  return async ({ message }, next) => {
    const now = Date.now();
    const key = `${message.channel}\0${message.senderId}`;
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) {
      bucket = { startedAt: now, count: 0 };
      buckets.set(key, bucket);
    }
    if (bucket.count >= maxMessages) {
      onLimited?.(message);
      return;
    }
    bucket.count += 1;
    if (buckets.size > 10_000) {
      for (const [candidate, value] of buckets) {
        if (now - value.startedAt >= windowMs) buckets.delete(candidate);
      }
    }
    await next();
  };
}

async function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await raceAbort(
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
    signal,
  );
  clearTimeout(timer);
}
