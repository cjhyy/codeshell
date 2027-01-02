/**
 * AgentClient — the UI-side interface to the agent server.
 *
 * Replaces direct Engine usage in the UI. Communicates with AgentServer
 * over a Transport (in-process or cross-process).
 *
 * Usage:
 *   const client = new AgentClient({ transport });
 *   client.onStreamEvent((event) => { ... });
 *   client.onApprovalRequest((reqId, request) => { ... });
 *   const result = await client.run("fix the bug");
 */

import type { Transport } from "./transport.js";
import {
  type RpcResponse,
  type RpcNotification,
  type RunParams,
  type RunResult,
  type ForkSessionParams,
  type ForkSessionResult,
  type AgentStreamEventNotification,
  type ConfigureParams,
  type QueryParams,
  type QueryResult,
  type PluginCommandsListResult,
  type PluginCommandExpandResult,
  Methods,
  createRequest,
  isResponse,
  isNotification,
  type ApprovalRequestNotification,
  type ApproveParams,
  type ApprovalResolvedNotification,
  ErrorCodes,
} from "./types.js";
import type {
  StreamEvent,
  ApprovalRequest,
  ApprovalResult,
  PermissionMode,
  BackgroundAgentCompletedEvent,
  SessionKind,
} from "../types.js";
import { EventEmitter } from "node:events";
import { logger } from "../logging/logger.js";
import type { RunBehaviorMode } from "../engine/run-types.js";
import type { GoalConfig } from "../goal/lifecycle.js";
import { ClientToolPeer } from "./client-tools-peer.js";
import {
  parseClientToolDeclarations,
  type ClientToolDeclaration,
  type ClientToolHandler,
} from "./client-tool-contract.js";
import { validateToolArgsStrict } from "../tool-system/validation.js";

export type {
  ClientToolCall,
  ClientToolDeclaration,
  ClientToolGrant,
  ClientToolHandler,
  ClientToolResult,
} from "./client-tool-contract.js";

// ─── Event Types ────────────────────────────────────────────────────

export type ApprovalRequestMeta = Pick<
  ApprovalRequestNotification,
  "connectionId" | "sessionId" | "generation" | "expiresAt"
>;
export type ApprovalResolvedEvent = ApprovalResolvedNotification;

export interface ChildHostEvent {
  sessionId?: string;
  bindingId: string;
  sourceSessionId: string;
  action: "activate" | "release";
}

export interface AgentClientEvents {
  childHost: (event: ChildHostEvent) => void;
  /** Multi-session envelope: carries sessionId + event. */
  stream: (envelope: AgentStreamEventNotification) => void;
  approvalRequest: (
    requestId: string,
    request: ApprovalRequest,
    meta?: ApprovalRequestMeta,
  ) => void;
  approvalResolved: (event: ApprovalResolvedEvent) => void;
  status: (status: string, message?: string) => void;
}

export interface AgentRunOptions {
  cwd?: string;
  sessionId?: string;
  permissionMode?: PermissionMode;
  /** Trusted Host execution policy, local to this turn. */
  sandboxMode?: RunParams["sandboxMode"];
  allowBackgroundShells?: boolean;
  model?: string;
  planMode?: boolean;
  behaviorMode?: RunBehaviorMode;
  preset?: string;
  kind?: SessionKind;
  clientTools?: readonly ClientToolDeclaration[];
}

// ─── Client ─────────────────────────────────────────────────────────

export type BackgroundAgentCompletedHandler = (
  sessionId: string,
  event: BackgroundAgentCompletedEvent,
) => void;

interface ClientToolRunBinding {
  sessionId: string;
  declarations: readonly ClientToolDeclaration[];
}

export class AgentClient {
  private transport: Transport;
  private readonly surface?: ApproveParams["decidedOn"];
  private readonly clientToolPeer?: ClientToolPeer;
  private emitter = new EventEmitter();
  private pendingRequests = new Map<
    string | number,
    {
      onResponse?: () => void;
      acceptance?: { sessionId: string; notify: () => void };
      clientTools?: ClientToolRunBinding;
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
    }
  >();
  /** Routing tuple captured from approval notifications and echoed on approve. */
  private closed = false;
  private approvalRoutes = new Map<string, ApprovalRequestMeta>();

