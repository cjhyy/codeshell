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
import type { OwnerRunFields, SessionRouteControlRequest } from "./host-contracts.js";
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
import { imConversationRouteKey } from "./session-turn-scheduler.js";
import type { PetReusableSessionCandidate } from "./pet-dispatch-service.js";
import { closingOutcome, type SessionOutcomeStream } from "./session-outcome.js";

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

/** Minimal projection seam: whether a Session is currently running. */
export interface BridgeAggregatorLike {
  getSnapshot(): { sessions: readonly { agentSessionId: string; runState: string }[] };
  refreshCatalog(force: boolean): Promise<unknown>;
}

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
  /** Resolve on durable admission, while completion continues on the Session stream. */
  run(input: BoundSessionInput): Promise<{
    started: boolean;
    reason?: string;
    /** It may have been accepted; otherwise it was not, for `reason`. */
    uncertain?: true;
  }>;
}

/**
 * Hands a chat's messages to a Work Session and reports its turns' replies.
 * A native Session's messages wait in the Host's queue, an external one's go
 * through its own submission. Nothing here sends, appends or stops a turn.
 */
export function createBoundSessionRunner(
  /** The Session stream with the deriver's outcomes, from Main's one tap. */
  sessions: SessionOutcomeStream,
  onTurn: ((result: BoundSessionTurnResult) => void | Promise<void>) | undefined,
  options: {
    external?: BoundExternalSessionRunner;
    queueNative(input: BoundSessionInput): Promise<string | void>;
    ownerRunFields: OwnerRunFields;
  },
): BoundSessionRunner {
  /** The run each Session is in: it names a reply whose closing event does not. */
  const runs = new Map<string, { runId?: string; clientMessageId?: string; fallback: string }>();
  const completed = new Set<string>();
  const publishing = new Set<string>();
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

  sessions.subscribe((sessionId, event, outcomes) => {
    if (!sessionId || !event || typeof event !== "object" || Array.isArray(event)) return;
    const record = event as Record<string, unknown>;
    // Child events share the parent's stream envelope. They cannot settle its
    // turn or become a private-chat reply.
    if (record.agentId !== undefined) return;
    const runId = text(record.runId);
    const clientMessageId = text(record.clientMessageId);
    const run = runs.get(sessionId);
    const same = run && (runId && run.runId ? runId === run.runId : true);
    if (record.type === "session_started" || record.type === "stream_request_start") {
      // Only an explicit run boundary replaces the current run. A late
      // model-step event from an older one must not.
      if (run && !same && record.type !== "session_started") return;
      const before = same ? run : undefined;
      runs.set(sessionId, {
        fallback: before?.fallback ?? randomUUID(),
        runId: runId ?? before?.runId,
        clientMessageId: clientMessageId ?? before?.clientMessageId,
      });
      return;
    }
    if (record.type === "assistant_message" && !run)
      runs.set(sessionId, { fallback: randomUUID() });
    if (record.type !== "turn_complete") return;
    const current = same ? run : undefined;
    if (current) runs.delete(sessionId);
    // Exactly the text the outcome says is forwarded (the notice plan reads the same).
    const reply = closingOutcome(outcomes)?.replyText;
    const turnId =
      runId ?? current?.runId ?? clientMessageId ?? current?.clientMessageId ?? current?.fallback;
    if (!reply || !turnId) return;
    const key = `${sessionId}\u0000${turnId}`;
    if (completed.has(key) || publishing.has(key)) return;
    publishing.add(key);
    void (async () => onTurn?.({ sessionId, turnId, text: reply }))().then(
      () => {
        publishing.delete(key);
        completed.add(key);
        if (completed.size > 1_000) completed.delete(completed.values().next().value!);
      },
      () => {
        publishing.delete(key);
      },
    );
  });

  const refusal = (error: unknown, uncertain: boolean) =>
    Object.assign(new Error(error instanceof Error ? error.message : String(error)), { uncertain });
  return {
    async queueNextTurn(input) {
      // The persisted identity owns this input even when no CLI process is live. An
      // unavailable external runtime must never spend a native API request instead.
      if (options.external?.isExternal(input.sessionId)) {
        const result = await options.external.run(input).catch((error: unknown) => {
          throw refusal(error, true);
        });
        if (!result.started)
          throw refusal(
            result.reason ?? "the Session refused the queued message",
            result.uncertain === true,
          );
        return;
      }
      // Report a definite refusal before enqueue. The Host reads the actual
      // settings again at dispatch, after any preceding turn has finished.
      await options.ownerRunFields(input.sessionId, input.fromOwner).catch((error: unknown) => {
        throw refusal(error, false);
      });
      return options.queueNative(input);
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
