import { DesktopSessionRuntime, type RuntimeBindings } from "./session-runtime.js";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { OutputPublication } from "./stored-output.js";
import { dlog } from "../desktop-logger.js";
import { isDesktopAgentMethod } from "../../shared/desktop-agent-methods.js";
import {
  fitsSessionChanges,
  fitsSessionOpen,
  DirectoryError,
  directoryMethods,
  SessionDirectorySubscriptions,
  SessionLiveConnection,
  type LiveAnswer,
  type LiveBatch,
  type LiveParams,
  type SessionLiveSource,
  type DirectorySnapshot,
} from "@cjhyy/code-shell-host/session-v2";
import { isTerminalCommand } from "../../shared/pty.js";
import { desktopSessionAttachmentMethod } from "../../shared/session-transport.js";
import { CONTRACTS } from "@cjhyy/code-shell-core/contracts";
import {
  isSessionHistoryReadMethod,
  isSessionSubscriptionMethod,
  isSessionMethod,
  sessionHistoryResponseBudget,
  sessionHistorySizeError,
  SessionNegotiation,
} from "@cjhyy/code-shell-core/session-v2";
import {
  DESKTOP_HOST_REQUEST_LIMIT_MESSAGE,
  DesktopHostErrors,
  type DesktopHostDelivery,
  isRpcRequest,
  type DesktopHostIdentity,
  type DesktopHostRevocation,
  type RpcRequest,
} from "../../shared/desktop-host-protocol.js";
import {
  HostPortAuthority,
  HostRevokedError,
  HostSessionAuthority,
  type HostRequestContext,
} from "./authority.js";
import { logRevocation } from "./revocation-log.js";

interface HostPort {
  on(
    event: "message",
    listener: (event: { data: unknown; ports: { close(): void }[] }) => void,
  ): unknown;
  on(event: "close", listener: () => void): unknown;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
}

export interface DesktopHostMethod {
  /** Allows an unowned row only when run verifies current, visible disk history. */
  readonly historyRead?: "output" | "operation" | "session-v2";
  readonly admission?: boolean | "external-lifecycle";
  /** A session-scoped method derives its scope from its validated arguments. */
  sessionId?(params: RpcRequest["params"]): string | undefined;
  /** Configuration views can be user/project-scoped or refer to a session. */
  optionalSessionId?(params: RpcRequest["params"]): string | undefined;
  run(context: HostRequestContext, params: RpcRequest["params"]): unknown;
}

const MAX_PENDING_REQUESTS = 128;
const itemRead = "session-v2/items/read";
/**
 * Output frames a window may leave unacknowledged. A window past this stops
 * receiving output (control messages still flow) until it catches up, then
 * resyncs the affected sessions from the Host snapshot and journal.
 */
export const MAX_UNACKED_STREAM_FRAMES = 4096;
const PRESSURE_LOG_INTERVAL_MS = 5_000;

/** Present on agent commands; `sent` flips once an effect may have started. */
type CommandDelivery = { sent: boolean };

function deliveryError(
  delivery: CommandDelivery,
  code: number,
  message: string,
): { code: number; message: string; data: { delivery: DesktopHostDelivery } } {
  return delivery.sent
    ? {
        code,
        message: `${message}; the command was sent and its result is unknown`,
        data: { delivery: "unknown" },
      }
    : { code, message: `${message}; the command was not sent`, data: { delivery: "not_sent" } };
}

interface PendingRequest {
  method: string;
  startedAt: number;
  sessionId?: string;
}

interface Connection {
  port: HostPort;
  authority: HostPortAuthority;
  initialized: boolean;
  session: SessionNegotiation;
  directory?: SessionDirectorySubscriptions;
  live?: SessionLiveConnection;
  unpaid?: number;
  sessionV2Sessions?: Set<string>;
  commits: Map<Int32Array, { guard?: HostRequestContext; abort?: () => void }>;
  pending: Map<
    RpcRequest["id"],
    PendingRequest & { guard: HostRequestContext; delivery?: CommandDelivery }
  >;
  compatibilityReads: Set<PendingRequest>;
  nextPressureLogAt: number;
  /** Present when the window acknowledges output frames. */
  stream?: { unacked: number; skipped?: Set<string> };
}

function atRequestLimit(
  connection: Connection,
  rejectedMethod: string,
  route: "port" | "workbench",
) {
  const portRequests = connection.pending.size;
  const workbenchRequests = connection.compatibilityReads.size;
  if (portRequests + workbenchRequests < MAX_PENDING_REQUESTS) return false;

  const now = performance.now();
  if (now >= connection.nextPressureLogAt) {
    connection.nextPressureLogAt = now + PRESSURE_LOG_INTERVAL_MS;
    const byMethod = new Map<string, { method: string; count: number; oldestMs: number }>();
    for (const { method, startedAt } of [
      ...connection.pending.values(),
      ...connection.compatibilityReads,
    ]) {
      const row = byMethod.get(method) ?? { method, count: 0, oldestMs: 0 };
      row.count++;
      row.oldestMs = Math.max(row.oldestMs, Math.round(now - startedAt));
      byMethod.set(method, row);
    }
    const { webContentsId, frameGeneration } = connection.authority.identity;
    dlog("desktop-host", "desktop_host.request_limit", {
      webContentsId,
      frameGeneration,
      rejectedMethod,
      route,
      limit: MAX_PENDING_REQUESTS,
      portRequests,
      workbenchRequests,
      byMethod: [...byMethod.values()].sort((a, b) => b.count - a.count || b.oldestMs - a.oldestMs),
    });
  }
  return true;
}