  /**
   * Map from a user-supplied `BackgroundAgentCompletedHandler` to the
   * internal envelope-filtering wrapper actually registered on the
   * EventEmitter. Lets `offBackgroundAgentCompleted` look up the real
   * listener so removal is symmetric with subscription.
   */
  private bgAgentHandlers = new Map<
    BackgroundAgentCompletedHandler,
    (envelope: AgentStreamEventNotification) => void
  >();

  constructor(options: {
    transport: Transport;
    handleClientTool?: ClientToolHandler;
    /** Where the person using this client answers; recorded with each decision. */
    surface?: ApproveParams["decidedOn"];
  }) {
    this.transport = options.transport;
    this.surface = options.surface;
    if (options.handleClientTool)
      this.clientToolPeer = new ClientToolPeer(this.transport, options.handleClientTool, (call) => {
        const binding = this.pendingRequests.get(call.runRequestId)?.clientTools;
        const declaration = binding?.declarations.find((tool) => tool.name === call.name);
        return (
          binding?.sessionId === call.sessionId &&
          !!declaration &&
          validateToolArgsStrict(call.name, call.args, declaration.inputSchema) === null
        );
      });

    this.transport.onMessage((msg) => {
      if (this.clientToolPeer?.receive(msg)) return;
      if (isResponse(msg)) {
        this.handleResponse(msg);
      } else if (isNotification(msg)) {
        this.handleNotification(msg);
      }
    });
  }

  // ─── Requests ───────────────────────────────────────────────────

  /**
   * Run an agent task. Resolves when the agent completes.
   * Stream events arrive via the onStreamEvent callback.
   *
   * Accepts either the new object form `{ sessionId, task, ... }` (required
   * for multi-session servers) or the legacy string form `(task, sessionId?)`
   * for backward compatibility with createInProcessClient callers.
   */
  async run(
    taskOrParams: string | RunParams,
    sessionIdOrOptions?: string | AgentRunOptions,
    onTransportResponse?: () => void,
    onAccepted?: () => void,
  ): Promise<RunResult> {
    let params: RunParams;
    if (typeof taskOrParams === "string") {
      // Form: run(task, sessionId | options?)
      const options =
        typeof sessionIdOrOptions === "string"
          ? { sessionId: sessionIdOrOptions }
          : sessionIdOrOptions;
      params = {
        task: taskOrParams,
        sessionId: options?.sessionId ?? "",
        ...(options ?? {}),
      };
    } else {
      // Form: run({ sessionId, task, ... }). The caller-provided fields
      // win; the empty-string default only fills in when sessionId is
      // truly absent (cold start).
      params = { ...taskOrParams, sessionId: taskOrParams.sessionId ?? "" };
    }
    // If the caller provided a session id, stamp it on the logger eagerly
    // so client-side log lines emitted during this run (before the server
    // response arrives) carry the right sid. The server-resolved id from
    // the response below takes precedence — they only differ on the
    // first call of a brand-new session, when sessionId is undefined.
    if (params.sessionId) logger.setSid(params.sessionId);
    const result = (await this.request(
      Methods.Run,
      params as unknown as Record<string, unknown>,
      onTransportResponse,
      onAccepted && { sessionId: params.sessionId ?? "", notify: onAccepted },
    )) as RunResult;
    if (result.sessionId) logger.setSid(result.sessionId);
    return result;
  }

  /**
   * Respond to an approval request from the server.
   *
   * Multi-session form: approve(sessionId, requestId, decision)
   * Legacy form:        approve(requestId, decision)
   */
  approve(sessionId: string, requestId: string, decision: ApprovalResult): Promise<void>;
  approve(requestId: string, decision: ApprovalResult): Promise<void>;
  approve(...args: unknown[]): Promise<void> {
    const [sessionId, requestId, decision] = (args.length === 3 ? args : [undefined, ...args]) as
      [string | undefined, string, ApprovalResult];
    const route = this.approvalRoutes.get(requestId);
    return this.request(Methods.Approve, {
      ...route,
      ...(sessionId !== undefined ? { sessionId } : {}),
      requestId,
      decision,
      ...(this.surface && { decidedOn: this.surface }),
    } as unknown as Record<string, unknown>).then(() => {
      // A failed answer can be corrected. A late success must not erase a new route.
      if (route && this.approvalRoutes.get(requestId) === route) this.approvalRoutes.delete(requestId);
    });
  }

