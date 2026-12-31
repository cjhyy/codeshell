/**
 * Composition root for entering a Work Session from a chat.
 *
 * Everything in this feature is deliberately a small testable piece; this file
 * is the one place that knows how they fit together, so index.ts gains a few
 * lines rather than another inline branch it would have to grow for every
 * future change.
 *
 * It owns three concerns: constructing the store and bridge, exposing the
 * sessionBind executor for the host-action table, and turning a Session's
 * final answer into a durable outbound event. Which conversations that answer
 * goes to is the delivery plan's call (pet-delivery-plan.ts): there, this
 * reply is the delivery of the turn's outcome to a bound conversation.
 */

import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { parseBoundSessionCommand, type ConversationSessionRoute } from "../index.js";
import type {
  InjectMobileRun,
  MobileRunBridge,
  OwnerRunFields,
  SessionRouteControlRequest,
} from "./host-contracts.js";
import type { MimiConversationRoutes } from "./mimi-conversation-routes-contract.js";
import { createConversationSessionBindValidator } from "./conversation-session-bind-validator.js";
import {
  SessionConversationBridge,
  type BoundSessionDisposition,
  type BoundSessionHealth,
  type BoundSessionInbound,
  type BoundSessionInput,
  type BoundSessionRunner,
} from "./session-conversation-bridge.js";
import { createSessionBindHostAction, type BindActionContext } from "./session-bind-host-action.js";
import { submitSessionTurn } from "./session-turn.js";
import { imConversationRouteKey } from "./session-turn-scheduler.js";
import type { PetReusableSessionCandidate } from "./pet-dispatch-service.js";
import {
  closingOutcome,
  sessionOutcomeStreamOf,
  type SessionOutcomeStream,
} from "./session-outcome.js";

export interface SessionBridgeWiringDeps {
  routes: MimiConversationRoutes;
  /** The strict selector gate DelegateWork's reuse path already applies. */
  resolveSelector(selector: string): Promise<PetReusableSessionCandidate | null>;
  /**
   * Workspace existence. Defaults to a real stat; injectable so tests can
   * exercise the wiring without creating a worktree on disk.
   */
  directoryExists?(path: string): Promise<boolean>;
  /**
   * Build the runner, receiving the callback that routes a finished turn back
   * to the conversation. Taking a factory rather than a runner keeps the
   * reply loop closed here instead of in the composition root, which cannot
   * reference the wiring it is still constructing.
   */
  createRunner(onTurn: (result: BoundSessionTurnResult) => Promise<void>): BoundSessionRunner;
  health: BoundSessionHealth;
  /** Human-readable status for /session, without waking a model. */
  describeStatus(route: ConversationSessionRoute): Promise<string>;
  /** Whether a private chat is one of the owner's (`BoundSessionInput.fromOwner`). */
  isOwnerConversation?(channel: string, target: string): boolean | Promise<boolean>;
  /** Durable outbound publish, already deduplicated by deliveryKey. */
  publish(event: {
    deliveryKey: string;
    type: "session.reply";
    text: string;
    target: { channel: string; target: string };
  }): Promise<void>;
  /**
   * The conversations a Session's turn reply is forwarded to, from the
   * delivery plan (`PetDeliveryResolver.replyRoutes`): the same plan keeps a
   * done / failed notice off a conversation this reply already reaches.
   * Defaults to every route this wiring's store holds for the Session.
   */
  replyRoutes?(sessionId: string): Promise<readonly ConversationSessionRoute[]>;
  /** Initial retry delay for a reply not yet persisted to the outbox. */
  deliveryRetryMs?: number;
  onDeliveryError?(error: unknown, turn: BoundSessionTurnResult): void;
  now?: () => number;
}

export interface SessionBridgeWiring {
  routes: MimiConversationRoutes;
  bridge: SessionConversationBridge;
  /** Register under the `sessionBind` key of the Mimi host-action table. */
  sessionBindExecutor(
    payload: Record<string, unknown>,
    context?: {
      completionTarget?: { channel: string; target: string };
      senderId?: string;
      isDirectMessage?: boolean;
    },
  ): Promise<Record<string, unknown>>;
  /** Called by the gateway middleware for one inbound message. */
  routeInbound(inbound: BoundSessionInbound): Promise<BoundSessionDisposition>;
  /** The conversation is bound to a Session now (its messages go there, not to Mimi). */
  isBound(inbound: Pick<BoundSessionInbound, "channel" | "target" | "senderId">): Promise<boolean>;
  /** Deliver one Session turn's final answer back to every bound conversation. */
  deliverSessionReply(input: BoundSessionTurnResult): Promise<void>;
  /** Downgrade routes that aged out while the app was closed. */
  recoverOnStartup(): Promise<void>;
}

