import { randomUUID } from "node:crypto";
import { dlog } from "./log.js";
import { knownRows, readStateOrStartOver, writeOwnerJsonAtomic } from "./bounded-json-store.js";
import {
  CONVERSATION_SESSION_ROUTE_SCHEMA_VERSION,
  activeBoundRoute,
  createConversationSessionRoute,
  enterConversationSessionRoute,
  isConversationSessionRouteExpired,
  leaveConversationSessionRoute,
  markConversationSessionRouteStalePrompted,
  parseConversationSessionRoute,
  recordConversationSessionRouteInbound,
  shouldPromptConversationSessionRouteStale,
  suspendConversationSessionRoute,
  type ConversationSessionRoute,
  type ConversationSessionRouteLeaveReason,
  type ConversationSessionRouteMode,
  type ConversationSessionRouteOrigin,
  type ConversationSessionRouteSuspendReason,
} from "../index.js";

const MAX_ROUTES = 500;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LOADED_ROWS = 5_000;

interface ConversationSessionRouteFile {
  version: typeof CONVERSATION_SESSION_ROUTE_SCHEMA_VERSION;
  revision: number;
  routes: unknown[];
}

function storedRoutes(value: unknown): { revision: number; rows: unknown[] } | undefined {
  const file = value as Partial<Record<keyof ConversationSessionRouteFile, unknown>> | null;
  if (
    file?.version !== CONVERSATION_SESSION_ROUTE_SCHEMA_VERSION ||
    !Array.isArray(file.routes) ||
    file.routes.length > MAX_LOADED_ROWS
  )
    return undefined;
  const revision = Number.isSafeInteger(file.revision) ? Math.max(0, file.revision as number) : 0;
  return { revision, rows: file.routes };
}

export interface UpsertConversationSessionRouteInput {
  routeKey: string;
  channel: string;
  target: string;
  senderId: string;
  sessionId: string;
  sessionTitle: string;
  mode: ConversationSessionRouteMode;
  origin: ConversationSessionRouteOrigin;
}

/**
 * Durable IM-conversation ↔ Work-Session routing, owned exclusively by the
 * Desktop Host storage worker.
 *
 * Single-writer on purpose: the chat CLI reaches the route owner through the loopback
 * control plane rather than touching this file, so two processes can never
 * interleave writes to it. Lives beside the other Pet state under
 * `<userData>/pet/` because it is Pet-owned data with the same lifetime.
 */
export class ConversationSessionRouteStore {
  private routes = new Map<string, ConversationSessionRoute>();
  /** Rows this build does not understand, written back as they were. */
  private carried: unknown[] = [];
  private loadPromise: Promise<void> | undefined;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private revision = 0;

  constructor(
    private readonly filePath: string,
    private readonly now: () => number = Date.now,
    private readonly replaceFile?: (from: string, to: string) => Promise<void>,
  ) {}

  async all(): Promise<ConversationSessionRoute[]> {
    await this.load();
    return [...this.routes.values()];
  }

  /**
   * Every route that still wants this Session's terminal outcome.
   *
   * Suspended routes are INCLUDED. Suspension stops a conversation from
   * routing new messages into a Session, but the completion the user was
   * already waiting for is exactly what they still need — dropping it here
   * meant one transient health blip permanently silenced the answer.
   */
  async notifyRoutesForSession(sessionId: string): Promise<ConversationSessionRoute[]> {
    await this.load();
    return [...this.routes.values()].filter((route) => route.sessionId === sessionId);
  }

  /**
   * The Session this conversation is currently talking to, or undefined when
   * it should go to Mimi. Expiry is judged here rather than by a timer so a
   * route that aged out while the app was closed never captures a message.
   */
  async boundRoute(routeKey: string): Promise<ConversationSessionRoute | undefined> {
    await this.load();
    return activeBoundRoute([...this.routes.values()], routeKey, this.now());
  }

  async routeById(id: string): Promise<ConversationSessionRoute | undefined> {
    await this.load();
    return this.routes.get(id);
  }

  /**
   * Create or update this conversation's route to a Session. A conversation
   * may hold many `notify` routes but only one `bound` route: entering a
   * second Session leaves the first rather than silently fanning the user's
   * messages to both.
   */
  upsert(input: UpsertConversationSessionRouteInput): Promise<ConversationSessionRoute> {
    return this.mutate(() => {
      const now = this.now();
      const existing = [...this.routes.values()].find(
        (route) => route.routeKey === input.routeKey && route.sessionId === input.sessionId,
      );
      const staged = new Map(this.routes);
      if (input.mode === "bound") {
        for (const route of staged.values()) {
          if (route.routeKey === input.routeKey && route.mode === "bound") {
            staged.set(route.id, leaveConversationSessionRoute(route, now, "user"));
          }
        }
      }
      const next = existing
        ? input.mode === "bound"
          ? enterConversationSessionRoute(
              { ...(staged.get(existing.id) ?? existing), sessionTitle: input.sessionTitle },
              now,
            )
          : { ...existing, sessionTitle: input.sessionTitle, updatedAt: now }
        : createConversationSessionRoute({ id: `route-${randomUUID()}`, ...input, now });
      if (!next) throw new Error("refusing to store an unaddressable conversation session route");
      staged.set(next.id, next);
      return { staged, result: next };
    });
  }