  /**
   * Keep a question open past its auto-resolve deadline. The server republishes
   * the same requestId without `expiresAt` on success.
   */
  keepWaiting(sessionId: string, requestId: string): Promise<void> {
    const route = this.approvalRoutes.get(requestId);
    return this.request(Methods.ApprovalKeepWaiting, {
      ...route,
      sessionId,
      requestId,
    } as unknown as Record<string, unknown>) as Promise<void>;
  }

  /**
   * Cancel a running agent.
   *
   * Multi-session form: cancel(sessionId, reason?)
   * Legacy form:        cancel(reason?)
   */
  async cancel(sessionId?: string, reason?: string, expectedRunId?: string): Promise<void> {
    const reply = await this.request(Methods.Cancel, {
      sessionId, reason, ...(expectedRunId !== undefined && { expectedRunId }),
    }) as { ok?: boolean; stopped?: boolean } | undefined;
    if (expectedRunId !== undefined && (reply?.ok !== true || reply.stopped !== true))
      throw Error(reply?.stopped === false ? "Turn ended or changed" : "Stop was not confirmed");
  }

  async forkSession(params: ForkSessionParams): Promise<ForkSessionResult> {
    return this.request(
      Methods.ForkSession,
      params as unknown as Record<string, unknown>,
    ) as Promise<ForkSessionResult>;
  }

  /**
   * Clear a session's persisted active goal (CC `/goal clear`). Returns whether
   * a goal was actually cleared (false = there was none).
   */
  async goalClear(sessionId?: string): Promise<boolean> {
    const res = (await this.request(Methods.GoalClear, { sessionId } as Record<
      string,
      unknown
    >)) as { cleared?: boolean } | undefined;
    return res?.cleared === true;
  }

  /** Delete a persisted goal. Kept separate from goalClear for UI semantics. */
  async goalDelete(
    sessionId: string,
    expected: { goalId: string; revision: number },
  ): Promise<boolean> {
    try {
      const res = (await this.request(Methods.GoalDelete, {
        sessionId,
        expectedGoalId: expected.goalId,
        expectedRevision: expected.revision,
      } as Record<string, unknown>)) as { deleted?: boolean } | undefined;
      return res?.deleted === true;
    } catch (err) {
      // Compatibility only: old servers do not know GoalDelete and expose the
      // unfenced GoalClear method. Never downgrade on a stale/validation error.
      if ((err as Error & { code?: number }).code !== ErrorCodes.MethodNotFound) throw err;
      return this.goalClear(sessionId);
    }
  }

  /** Edit or pause/resume a goal while preserving its goalId. */
  async goalUpdate(
    sessionId: string,
    patch: {
      objective?: string;
      paused?: boolean;
      expectedGoalId: string;
      expectedRevision: number;
    },
  ): Promise<GoalConfig | null> {
    const res = (await this.request(Methods.GoalUpdate, {
      sessionId,
      ...patch,
    } as Record<string, unknown>)) as
      | {
          updated?: boolean;
          goal?: string;
          goalId?: string;
          revision?: number;
          paused?: boolean;
        }
      | undefined;
    if (res?.updated !== true || !res.goal) return null;
    return {
      objective: res.goal,
      ...(res.goalId ? { goalId: res.goalId } : {}),
      ...(res.revision ? { revision: res.revision } : {}),
      ...(res.paused === true ? { paused: true } : {}),
    };
  }

  /** Read the full persisted goal control state. */
  async goalGetState(sessionId: string): Promise<GoalConfig | null> {
    const res = (await this.request(Methods.GoalGet, { sessionId } as Record<string, unknown>)) as
      | { goal?: string | null; goalId?: string; revision?: number; paused?: boolean }
      | undefined;
    if (!res?.goal) return null;
    return {
      objective: res.goal,
      ...(res.goalId ? { goalId: res.goalId } : {}),
      ...(res.revision ? { revision: res.revision } : {}),
      ...(res.paused === true ? { paused: true } : {}),
    };
  }

  /**
   * Read a session's persisted active goal objective, or null when there's
   * none. The host calls this on session load to re-surface the goal block +
   * Cancel button after a reload (a persistent goal isn't replayed from the
   * transcript, so the live stream never re-announces it).
   */
  async goalGet(sessionId: string): Promise<string | null> {
    const res = (await this.request(Methods.GoalGet, { sessionId } as Record<string, unknown>)) as
      | { goal?: string | null }
      | undefined;
    return res?.goal ?? null;
  }