export function createSessionBridgeWiring(deps: SessionBridgeWiringDeps): SessionBridgeWiring {
  const now = deps.now ?? Date.now;
  const routes = deps.routes;
  const validate = createConversationSessionBindValidator({
    resolveSelector: deps.resolveSelector,
    ...(deps.directoryExists ? { directoryExists: deps.directoryExists } : {}),
  });
  async function deliverSessionReply(
    { sessionId, turnId, text, clientMessageId }: BoundSessionTurnResult,
    publishedRoutes?: Set<string>,
  ): Promise<void> {
    if (!text.trim()) return;
    const targets = deps.replyRoutes
      ? await deps.replyRoutes(sessionId)
      : await routes.notifyRoutesForSession(sessionId);
    for (const route of targets) {
      if (clientMessageId && !clientMessageId.startsWith(`im-session:${route.id}:`)) continue;
      if (publishedRoutes?.has(route.id)) continue;
      await deps.publish({
        // Stable across retries and restarts so one turn is delivered once.
        deliveryKey: createHash("sha256")
          .update("session-reply\u0000")
          .update(sessionId)
          .update("\u0000")
          .update(turnId)
          .update("\u0000")
          .update(route.id)
          .digest("hex"),
        type: "session.reply",
        text,
        target: { channel: route.channel, target: route.target },
      });
      publishedRoutes?.add(route.id);
    }
  }

  // A terminal event arrives after the inbound request has returned. Keep its
  // publication pending until the durable outbox owns every targeted reply.
  const pendingReplies = new Map<string, Promise<void>>();
  const retryDelayMs = Math.max(1, deps.deliveryRetryMs ?? 1_000);
  const publishTurn = (turn: BoundSessionTurnResult) => {
    const key = `${turn.sessionId}\u0000${turn.turnId}`;
    const existing = pendingReplies.get(key);
    if (existing) return existing;
    let resolve!: () => void;
    const pending = new Promise<void>((done) => {
      resolve = done;
    });
    pendingReplies.set(key, pending);
    const publishedRoutes = new Set<string>();
    let failures = 0;
    const attempt = async (): Promise<void> => {
      try {
        await deliverSessionReply(turn, publishedRoutes);
        pendingReplies.delete(key);
        resolve();
      } catch (error) {
        try {
          deps.onDeliveryError?.(error, turn);
        } catch {
          // Logging must not discard the reply that still needs publication.
        }
        const delay = Math.min(30_000, retryDelayMs * 2 ** Math.min(failures++, 10));
        const timer = setTimeout(() => {
          void attempt();
        }, delay);
        timer.unref?.();
      }
    };
    void attempt();
    return pending;
  };
  const runner = deps.createRunner(publishTurn);
  const bridge = new SessionConversationBridge({
    routes,
    runner,
    health: deps.health,
    describeStatus: deps.describeStatus,
    isOwnerConversation: deps.isOwnerConversation,
  });
  const bindAction = createSessionBindHostAction({
    routes,
    validate,
    newVisitId: () => `visit-${randomUUID()}`,
    now,
  });

  return {
    routes,
    bridge,
    sessionBindExecutor: async (payload, context) => {
      // The conversation identity comes from the host's authenticated route,
      // never from the model's tool arguments.
      const target = context?.completionTarget;
      const bindContext: BindActionContext | undefined =
        target && context?.senderId
          ? {
              channel: target.channel,
              target: target.target,
              senderId: context.senderId,
              // Conversation ids and user ids are different namespaces on
              // several platforms. Only the adapter can confirm a private chat.
              isDirectMessage: context.isDirectMessage === true,
            }
          : undefined;
      const result = await bindAction(payload, bindContext);
      return { ...result };
    },
    routeInbound: (inbound) => bridge.accept(inbound),
    isBound: async (inbound) => {
      const key = imConversationRouteKey(inbound);
      if (!key) return false;
      await routes.expireStaleBoundRoutes();
      return (await routes.boundRoute(key)) !== undefined;
    },
    deliverSessionReply: publishTurn,
    recoverOnStartup: async () => {
      await routes.expireStaleBoundRoutes();
    },
  };
}

/**
 * The gateway's bound-Session probe: only a conversation that is bound to a
 * Session reads answers to waiting approvals and questions here (no handoff to Mimi from there).
 * Any other conversation goes on to the pet chat, where its reply is read
 * once, with a handoff allowed.
 */