export class InvalidParams extends Error {}
export class WorkerCommandError extends Error {
  constructor(readonly rpcError: { code: number; message: string; data?: unknown }) {
    super(rpcError.message);
  }
}

const catalog: DesktopHostMethod = {
  async run(context, params) {
    if (params !== undefined && Object.keys(params).length) throw new InvalidParams();
    const { listDesktopLinkProviders } = await import("../link-provider-catalog.js");
    context.assertCurrent();
    return listDesktopLinkProviders();
  },
};

export function desktopHostMethods(): ReadonlyMap<string, DesktopHostMethod> {
  return new Map<string, DesktopHostMethod>([["links/listLocalProviders", catalog]]);
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendError(
  port: HostPort,
  id: string | number | null,
  code: number,
  message: string,
  delivery?: CommandDelivery,
): void {
  const error = delivery ? deliveryError(delivery, code, message) : { code, message };
  port.postMessage({ jsonrpc: "2.0", id, error });
}

/** Every -32010 this port answers is recorded with its cause and sent with it. */
function sendRevoked(
  connection: Connection,
  id: RpcRequest["id"],
  { method, sessionId, delivery }: Pick<PendingRequest, "method" | "sessionId"> & {
    delivery?: CommandDelivery;
  },
  reason: DesktopHostRevocation,
  source: "port" | "port_refused" | "port_detached",
  message = "Desktop Host authority was revoked",
): void {
  const { port, authority } = connection;
  const error = delivery
    ? deliveryError(delivery, DesktopHostErrors.revoked, message)
    : { code: DesktopHostErrors.revoked, message, data: {} };
  logRevocation({
    source,
    method,
    reason,
    requestId: id,
    sessionId,
    identity: authority.identity,
    ...("delivery" in error.data && { delivery: error.data.delivery }),
  });
  port.postMessage({
    jsonrpc: "2.0",
    id,
    error: { ...error, data: { ...error.data, reason } },
  });
}

type MobileUserEvent = Extract<StreamEvent, { type: "session_user_message" }>;

/** Renderer messages have no authority to bind ports or choose the window
 * identity. These mutation methods are wired only to the trusted parent port. */
export class DesktopHostServer {
  private readonly windows = new Map<number, Connection>();
  private readonly sessions = new HostSessionAuthority();
  private readonly mobileRuns = new Map<
    string,
    { sessionId: string; shared: boolean; input?: MobileUserEvent }
  >();

  private readonly runtime: DesktopSessionRuntime;

  constructor(
    private readonly version: string,
    private readonly methods: ReadonlyMap<string, DesktopHostMethod>,
    private readonly changed?: () => void,
    private readonly sessionV2?: {
      initialize: DesktopHostMethod;
      hasQuickChatView?(context: HostRequestContext, sessionId: string): boolean;
      withQuickChatAccess?: ReturnType<
        typeof import("./session-v2-methods.js").sessionV2Methods
      >["withQuickChatAccess"];
      liveSource?: SessionLiveSource;
      desktopLiveRead?(
        ctx: HostRequestContext,
        params: LiveParams,
        refresh: boolean,
      ): Promise<LiveBatch>;
      reads: ReadonlyMap<string, DesktopHostMethod>;
      directoryReads?: ReadonlyMap<string, DesktopHostMethod>;
      checkDelivery?(result: unknown): void;
      desktopSnapshot?(ctx: HostRequestContext, projectId?: string): Promise<DirectorySnapshot>;
    },
    bindings?: RuntimeBindings,
    /** Whether a Session's worker waits for a person. */
    private readonly waiting?: (sessionId: string) => boolean,
  ) {
    this.runtime = new DesktopSessionRuntime(methods, bindings, sessionV2);
  }

  async dispatchSessionInput(
    channel: "native" | "external",
    params: Record<string, unknown>,
    ctx: HostRequestContext,
  ) {
    return this.runtime.send(channel, params, ctx);
  }

  observeMobileRun(requestId: string, sessionId: string, input: MobileUserEvent): () => void {
    const run = { sessionId, shared: this.sessions.isUnowned(sessionId), input };
    this.mobileRuns.set(requestId, run);
    return () => {
      if (this.mobileRuns.get(requestId) === run) this.mobileRuns.delete(requestId);
    };
  }

  private revokeMobileRuns(sessionId: string): void {
    for (const [id, run] of this.mobileRuns)
      if (run.sessionId === sessionId) this.mobileRuns.delete(id);
  }

  notifyOutput({ origin, envelope, requestId }: OutputPublication): void {
    this.runtime.finish(envelope.sessionId, envelope.event);
    this.sessionV2?.liveSource?.publish(envelope.sessionId, envelope.event);
    const run =
      origin === "worker" && typeof requestId === "string"
        ? this.mobileRuns.get(requestId)
        : undefined;
    const mobile = run?.sessionId === envelope.sessionId ? run : undefined;
    if (mobile?.input) {
      // The IPC announcement may arrive after an entire fast run. Put the same
      // user anchor on the ordered live stream before any correlated replies.
      this.pushSession(
        envelope.sessionId,
        "agent/streamEvent",
        {
          sessionId: envelope.sessionId,
          event: mobile.input,
        },
        mobile.shared,
      );
      delete mobile.input;
    }
    this.pushSession(
      envelope.sessionId,
      "agent/streamEvent",
      { ...envelope },
      mobile?.shared === true,
    );
  }

  bind(identity: DesktopHostIdentity, port: HostPort): void {
    const previous = this.windows.get(identity.webContentsId);
    if (previous && previous.authority.identity.frameGeneration >= identity.frameGeneration) {
      port.close();
      return;
    }
    if (previous) this.detach(previous, "document_replaced");
    const connection: Connection = {
      port,
      authority: new HostPortAuthority(identity, this.sessions),
      initialized: false,
      session: new SessionNegotiation(),
      commits: new Map(),
      pending: new Map(),
      compatibilityReads: new Set(),
      nextPressureLogAt: 0,
    };
    this.windows.set(identity.webContentsId, connection);
    port.on("close", () => this.detach(connection, "port_closed"));
    port.on("message", (event) => {
      // Renderer requests never transfer ports. In particular these cannot
      // register another renderer or forward the window's authority.
      if (event.ports.length) {
        for (const unexpected of event.ports) unexpected.close();
        this.detach(connection, "protocol_violation");
        return;
      }
      void this.receive(connection, event.data).catch(() => this.detach(connection, "port_failed"));
    });
    port.start();
  }

  revoke(identity: DesktopHostIdentity): void {
    const connection = this.windows.get(identity.webContentsId);
    if (!connection) return;
    const bound = connection.authority.identity;
    if (
      bound.frameGeneration === identity.frameGeneration &&
      bound.frameToken === identity.frameToken
    ) {
      this.detach(connection, "document_revoked");
    }
  }

  captureWorkerOperation(sessionId: string) {
    const capture = () => {
      const owner = this.sessions.owner(sessionId);
      if (owner === null) return this.sessions.captureUnownedRun(sessionId);
      const frame = this.windows.get(owner);
      if (!frame) throw new HostRevokedError();
      return frame.authority.captureHistoryRead(sessionId, "operation");
    };
    let guard = capture();
    // New UI sessions announce their id before Main assigns their first window.
    // Adopt only that first assignment before use. Once used or bound, freeze the grant.
    let canAssign = guard.historical === true;
    return {
      assertCurrent: () => guard.assertCurrent(),
      observe: () => {
        if (canAssign && this.sessions.owner(sessionId) !== null) {
          guard.release?.();
          canAssign = false;
          guard = capture();
        }
        guard.assertCurrent();
      },
      pin: () => {
        canAssign = false;
        guard.assertCurrent();
      },
      release: () => guard.release?.(),
    };
  }

  captureOperation(
    identity: DesktopHostIdentity,
    sessionId: string,
    mode: "operation" | "output" = "operation",
  ) {
    const connection = this.windows.get(identity.webContentsId);
    if (
      !connection ||
      connection.authority.identity.frameToken !== identity.frameToken ||
      connection.authority.identity.frameGeneration !== identity.frameGeneration
    )
      throw new HostRevokedError();
    return connection.authority.captureHistoryRead(sessionId, mode);
  }

  /**
   * Main's save of a registered original runs this window's own port read:
   * its latest v3 Item grant, window lease and the port handler. `use` runs
   * while the lease is held and calls `assertCurrent` right before writing.
   * `port` pins the connection an earlier step of the same save saw.
   */
  async withWorkbenchAttachment<T>(
    identity: DesktopHostIdentity,
    params: unknown,
    signal: AbortSignal,
    use: (reply: unknown, assertCurrent: () => void, port: object) => T | Promise<T>,
    port?: object,
  ): Promise<T> {
    signal.throwIfAborted();
    const connection = this.windows.get(identity.webContentsId);
    const bound = connection?.authority.identity;
    const handler = this.methods.get(desktopSessionAttachmentMethod);
    const session = connection?.session;
    const grant = session?.version === 3 ? session.readGrant(itemRead) : undefined;
    if (
      !connection ||
      !session ||
      bound?.frameToken !== identity.frameToken ||
      bound.frameGeneration !== identity.frameGeneration ||
      handler?.historyRead !== "session-v2" ||
      !grant ||
      (port && port !== connection.authority)
    )
      throw new HostRevokedError();
    const sessionId = handler.sessionId?.(params as RpcRequest["params"]);
    if (!sessionId) throw new InvalidParams();
    if (atRequestLimit(connection, desktopSessionAttachmentMethod, "workbench"))
      throw new Error(DESKTOP_HOST_REQUEST_LIMIT_MESSAGE);
    const guard = connection.authority.captureHistoryRead(sessionId, "session-v2");
    const request = { method: desktopSessionAttachmentMethod, startedAt: performance.now() };
    connection.compatibilityReads.add(request);
    const assertCurrent = () => {
      signal.throwIfAborted();
      guard.assertCurrent();
      if (
        this.windows.get(identity.webContentsId) !== connection ||
        session.readGrant(itemRead) !== grant
      )
        throw new HostRevokedError();
    };
    try {
      const context: HostRequestContext = Object.create(guard, {
        assertCurrent: { value: assertCurrent },
        sessionProtocol: { value: 3, enumerable: true },
      });
      assertCurrent();
      const reply = await handler.run(context, params as RpcRequest["params"]);
      assertCurrent();
      return await use(reply, assertCurrent, connection.authority);
    } finally {
      guard.release?.();
      connection.compatibilityReads.delete(request);
    }
  }

  sessionV2VisibilityRevision() {
    return this.sessions.sessionV2VisibilityRevision();
  }

  allowsSessionV2Read(sessionId: string, windowId: number) {
    return this.sessions.allowsSessionV2Read(sessionId, windowId);
  }

  /** A trusted Host handler reserves a one-shot write for its bound document.
   * The storage thread acquires it inside the transaction, after lock acquisition. */
  reserveDocumentCommit(identity: DesktopHostIdentity, guard?: HostRequestContext, abort?: () => void) {
    const conn = this.windows.get(identity.webContentsId);
    const bound = conn?.authority.identity;
    if (
      !conn ||
      !bound ||
      bound.frameToken !== identity.frameToken ||
      bound.frameGeneration !== identity.frameGeneration ||
      conn.commits.size >= 128
    )
      throw new HostRevokedError();
    const permit = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    guard?.assertCurrent();
    conn.commits.set(permit, { guard, abort });
    return { permit, release: () => conn.commits.delete(permit) };
  }

  allows(sessionId: string, owner: number): boolean {
    return this.sessions.allows(sessionId, owner);
  }

  /**
   * Who may answer a Session's pending requests: its owner; without one (a
   * background result woke it), the windows whose live view of it is proved.
   */
  answers(sessionId: string, windowId: number): boolean {
    if (!this.sessions.viewersDecide(sessionId)) return this.allows(sessionId, windowId);
    return this.windows.get(windowId)?.live?.viewing(sessionId) === true;
  }

  /** The owner's window receives the request itself; other answerers read their list again. */
  approvalRequested(sessionId: string): void {
    // A window that cannot answer still lists the Session as waiting.
    for (const connection of this.windows.values()) connection.directory?.invalidate();
    if (!this.sessions.viewersDecide(sessionId)) return;
    for (const id of this.windows.keys())
      if (this.answers(sessionId, id))
        this.notifyWindow(id, "agent/approvalsChanged", { requested: true });
  }

  /** Who may answer changed. The notice names nothing: each window reads its own list. */
  private answerersChanged(sessionId: string, windows: Iterable<number> = this.windows.keys()) {
    if (!this.waiting?.(sessionId)) return;
    for (const id of [...windows])
      this.notifyWindow(id, "agent/approvalsChanged", { requested: false });
  }
  async runWorkbenchTerminal(
    call: import("../../shared/pty.js").NativeTerminalCommand,
    signal: AbortSignal,
  ) {
    if (!isTerminalCommand(call.method)) throw new InvalidParams();
    return this.invokeWorkbench(call.caller, call.params, call.method, signal);
  }
  async readWorkbenchOutput(
    identity: DesktopHostIdentity,
    params: Record<string, unknown>,
    method = "agent/subscribe",
  ): Promise<unknown> {
    if (method !== "agent/subscribe" && !isDesktopAgentMethod(method)) throw new InvalidParams();
    return this.invokeWorkbench(identity, params, method);
  }
  private async invokeWorkbench(
    identity: DesktopHostIdentity,
    params: Record<string, unknown>,
    method: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const connection = this.windows.get(identity.webContentsId);
    const bound = connection?.authority.identity;
    const handler = this.methods.get(method);
    if (
      !connection ||
      bound?.frameToken !== identity.frameToken ||
      bound.frameGeneration !== identity.frameGeneration ||
      !handler
    )
      throw new HostRevokedError();
    const sessionId = handler.sessionId?.(params);
    if (!sessionId && !handler.admission && !isTerminalCommand(method)) throw new InvalidParams();
    if (atRequestLimit(connection, method, "workbench"))
      throw new Error(DESKTOP_HOST_REQUEST_LIMIT_MESSAGE);
    const guard = sessionId
      ? connection.authority.captureHistoryRead(
          sessionId,
          handler.admission === true ? "admission" : handler.admission || handler.historyRead,
        )
      : connection.authority.capture();
    const request = { method, startedAt: performance.now() };
    connection.compatibilityReads.add(request);
    try {
      const context = signal
        ? {
            ...guard,
            assertCurrent: () => {
              signal.throwIfAborted();
              guard.assertCurrent();
            },
          }
        : guard;
      context.assertCurrent();
      const result = await handler.run(context, params);
      context.assertCurrent();
      return result;
    } finally {
      guard.release?.();
      connection.compatibilityReads.delete(request);
    }
  }

  setOwner(sessionId: string, owner: number | null, externalRelease = false): void {
    if (owner !== null && owner !== this.sessions.owner(sessionId))
      this.revokeMobileRuns(sessionId);
    this.sessions.setOwner(sessionId, owner, externalRelease);
    this.notifySessionV2Revocation(sessionId);
    this.rejectRevoked(externalRelease ? "external_released" : "session_changed");
    this.answerersChanged(sessionId);
  }

  setStreamView(sessionId: string, enabled: boolean): void {
    this.sessions.setStreamView(sessionId, enabled);
    this.notifySessionV2Revocation(sessionId);
    this.rejectRevoked();
    this.answerersChanged(sessionId);
  }

  setDeleting(sessionId: string, deleting: boolean): void {
    if (deleting) this.revokeMobileRuns(sessionId);
    this.sessions.setDeleting(sessionId, deleting);
    if (deleting) this.sessionV2?.liveSource?.revoke(sessionId);
    this.notifySessionV2Revocation(sessionId);
    this.rejectRevoked(deleting ? "session_deleting" : "session_changed");
    this.answerersChanged(sessionId);
  }

  sessionV2WorkspaceChanged(sessionId?: string) {
    this.sessions.sessionV2WorkspaceChanged(sessionId);
    this.sessionV2?.liveSource?.revoke(sessionId);
    this.notifySessionV2Revocation(sessionId, true);
    this.rejectRevoked();
  }

  notifySessionV2Revocation(sessionId?: string, workspaceChanged = false) {
    for (const [id, connection] of this.windows) {
      connection.directory?.invalidate();
      if (!sessionId || workspaceChanged || !this.sessions.allowsSessionV2Read(sessionId, id))
        connection.live?.revoke(sessionId);
      const seen = connection.sessionV2Sessions;
      if (!seen?.size) continue;
      if (sessionId !== undefined) {
        if (!workspaceChanged && this.sessions.allowsSessionV2Read(sessionId, id)) continue;
        if (!seen.delete(sessionId)) continue;
      } else seen.clear();
      try {
        connection.port.postMessage({
          jsonrpc: "2.0",
          method: "session-v2/accessRevoked",
          params: sessionId === undefined ? {} : { sessionId },
        });
      } catch {
        this.detach(connection);
      }
    }
  }

  async notifyQuickChatApproval(
    sessionId: string,
    method: "agent/approvalRequest" | "agent/approvalResolved",
    params: Record<string, unknown>,
    relevant: () => boolean,
    undelivered?: () => void,
  ): Promise<void> {
    const sessions = this.sessionV2;
    if (!sessions?.withQuickChatAccess) {
      if (relevant()) undelivered?.();
      return;
    }
    let delivered = false;
    await Promise.all(
      [...this.windows].map(async ([id, connection]) => {
        if (!connection.initialized) return;
        try {
          const ctx = connection.authority.capture();
          if (!sessions.hasQuickChatView?.(ctx, sessionId)) return;
          await sessions.withQuickChatAccess!(ctx, sessionId, async (_cwd, current) => {
            current();
            if (relevant() && this.windows.get(id) === connection) {
              this.notifyWindow(id, method, params);
              // A failed post detaches the window synchronously.
              if (this.windows.get(id) === connection) delivered = true;
            }
          });
        } catch {
          // A revoked document or mount no longer receives the prompt.
        }
      }),
    );
    if (!delivered && relevant()) undelivered?.();
  }

  notifyWindow(id: number, method: string, params: Record<string, unknown>): void {
    const connection = this.windows.get(id);
    if (!connection?.initialized) return;
    try {
      connection.port.postMessage({ jsonrpc: "2.0", method, params });
    } catch {
      this.detach(connection);
    }
  }

  /** A phone run has no window owner. Its committed frames can reach initialized
   * workbenches without granting them any session read or command authority. */
  notifySession(sessionId: string, method: string, params: Record<string, unknown>): void {
    this.pushSession(sessionId, method, params, false);
  }

  private pushSession(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
    mobile: boolean,
  ): void {
    for (const connection of this.windows.values()) {
      connection.directory?.invalidate();
      if (!connection.initialized) continue;
      try {
        if (method === "agent/streamEvent" && connection.live?.has(sessionId)) continue;
        const stream = method === "agent/streamEvent" ? connection.stream : undefined;
        if (method === "agent/streamEvent" && mobile && this.sessions.isUnowned(sessionId))
          connection.authority.capture();
        else if (method === "agent/streamEvent") connection.authority.assertStreamAccess(sessionId);
        else connection.authority.capture(sessionId);
        if (stream && connection.live?.watching && stream.unacked >= MAX_UNACKED_STREAM_FRAMES)
          stream.skipped ??= new Set();
        if (stream?.skipped) {
          stream.skipped.add(sessionId);
          continue;
        }
        connection.port.postMessage({ jsonrpc: "2.0", method, params });
        if (stream && ++stream.unacked > MAX_UNACKED_STREAM_FRAMES) stream.skipped = new Set();
      } catch (error) {
        if (!(error instanceof HostRevokedError)) this.detach(connection);
      }
    }
  }

  private detach(connection: Connection, reason: DesktopHostRevocation = "port_failed"): void {
    const id = connection.authority.identity.webContentsId;
    if (this.windows.get(id) !== connection) return;
    this.windows.delete(id);
    connection.directory?.close();
    connection.live?.close();
    connection.authority.revoke();
    this.changed?.();
    for (const [permit, lease] of connection.commits) {
      Atomics.compareExchange(permit, 0, 0, -1);
      lease.abort?.();
    }
    connection.commits.clear();
    try {
      for (const [id, request] of connection.pending)
        sendRevoked(connection, id, request, reason, "port_detached");
    } catch {
      // The peer may already have closed this port.
    } finally {
      for (const { guard } of connection.pending.values()) guard.release?.();
      connection.pending.clear();
      connection.port.close();
    }
  }

  /** `change`: what just happened to a Session, for the requests it ended. */
  private rejectRevoked(change: DesktopHostRevocation = "session_changed"): void {
    this.changed?.();
    for (const connection of this.windows.values()) {
      for (const [permit, { guard, abort }] of connection.commits) {
        try {
          guard?.assertCurrent();
        } catch {
          Atomics.compareExchange(permit, 0, 0, -1);
          connection.commits.delete(permit);
          abort?.();
        }
      }
      for (const [id, request] of connection.pending) {
        const { guard } = request;
        try {
          guard.assertCurrent();
        } catch (error) {
          const reason = error instanceof HostRevokedError ? error.reason : change;
          connection.pending.delete(id);
          guard.release?.();
          try {
            sendRevoked(
              connection,
              id,
              request,
              reason === "session_changed" ? change : reason,
              "port",
            );
          } catch {
            this.detach(connection);
          }
        }
      }
    }
  }

  /** A lagging window that has drained everything sent resyncs what it missed. */
  private streamAck(connection: Connection, params: unknown): void {
    const stream = connection.stream;
    const received = record(params) ? params.received : undefined;
    if (!stream || typeof received !== "number" || !Number.isSafeInteger(received) || received < 0)
      return;
    stream.unacked = Math.max(0, stream.unacked - received);
    if (!stream.skipped || stream.unacked > 0) return;
    const sessionIds = [...stream.skipped];
    stream.skipped = undefined;
    try {
      connection.port.postMessage({
        jsonrpc: "2.0",
        method: "host/streamResync",
        params: { sessionIds },
      });
      // Both streams share one port. Its single resync also retires directory
      // watches so a queued retry cannot invalidate their replacements.
      connection.directory?.close();
      connection.live?.close();
    } catch {
      this.detach(connection);
    }
  }

  private sendNotice(
    connection: Connection,
    notice: { method: string; params: Record<string, unknown> },
  ) {
    const stream = connection.stream;
    const resync = notice.method === "host/streamResync";
    const count = stream?.unacked ?? connection.unpaid ?? 0;
    if (
      stream?.skipped ||
      (!resync && count >= MAX_UNACKED_STREAM_FRAMES) ||
      (resync && stream && count)
    )
      return false;
    const packet = { jsonrpc: "2.0", ...notice };
    if (Buffer.byteLength(JSON.stringify(packet)) > 1024 * 1024) return false;
    connection.port.postMessage(packet);
    if (resync) {
      connection.unpaid = 0;
      connection.live?.close();
    } else if (stream) stream.unacked++;
    else connection.unpaid = count + 1;
    return true;
  }

  private async receive(connection: Connection, raw: unknown): Promise<void> {
    const { port, pending, authority } = connection;
    if (this.windows.get(authority.identity.webContentsId) !== connection) return;
    if (!isRpcRequest(raw)) {
      if (record(raw) && !Object.hasOwn(raw, "id") && typeof raw.method === "string") {
        if (raw.method === "host/streamAck") this.streamAck(connection, raw.params);
        return;
      }
      const id = record(raw) ? raw.id : undefined;
      sendError(
        port,
        typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id)) ? id : null,
        -32600,
        "Invalid request",
      );
      return;
    }
    const { id, method, params } = raw;
    if (pending.has(id)) {
      this.detach(connection, "protocol_violation");
      return;
    }
    const sessionInitialize =
      method === "initialize" && params && Object.hasOwn(params, "sessionVersions");
    if (method === "initialize" && !sessionInitialize) {
      if (!Array.isArray(params?.protocolVersions) || !params.protocolVersions.includes("2.0")) {
        sendError(port, id, -32602, "Desktop Host requires protocol 2.0");
        return;
      }
      connection.initialized = true;
      if (params?.streamAck === true) connection.stream ??= { unacked: 0 };
      port.postMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2.0",
          contracts: CONTRACTS,
          host: { kind: "electron", version: this.version },
          methods: [...this.methods.keys()],
        },
      });
      return;
    }
    const sessionRequest = this.sessionV2 !== undefined && isSessionMethod(method);
    const { session } = connection;
    if (!sessionInitialize && !(sessionRequest ? session.version : connection.initialized)) {
      const protocol = sessionRequest ? "session protocol" : "Desktop Host port";
      sendError(port, id, -32600, `Initialize the ${protocol} first`);
      return;
    }
    let handler: DesktopHostMethod | undefined;
    let liveReply: Extract<LiveAnswer, { result: unknown }> | undefined;
    // A Desktop-only history read rides this port's latest v3 Item grant.
    let itemGrant: symbol | undefined;
    if (sessionInitialize) handler = this.sessionV2?.initialize;
    else if (!sessionRequest) {
      handler = this.methods.get(method);
      if (
        handler?.historyRead === "session-v2" ||
        (method === "agent/forkSession" &&
          (params?.mode === "selection" || params?.mode === "summary"))
      ) {
        itemGrant = session.version === 3 ? session.readGrant(itemRead) : undefined;
        if (!itemGrant) handler = undefined;
      }
    } else if (session.methodAvailable(method)) {
      if (isSessionSubscriptionMethod(method) && connection.live) {
        handler = {
          run: async () => {
            const answer = await connection.live!.request(method, params);
            if ("error" in answer) throw new WorkerCommandError(answer.error);
            liveReply = answer;
            return answer.result;
          },
        };
      } else if (
        session.version === 3 &&
        (method === directoryMethods.subscribe || method === directoryMethods.unsubscribe)
      ) {
        if (connection.directory)
          handler = { run: () => connection.directory!.handle(method, params) };
      } else if (session.version === 3 && Object.values(directoryMethods).some((m) => m === method))
        handler = this.sessionV2?.directoryReads?.get(method);
      else handler = this.runtime.method(method) ?? this.sessionV2?.reads.get(method);
    }
    if (!handler) {
      sendError(port, id, -32601, "Method not found");
      return;
    }
    const history =
      sessionRequest && isSessionHistoryReadMethod(method)
        ? sessionHistoryResponseBudget(method, params, id)
        : undefined;
    if (history && !history.errorFits) {
      sendError(port, null, -32600, "Invalid request");
      return;
    }
    if (atRequestLimit(connection, method, "port")) {
      sendError(port, id, DesktopHostErrors.requestLimit, DESKTOP_HOST_REQUEST_LIMIT_MESSAGE);
      return;
    }
    let guard: HostRequestContext | undefined;
    let requested: string | undefined;
    // Only the agent commands report where a failure happened. Session v2
    // input has its own durable receipt and keeps its replies unchanged.
    const delivery: CommandDelivery | undefined =
      handler.admission === true && isDesktopAgentMethod(method) ? { sent: false } : undefined;
    try {
      const sessionId = handler.sessionId?.(params) ?? handler.optionalSessionId?.(params);
      if (
        handler.sessionId &&
        !(handler.admission && sessionId === undefined) &&
        (typeof sessionId !== "string" || !sessionId)
      )
        throw new InvalidParams();
      requested = sessionId;
      // A reserved start or a native turn may replace the same window's previous
      // external runtime. Only such submissions can cross its single
      // Main-attributed release; an input for the released runtime cannot.
      const replacing = method === "session-v2/sessions/submitInput" &&
        (params?.channel === "native" || (params?.channel === "work" && !!params.input) ||
          (params?.channel === "external" && !!(params.input as { startup?: unknown })?.startup));
      // A window watching another producer has read access only. Decide
      // before admission, never reinterpret a failed dispatch as unsent.
      const spectator = sessionId && this.runtime.isTurnControl(method, params) &&
        !this.sessions.allows(sessionId, authority.identity.webContentsId);
      // A shared view can arrange a draft or offer it to the current turn.
      // Taking it for a new submission requires that window's admission.
      const queueAction = method === directoryMethods.queue
        ? params?.action as { kind?: string; mode?: string } : undefined;
      const claiming = queueAction?.kind === "claim" && queueAction.mode === "send";
      guard = spectator
        ? { ...authority.captureHistoryRead(sessionId, "session-v2"), readOnlyTurn: true }
        : (handler.historyRead || handler.admission) && sessionId
          ? authority.captureHistoryRead(
              sessionId,
              replacing ? "external-lifecycle" :
                handler.admission === true || claiming ? "admission" : handler.admission || handler.historyRead,
            )
          : authority.capture(sessionId);
      pending.set(id, { guard, method, startedAt: performance.now(), delivery, sessionId });
      const context: HostRequestContext = delivery
        ? Object.create(guard, {
            markSent: {
              value: () => {
                delivery.sent = true;
              },
            },
          })
        : guard;
      if (history)
        Object.defineProperty(context, "historyEnvelopeBytes", { value: history.envelopeBytes });
      if ((sessionRequest || itemGrant) && session.version)
        Object.defineProperty(context, "sessionProtocol", {
          value: session.version,
          enumerable: true,
        });
      const finish = sessionInitialize ? session.begin(params) : undefined;
      const grant = sessionRequest ? session.readGrant(method) : undefined;
      const version = session.version;
      const watched = itemGrant
        ? { method: itemRead, grant: itemGrant }
        : grant && this.sessionV2?.directoryReads?.has(method)
          ? { method, grant }
          : undefined;
      const requestContext = watched
        ? Object.create(context, {
            assertCurrent: {
              value: () => {
                context.assertCurrent();
                if (session.readGrant(watched.method) !== watched.grant)
                  throw new HostRevokedError();
              },
            },
          })
        : context;
      const delivered = method === directoryMethods.list && version === 3
        ? connection.directory?.captureList()
        : undefined;
      const result = await handler.run(requestContext, params);
      guard.assertCurrent();
      if (itemGrant) requestContext.assertCurrent();
      if (finish) {
        if (!finish(result)) {
          sendError(port, id, -32600, "Session initialization superseded");
          return;
        }
        connection.live?.close();
        connection.live = undefined;
        const source = this.sessionV2?.liveSource;
        const liveGrant = session.readGrant("session-v2/sessions/subscribe");
        if (source && liveGrant && this.sessionV2?.desktopLiveRead) {
          const current = () =>
            this.windows.get(authority.identity.webContentsId) === connection &&
            session.readGrant("session-v2/sessions/subscribe") === liveGrant;
          connection.live = new SessionLiveConnection({
            source,
            current,
            hostId: (result as { hostId: string }).hostId,
            read: (params, refresh) =>
              this.sessionV2!.desktopLiveRead!(authority.capture(), params, refresh),
            send: (notice) => this.sendNotice(connection, notice),
            viewChanged: (id) => {
              if (this.windows.get(authority.identity.webContentsId) === connection)
                this.answerersChanged(id, [authority.identity.webContentsId]);
            },
            resync: () => {
              if (!current()) return;
              connection.live?.close();
              connection.directory?.close();
              const stream = connection.stream;
              if (stream && stream.unacked) {
                stream.skipped ??= new Set();
                return;
              }
              this.sendNotice(connection, {
                method: "host/streamResync",
                params: { sessionIds: [] },
              });
            },
          });
        }
        if (!session.readGrant(directoryMethods.subscribe)) {
          connection.directory?.close();
          connection.directory = undefined;
        } else if (this.sessionV2?.desktopSnapshot && !connection.directory) {
          connection.directory = new SessionDirectorySubscriptions({
            hostId: (result as { hostId: string }).hostId,
            snapshot: (project) => this.sessionV2!.desktopSnapshot!(authority.capture(), project),
            current: () => this.windows.get(authority.identity.webContentsId) === connection &&
              !!session.readGrant(directoryMethods.subscribe),
            send: (notice) => this.sendNotice(connection, notice),
          });
        }
        this.rejectRevoked();
      } else if (sessionRequest && (version !== session.version || !session.acceptsResult(method, result, grant))) {
        sendError(port, id, -32601, "Method not found");
        return;
      }
      if (
        history &&
        (method === "session-v2/sessions/open"
          ? !fitsSessionOpen(params, result, history.envelopeBytes)
          : method === "session-v2/sessions/changes"
            ? !fitsSessionChanges(params, result, history.envelopeBytes)
            : !history.fitsResult(result))
      ) {
        sendError(port, id, sessionHistorySizeError.code, sessionHistorySizeError.message);
        return;
      }
      if (history) this.sessionV2?.checkDelivery?.(result);
      liveReply?.assertCurrent();
      port.postMessage({ jsonrpc: "2.0", id, result });
      liveReply?.delivered();
      liveReply = undefined;
      delivered?.(result as Parameters<SessionDirectorySubscriptions["listed"]>[0]);
      if (sessionId && history) {
        const seen = (connection.sessionV2Sessions ??= new Set());
        seen.delete(sessionId);
        seen.add(sessionId);
        if (seen.size > 128) seen.delete(seen.values().next().value!);
      }
    } catch (error) {
      // Revocation already delivered the error, and the peer may have reused
      // this id for a new request while the old handler finished its awaits.
      if (guard && pending.get(id)?.guard !== guard) return;
      const request = { method, sessionId: requested, delivery };
      if (error instanceof HostRevokedError)
        sendRevoked(connection, id, request, error.reason, "port_refused", error.message);
      else if (error instanceof DirectoryError && error.code === DesktopHostErrors.revoked)
        sendRevoked(
          connection,
          id,
          { method, sessionId: requested },
          "access_denied",
          "port_refused",
          error.message,
        );
      else if (error instanceof DirectoryError) sendError(port, id, error.code, error.message);
      else if (error instanceof WorkerCommandError) {
        if (error.rpcError.code === DesktopHostErrors.revoked)
          logRevocation({
            source: "port_refused",
            method,
            reason: "access_denied",
            requestId: id,
            sessionId: requested,
            identity: authority.identity,
          });
        port.postMessage({ jsonrpc: "2.0", id, error: error.rpcError });
      }
      else if (error instanceof InvalidParams)
        sendError(port, id, -32602, error.message || "Invalid params");
      else sendError(port, id, -32603, "Desktop Host request failed", delivery);
    } finally {
      liveReply?.cancel();
      guard?.release?.();
      if (guard && pending.get(id)?.guard === guard) pending.delete(id);
    }
  }
}