  /**
   * Steer an in-flight run: queue a user message spliced in at the next
   * turn-loop step (不打断 — does not abort the current step). `id` is a stable
   * host-side handle that rides through to the steer_injected event and lets
   * unsteer() revoke a still-pending entry. Mirrors the server's handleSteer +
   * the desktop preload's steer(); without it the SDK can't reach the method
   * (request() is private) — the protocol was asymmetric after the steer merge.
   */
  async steer(
    sessionId: string,
    text: string,
    id?: string,
    clientMessageId?: string,
  ): Promise<{ accepted: boolean; id?: string }> {
    const res = (await this.request(Methods.Steer, {
      sessionId,
      text,
      id,
      clientMessageId,
    } as Record<string, unknown>)) as { accepted?: boolean; id?: string } | undefined;
    return { accepted: res?.accepted === true, id: res?.id };
  }

  /**
   * Revoke a still-pending steer entry by id (before the loop consumes it).
   * Returns false when the loop already consumed it (not an error — it will
   * arrive as a normal user bubble).
   */
  async unsteer(sessionId: string, id: string): Promise<boolean> {
    const res = (await this.request(Methods.Unsteer, { sessionId, id } as Record<
      string,
      unknown
    >)) as { removed?: boolean } | undefined;
    return res?.removed === true;
  }

  /**
   * Update runtime configuration on the server.
   */
  async configure(params: ConfigureParams): Promise<Record<string, unknown>> {
    return this.request(Methods.Configure, params as unknown as Record<string, unknown>) as Promise<
      Record<string, unknown>
    >;
  }

  /**
   * Query server state.
   */
  async query(
    type: QueryParams["type"],
    arg?: string | Record<string, unknown>,
    ...extra: unknown[]
  ): Promise<QueryResult> {
    const params: Record<string, unknown> = { type };
    // Per-type argument mapping. The second positional param overloads:
    //   - "models" / "sessions" / "providers" / "permission_state": (sessionId?)
    //   - "config_set": (key, value)
    //   - "config_get": (key)
    //   - "permission_set": (mode) — server reads `params.value`
    //   - "provider_add" / "model_add" / "provider_refresh" /
    //     "provider_delete" / "model_delete": ({ ...payload }) — the object
    //     is spread into the top-level params so the server can read
    //     `params.key` / `params.provider` / `params.model` directly.
    if (type === "config_set" && extra.length >= 1) {
      params.key = arg;
      params.value = extra[0];
    } else if (type === "config_get") {
      params.key = arg;
    } else if (type === "permission_set") {
      params.value = arg;
    } else if (
      type === "usage" ||
      type === "provider_add" ||
      type === "model_add" ||
      type === "provider_refresh" ||
      type === "provider_delete" ||
      type === "model_delete"
    ) {
      if (arg && typeof arg === "object") Object.assign(params, arg);
    } else {
      params.sessionId = arg as string | undefined;
    }
    return this.request(Methods.Query, params) as Promise<QueryResult>;
  }

  /** Discover enabled installed plugin commands for one workspace. */
  async listPluginCommands(cwd: string): Promise<PluginCommandsListResult> {
    return this.request(Methods.PluginCommandsList, { cwd }) as Promise<PluginCommandsListResult>;
  }

  /**
   * Expand one plugin command inside the trusted server. The command source
   * body and install path never cross the protocol boundary.
   */
  async expandPluginCommand(
    cwd: string,
    name: string,
    rawArguments = "",
  ): Promise<PluginCommandExpandResult> {
    return this.request(Methods.PluginCommandExpand, {
      cwd,
      name,
      rawArguments,
    }) as Promise<PluginCommandExpandResult>;
  }

  /**
   * Inject context into the session transcript without triggering a LLM turn.
   * Used to make arena results, tool outputs, etc. visible to subsequent LLM calls.
   */
  async inject(sessionId: string, content: string): Promise<void> {
    await this.request(Methods.Inject, { sessionId, content });
  }

  // ─── Event Handlers ─────────────────────────────────────────────

  /**
   * Register a handler for stream event notifications.
   * The handler receives the full envelope `{ sessionId, event }` so callers
   * can route events to the correct tab/session.
   */
  onStreamEvent(handler: (envelope: AgentStreamEventNotification) => void): void {
    this.emitter.on("stream", handler);
  }