export function sessionRouteHandler(deps: {
  bridge: () => Pick<SessionBridgeWiring, "isBound" | "routeInbound"> | undefined;
  replyToSession: (
    inbound: SessionRouteControlRequest,
  ) => Promise<{ kind: "status"; text: string } | undefined>;
}): (inbound: SessionRouteControlRequest) => Promise<BoundSessionDisposition> {
  return async (inbound) => {
    const bridge = deps.bridge();
    if (!bridge) return { kind: "not-bound" };
    // /mimi and /session belong to the bridge and never reach a model.
    if (!parseBoundSessionCommand(inbound.text) && (await bridge.isBound(inbound))) {
      const answered = await deps.replyToSession(inbound);
      if (answered) return answered;
    }
    return bridge.routeInbound(inbound);
  };
}

/** Minimal worker seam: the same request shape PetDispatchService uses. */
export interface BridgeWorkerLike extends MobileRunBridge {
  requestWorker(
    method: string,
    params: Record<string, unknown>,
    options: {
      settleOnExit?: boolean;
      failFast?: boolean;
      meta: { origin: "host"; producer: string };
    },
  ): Promise<{ ok: boolean; result?: unknown; message?: string }>;
  /** Live protocol stream, used to observe turn boundaries and steer uptake. */
  subscribeOutbound(
    listener: (line: string, snapshotEntry?: { sessionId: string; event: unknown }) => void,
  ): () => void;
}

/** Minimal projection seam: whether a Session is currently running. */
export interface BridgeAggregatorLike {
  getSnapshot(): { sessions: readonly { agentSessionId: string; runState: string }[] };
  refreshCatalog(force: boolean): Promise<unknown>;
}