  /** Downgrade to notify. Never deletes: the completion is still wanted. */
  leave(
    routeKey: string,
    reason: ConversationSessionRouteLeaveReason,
  ): Promise<ConversationSessionRoute | undefined> {
    return this.mutate(() => {
      const now = this.now();
      const staged = new Map(this.routes);
      let result: ConversationSessionRoute | undefined;
      for (const route of staged.values()) {
        if (route.routeKey !== routeKey || route.mode !== "bound") continue;
        result = leaveConversationSessionRoute(route, now, reason);
        staged.set(route.id, result);
      }
      return { staged, result };
    });
  }

  suspend(
    id: string,
    reason: ConversationSessionRouteSuspendReason,
  ): Promise<ConversationSessionRoute | undefined> {
    return this.mutate(() => {
      const staged = new Map(this.routes);
      const existing = staged.get(id);
      if (!existing) return { staged, result: undefined };
      const result = suspendConversationSessionRoute(existing, this.now(), reason);
      staged.set(id, result);
      return { staged, result };
    });
  }

  recordInbound(id: string): Promise<ConversationSessionRoute | undefined> {
    return this.mutate(() => {
      const staged = new Map(this.routes);
      const existing = staged.get(id);
      if (!existing) return { staged, result: undefined };
      const result = recordConversationSessionRouteInbound(existing, this.now());
      staged.set(id, result);
      return { staged, result };
    });
  }

  /**
   * Whether this message should first be told it is entering a Session, and
   * atomically stamp the reminder so a busy conversation is never nagged.
   */
  async consumeStalePrompt(id: string): Promise<boolean> {
    return this.mutate(() => {
      const staged = new Map(this.routes);
      const existing = staged.get(id);
      const now = this.now();
      if (!existing || !shouldPromptConversationSessionRouteStale(existing, now)) {
        return { staged, result: false };
      }
      staged.set(id, markConversationSessionRouteStalePrompted(existing, now));
      return { staged, result: true };
    });
  }

  /**
   * Downgrade bound routes that aged out. Called at startup and before
   * routing, so an expiry that elapsed while the app was closed still takes
   * effect before the next message is delivered.
   */
  expireStaleBoundRoutes(): Promise<ConversationSessionRoute[]> {
    return this.mutate(() => {
      const now = this.now();
      const staged = new Map(this.routes);
      const result: ConversationSessionRoute[] = [];
      for (const route of staged.values()) {
        if (!isConversationSessionRouteExpired(route, now)) continue;
        const left = leaveConversationSessionRoute(route, now, "expired");
        staged.set(route.id, left);
        result.push(left);
      }
      return { staged: result.length ? staged : this.routes, result };
    });
  }

  private mutate<T>(
    apply: () => { staged: Map<string, ConversationSessionRoute>; result: T },
  ): Promise<T> {
    const run = this.mutationQueue
      .catch(() => undefined)
      .then(() => this.load())
      .then(async () => {
        const { staged, result } = apply();
        if (staged === this.routes) return result;
        // Trim oldest-updated first so an active conversation is never the one
        // evicted by a long tail of finished notify routes.
        if (staged.size > MAX_ROUTES) {
          const ordered = [...staged.values()].sort((a, b) => a.updatedAt - b.updatedAt);
          for (const route of ordered.slice(0, staged.size - MAX_ROUTES)) {
            if (route.mode !== "bound") staged.delete(route.id);
          }
        }
        const revision = this.revision + 1;
        await writeOwnerJsonAtomic(
          this.filePath,
          {
            version: CONVERSATION_SESSION_ROUTE_SCHEMA_VERSION,
            revision,
            routes: [...this.carried, ...staged.values()],
          } satisfies ConversationSessionRouteFile,
          MAX_FILE_BYTES,
          { replaceFile: this.replaceFile },
        );
        this.revision = revision;
        this.routes = staged;
        return result;
      });
    this.mutationQueue = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<void> {
    if (!this.loadPromise) {
      const attempt = this.loadFromDisk().catch((error) => {
        this.loadPromise = undefined;
        throw error;
      });
      this.loadPromise = attempt;
    }
    return this.loadPromise;
  }

  private async loadFromDisk(): Promise<void> {
    // Without its bindings a chat can still talk to Mimi and bind again; without
    // this store no message from it would be handled at all.
    const file = await readStateOrStartOver(this.filePath, {
      maxBytes: MAX_FILE_BYTES,
      version: CONVERSATION_SESSION_ROUTE_SCHEMA_VERSION,
      holds: "a list of conversation routes",
      parse: storedRoutes,
    });
    const { known, carried } = knownRows(file?.rows ?? [], parseConversationSessionRoute);
    if (carried.length)
      dlog("main", "conversation_session_routes.unknown_rows", { rows: carried.length });
    this.routes = new Map(known.map((route) => [route.id, route]));
    this.carried = carried;
    this.revision = file?.revision ?? 0;
  }
}