  offStreamEvent(handler: (envelope: AgentStreamEventNotification) => void): void {
    this.emitter.off("stream", handler);
  }

  onChildHost(handler: AgentClientEvents["childHost"]): void {
    this.emitter.on("childHost", handler);
  }

  offChildHost(handler: AgentClientEvents["childHost"]): void {
    this.emitter.off("childHost", handler);
  }

  onApprovalRequest(
    handler: (requestId: string, request: ApprovalRequest, meta?: ApprovalRequestMeta) => void,
  ): void {
    this.emitter.on("approvalRequest", handler);
  }

  offApprovalRequest(
    handler: (requestId: string, request: ApprovalRequest, meta?: ApprovalRequestMeta) => void,
  ): void {
    this.emitter.off("approvalRequest", handler);
  }

  onApprovalResolved(handler: (event: ApprovalResolvedEvent) => void): void {
    this.emitter.on("approvalResolved", handler);
  }

  offApprovalResolved(handler: (event: ApprovalResolvedEvent) => void): void {
    this.emitter.off("approvalResolved", handler);
  }

  onStatus(handler: (status: string, message?: string) => void): void {
    this.emitter.on("status", handler);
  }

  offStatus(handler: (status: string, message?: string) => void): void {
    this.emitter.off("status", handler);
  }

  /**
   * Typed convenience for the B2.2 `background_agent_completed` stream
   * event. Internally wraps `onStreamEvent`, so catch-all stream
   * consumers keep seeing the same envelope; this just adds a typed
   * entry point so SDK callers don't have to switch on `event.type`
   * themselves.
   */
  onBackgroundAgentCompleted(handler: BackgroundAgentCompletedHandler): void {
    const wrapper = (envelope: AgentStreamEventNotification) => {
      if (envelope.event.type === "background_agent_completed" && !envelope.event.foreground) {
        handler(envelope.sessionId, envelope.event);
      }
    };
    this.bgAgentHandlers.set(handler, wrapper);
    this.emitter.on("stream", wrapper);
  }

  offBackgroundAgentCompleted(handler: BackgroundAgentCompletedHandler): void {
    const wrapper = this.bgAgentHandlers.get(handler);
    if (!wrapper) return;
    this.bgAgentHandlers.delete(handler);
    this.emitter.off("stream", wrapper);
  }

  // ─── Internals ──────────────────────────────────────────────────