function workerBoolean(result: unknown, key: string): boolean | undefined {
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const value = (result as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : undefined;
}

const META = {
  settleOnExit: true,
  failFast: true,
  meta: { origin: "host" as const, producer: "session-bridge" },
};

/** Emitted when a Session finishes a turn and produced user-facing text. */
export interface BoundSessionTurnResult {
  /** A queue notice belongs only to the originating binding. */
  clientMessageId?: string;
  sessionId: string;
  turnId: string;
  text: string;
}

/** Main-owned runtime route; identity must survive an inactive external process. */
export interface BoundExternalSessionRunner {
  isExternal(sessionId: string): boolean;
  isRunning(sessionId: string): boolean;
  /** Resolve on durable admission, while completion continues on the Session stream. */
  run: BoundSessionRunner["run"];
  stop?(sessionId: string): Promise<unknown>;
}

/**
 * Drive a Work Session through its native worker or Main-owned external runtime.
 *
 * Two contracts matter here and both were wrong before:
 *
 * - `agent/run` takes `task`, not `message`. Core rejects anything else at
 *   ingress (protocol/server.ts runInputError), so a misnamed field silently
 *   refused every delivery.
 * - the run RPC resolves only when the whole turn ENDS, which for a real
 *   Session is minutes. Waiting on it would blow the worker timeout and make
 *   the caller re-send. Acceptance is taken from the `agent/runAccepted`
 *   notification instead, and the reply is reported later through `onTurn`.
 */
export function createBoundSessionRunner(
  worker: BridgeWorkerLike,
  /** The Host's run submission, which waits for the worker's acceptance. */
  injectRun: InjectMobileRun,
  aggregator: BridgeAggregatorLike,
  onTurn: ((result: BoundSessionTurnResult) => void | Promise<void>) | undefined,
  /**
   * The Session stream with the deriver's outcomes. Main passes its one tap's
   * stream; without it the runner interprets the worker stream itself.
   */
  sessions: SessionOutcomeStream = sessionOutcomeStreamOf((listener) =>
    worker.subscribeOutbound(listener),
  ),
  options: {
    external?: BoundExternalSessionRunner;
    queueNative(input: BoundSessionInput): Promise<string | void>;
    ownerRunFields: OwnerRunFields;
    /**
     * Optional Host-owned stream exclusions. External Sessions this runner
     * drives must remain on the shared stream for completion and reply delivery.
     */
    ignores?: (sessionId: string) => boolean;
  },
): BoundSessionRunner & { stop(sessionId: string): Promise<unknown> } {
  const injected = new Set<string>();
  interface ObservedRun {
    done: Promise<void>;
    resolve: () => void;
    runId?: string;
    clientMessageId?: string;
    fallbackTurnId: string;
  }
  const running = new Map<string, ObservedRun>();
  const completed = new Set<string>();
  const publishing = new Set<string>();

  function beginRun(sessionId: string, clientMessageId?: string): ObservedRun {
    const existing = running.get(sessionId);
    if (existing) return existing;
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    const entry = { done, resolve, clientMessageId, fallbackTurnId: randomUUID() };
    running.set(sessionId, entry);
    return entry;
  }

  function endRun(sessionId: string, expected?: ObservedRun): void {
    const entry = running.get(sessionId);
    if (!entry || (expected && entry !== expected)) return;
    running.delete(sessionId);
    entry.resolve();
  }

  function belongsToRun(record: Record<string, unknown>, run: ObservedRun): boolean {
    if (typeof record.runId === "string" && run.runId) return record.runId === run.runId;
    if (typeof record.clientMessageId === "string" && run.clientMessageId) {
      return record.clientMessageId === run.clientMessageId;
    }
    return true;
  }

  // One tap serves steer confirmation, turn boundaries and reply capture.
  sessions.subscribe((sessionId, event, outcomes) => {
    if (!sessionId || !event || typeof event !== "object" || Array.isArray(event)) return;
    const record = event as Record<string, unknown>;
    // Child events share the parent's stream envelope. They cannot settle its
    // turn or become a private-chat reply.
    if (record.agentId !== undefined) return;
    if (options.ignores?.(sessionId)) return;
    const type = record.type;
    if (type === "steer_injected" && typeof record.id === "string") {
      injected.add(`${sessionId}\u0000${record.id}`);
      return;
    }
    if (type === "session_started" || type === "stream_request_start") {
      let entry = running.get(sessionId);
      if (entry && !belongsToRun(record, entry)) {
        // Only an explicit run boundary can replace the current owner. A late
        // model-step event from an older run must not steal the new run.
        if (type !== "session_started") return;
        endRun(sessionId, entry);
        entry = undefined;
      }
      entry ??= beginRun(sessionId);
      if (typeof record.runId === "string") entry.runId = record.runId;
      if (typeof record.clientMessageId === "string")
        entry.clientMessageId = record.clientMessageId;
      return;
    }
    if (type === "assistant_message") {
      // A message is evidence of a run in flight; its text is the deriver's to keep.
      if (!running.has(sessionId)) beginRun(sessionId);
      return;
    }
    if (type === "turn_complete") {
      const entry = running.get(sessionId);
      const matching = entry && belongsToRun(record, entry) ? entry : undefined;
      // Exactly the text the outcome says is forwarded (the notice plan reads the same).
      const text = closingOutcome(outcomes)?.replyText;
      const turnId =
        (typeof record.runId === "string" && record.runId) ||
        matching?.runId ||
        (typeof record.clientMessageId === "string" && record.clientMessageId) ||
        matching?.clientMessageId ||
        matching?.fallbackTurnId;
      if (matching) endRun(sessionId, matching);
      if (!text || !turnId) return;
      const key = `${sessionId}\u0000${turnId}`;
      if (completed.has(key) || publishing.has(key)) return;
      publishing.add(key);
      try {
        const delivery = onTurn?.({ sessionId, turnId, text });
        void Promise.resolve(delivery).then(
          () => {
            publishing.delete(key);
            completed.add(key);
            if (completed.size > 1_000) completed.delete(completed.values().next().value!);
          },
          () => {
            publishing.delete(key);
          },
        );
      } catch {
        publishing.delete(key);
      }
    }
  });

  async function submitRun(input: BoundSessionInput): ReturnType<BoundSessionRunner["run"]> {
    const { sessionId, text, clientMessageId, fromOwner } = input;
    // Resolve identity before reserving a run, so a failed identity read neither
    // dispatches natively nor leaves a synthetic run permanently active.
    const external = options.external?.isExternal(sessionId) ? options.external : undefined;
    const existing = running.get(sessionId);
    const entry = beginRun(sessionId, clientMessageId);
    // Persistent external identity owns this input even when no CLI process is
    // live. An unavailable or refused external runtime must never spend a native
    // API request as an implicit replacement.
    if (external) {
      try {
        const acceptance = await external.run(input);
        if (!acceptance.started && !existing) endRun(sessionId, entry);
        return acceptance;
      } catch (error) {
        if (!existing) endRun(sessionId, entry);
        return {
          started: false,
          reason: error instanceof Error ? error.message : String(error),
          uncertain: true,
        };
      }
    }
    const acceptance = await submitSessionTurn(
      { worker, injectRun, ownerRunFields: options.ownerRunFields },
      {
        id: `session-bridge-run-${randomUUID()}`,
        // `task` is the model-facing input. `displayText` also makes the
        // existing Session emit `session_user_message`, so a desktop renderer
        // that already has this Session open sees the IM turn immediately.
        // The transcript would still persist `task` without it, but the live
        // chat would have no user bubble until a later cold re-hydration.
        params: {
          sessionId,
          task: text,
          displayText: text,
          clientMessageId,
          requireExisting: true,
        },
      },
      META.meta,
      fromOwner,
    );
    if (!acceptance.ok) {
      // A refused successor must never settle the turn already in flight.
      if (!existing) endRun(sessionId, entry);
      return {
        started: false,
        reason: acceptance.message,
        ...(acceptance.uncertain && { uncertain: true }),
      };
    }
    return { started: true };
  }

  return {
    isRunning: async (sessionId) => {
      if (running.has(sessionId)) return true;
      if (options.external?.isExternal(sessionId)) {
        return options.external.isRunning(sessionId);
      }
      const session = aggregator
        .getSnapshot()
        .sessions.find((entry) => entry.agentSessionId === sessionId);
      return session?.runState === "running" || session?.runState === "queued";
    },
    run: submitRun,
    steer: async ({ sessionId, text, id, clientMessageId }) => {
      if (options.external?.isExternal(sessionId)) return { accepted: false };
      const response = await worker.requestWorker(
        "agent/steer",
        { sessionId, text, id, clientMessageId },
        META,
      );
      return { accepted: response.ok && workerBoolean(response.result, "accepted") === true };
    },
    unsteer: async ({ sessionId, id }) => {
      if (options.external?.isExternal(sessionId)) return { removed: true };
      const response = await worker.requestWorker("agent/unsteer", { sessionId, id }, META);
      // Treat an unknown answer as "we took it back" so the message is re-run
      // rather than assumed delivered.
      return { removed: !response.ok || workerBoolean(response.result, "removed") !== false };
    },
    wasInjected: (sessionId, id) =>
      !options.external?.isExternal(sessionId) && injected.has(`${sessionId}\u0000${id}`),
    runDone: (sessionId) => running.get(sessionId)?.done ?? Promise.resolve(),
    queueNextTurn: async (input) => {
      if (!options.external?.isExternal(input.sessionId)) {
        // Report a definite refusal before enqueue. The Host reads the actual
        // settings again at dispatch, after any preceding turn has finished.
        try {
          await options.ownerRunFields(input.sessionId, input.fromOwner);
        } catch (error) {
          throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), {
            uncertain: false,
          });
        }
        return options.queueNative(input);
      }
      const result = await submitRun(input);
      if (!result.started) {
        throw Object.assign(new Error(result.reason ?? "the Session refused the queued message"), {
          uncertain: result.uncertain === true,
        });
      }
    },
    supportsSteer: (sessionId) => {
      if (options.external?.isExternal(sessionId)) return false;
      const session = aggregator
        .getSnapshot()
        .sessions.find((entry) => entry.agentSessionId === sessionId);
      return session !== undefined;
    },
    stop: async (sessionId) => {
      if (options.external?.isExternal(sessionId)) {
        if (!options.external.stop) throw new Error("External Session stop is unavailable");
        return options.external.stop(sessionId);
      }
      const response = await worker.requestWorker("agent/cancel", { sessionId }, META);
      if (!response.ok) throw new Error(response.message ?? "Session stop was refused");
      return response.result;
    },
  };
}

/**
 * Re-check a bound Session before every delivery. A Session can be archived or
 * have its worktree removed mid-conversation, and delivering into either would
 * write the user's message somewhere it cannot be read.
 */
export function createBoundSessionHealth(
  aggregator: BridgeAggregatorLike,
  sessionsRootDir: string,
): BoundSessionHealth {
  return {
    check: async (sessionId) => {
      await aggregator.refreshCatalog(false).catch(() => undefined);
      const visible = aggregator
        .getSnapshot()
        .sessions.some((entry) => entry.agentSessionId === sessionId);
      if (!visible) return { ok: false, reason: "session-missing" };
      const { readFile } = await import("node:fs/promises");
      const { join } = await import("node:path");
      try {
        const state = JSON.parse(
          await readFile(join(sessionsRootDir, sessionId, "state.json"), "utf8"),
        ) as Record<string, unknown>;
        if (typeof state.archivedAt === "number") {
          return { ok: false, reason: "session-archived" };
        }
        const cwd = typeof state.cwd === "string" ? state.cwd : "";
        if (cwd) {
          const { stat } = await import("node:fs/promises");
          const entry = await stat(cwd).catch(() => null);
          if (!entry?.isDirectory()) return { ok: false, reason: "worktree-missing" };
        }
      } catch {
        return { ok: false, reason: "session-missing" };
      }
      return { ok: true };
    },
  };
}