  private request(
    method: string,
    params?: Record<string, unknown>,
    onResponse?: () => void,
    acceptance?: { sessionId: string; notify: () => void },
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("Client closed"));
    return new Promise((resolve, reject) => {
      const req = createRequest(method, params);
      let clientTools: ClientToolRunBinding | undefined;
      if (method === Methods.Run && params?.clientTools !== undefined) {
        if (!this.clientToolPeer || typeof params.sessionId !== "string" || !params.sessionId)
          throw new Error("Client tools require a handler and an explicit session");
        const declarations = parseClientToolDeclarations(params.clientTools);
        clientTools = { sessionId: params.sessionId, declarations };
        req.params = { ...params, clientTools: structuredClone(declarations) };
      }
      this.pendingRequests.set(req.id, { onResponse, acceptance, resolve, reject, clientTools });
      try {
        this.transport.send(req);
      } catch (error) {
        this.pendingRequests.delete(req.id);
        reject(error);
      }
    });
  }

  private handleResponse(res: RpcResponse): void {
    const pending = this.pendingRequests.get(res.id);
    if (!pending) return;

    this.pendingRequests.delete(res.id);
    this.clientToolPeer?.endRun(res.id);

    // Emit before resolving/rejecting: Promise continuations run in a later
    // microtask, while the transport may synchronously parse the next queued
    // session_started notification in the same chunk.
    if (pending.onResponse) {
      try {
        pending.onResponse();
      } catch (error) {
        logger.warn("client.run_response_handler_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (res.error) {
      // Attach both message and code so callers can do toMatchObject({ code }).
      const err = new Error(`[${res.error.code}] ${res.error.message}`) as Error & {
        code: number;
      };
      err.code = res.error.code;
      pending.reject(err);
    } else {
      pending.resolve(res.result);
    }
  }

  private handleNotification(notif: RpcNotification): void {
    const params = (notif.params ?? {}) as Record<string, unknown>;

    switch (notif.method) {
      case Methods.RunAccepted: {
        this.emitter.emit(`notification:${notif.method}`, params);
        if (typeof params.requestId !== "string" && typeof params.requestId !== "number") break;
        const pending = this.pendingRequests.get(params.requestId);
        if (pending?.acceptance && pending.acceptance.sessionId === params.sessionId) {
          const { notify } = pending.acceptance;
          delete pending.acceptance;
          notify();
        }
        break;
      }
      case Methods.StreamEvent: {
        const event = params.event as StreamEvent | undefined;
        const sessionId = (params.sessionId as string | undefined) ?? "";
        if (event) {
          const envelope: AgentStreamEventNotification = { sessionId, event };
          this.emitter.emit("stream", envelope);
        }
        break;
      }
      case Methods.ApprovalRequest: {
        // Browser actions share this channel. Only the binding lifecycle is one-way.
        const child = params.childHost as Record<string, unknown> | undefined;
        if (child?.activate === true || child?.release === true) {
          if (typeof child.bindingId === "string" && typeof child.sourceSessionId === "string") {
            this.emitter.emit("childHost", {
              sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
              sourceSessionId: child.sourceSessionId,
              bindingId: child.bindingId,
              action: child.activate === true ? "activate" : "release",
            });
          }
          break;
        }
        const requestId = params.requestId as string | undefined;
        const request = params.request as ApprovalRequest | undefined;
        if (requestId && request) {
          const sessionId =
            typeof params.sessionId === "string" ? (params.sessionId as string) : undefined;
          const connectionId =
            typeof params.connectionId === "string" ? (params.connectionId as string) : undefined;
          const generation =
            typeof params.generation === "number" ? (params.generation as number) : undefined;
          const route = {
            ...(connectionId === undefined ? {} : { connectionId }),
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(generation === undefined ? {} : { generation }),
          };
          // A republished question (same requestId) carries its new deadline.
          const meta: ApprovalRequestMeta = {
            ...route,
            ...(typeof params.expiresAt === "number" ? { expiresAt: params.expiresAt } : {}),
          };
          this.approvalRoutes.set(requestId, route);
          this.emitter.emit("approvalRequest", requestId, request, meta);
        }
        break;
      }
      case Methods.ApprovalResolved: {
        const requestId = params.requestId as string | undefined;
        if (requestId) {
          const route = this.approvalRoutes.get(requestId);
          if (route && (["sessionId", "generation", "connectionId"] as const).some(
            key => params[key] !== undefined && route[key] !== undefined && params[key] !== route[key],
          )) break;
          this.approvalRoutes.delete(requestId);
          const sessionId =
            typeof params.sessionId === "string" ? (params.sessionId as string) : undefined;
          const event: ApprovalResolvedEvent =
            sessionId === undefined ? { requestId } : { sessionId, requestId };
          this.emitter.emit("approvalResolved", event);
        }
        break;
      }
      case Methods.Status: {
        const status = params.status as string | undefined;
        const message = params.message as string | undefined;
        this.emitter.emit("status", status, message);
        break;
      }
      default: {
        // Extension-owned notification methods (e.g. projection deltas pushed
        // by a ProtocolObserver via host.notify) surface through a generic
        // per-method channel; core knows nothing about their payloads.
        this.emitter.emit(`notification:${notif.method}`, params);
        break;
      }
    }
  }

  /** Subscribe to an extension-owned server notification method. */
  onExtensionNotification(
    method: string,
    handler: (params: Record<string, unknown>) => void,
  ): void {
    this.emitter.on(`notification:${method}`, handler);
  }

  offExtensionNotification(
    method: string,
    handler: (params: Record<string, unknown>) => void,
  ): void {
    this.emitter.off(`notification:${method}`, handler);
  }

  /** Issue a request to an extension-registered protocol method. */
  async requestExtension(method: string, params?: Record<string, unknown>): Promise<unknown> {
    return this.request(method, params);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clientToolPeer?.close();
    // Reject all pending requests
    for (const [, pending] of this.pendingRequests) {
      pending.reject(new Error("Client closed"));
    }
    this.pendingRequests.clear();
    this.approvalRoutes.clear();
    this.bgAgentHandlers.clear();
    this.emitter.removeAllListeners();
    this.transport.close();
  }
}
