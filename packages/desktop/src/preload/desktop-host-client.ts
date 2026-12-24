import { withCurrentProjection } from "../shared/current-projection.js";
import { targetsQuickChat } from "../shared/desktop-agent-methods.js";
import {
  desktopSessionAttachmentMethod,
  type DesktopSessionBridge,
  type WorkInputResult,
  type DesktopSessionEvent,
} from "../shared/session-transport.js";
import type { Notice } from "@cjhyy/code-shell-session-client";
import { DesktopSessionPort, SessionInputScopes } from "./session-port.js";
import { SessionInputNotSent } from "./session-input-delivery.js";
import { isDesktopSessionId } from "../shared/disk-session-query.js";
import {
  sessionV3,
  unassignedSessionProject,
  isSessionHistoryReadMethod,
  sessionHistoryPageBytes,
  type SessionHistoryReadMethod,
  type SessionSubscriptionMethod,
  type SessionV3Params,
  type SessionV3Result,
  sessionV3Notifications,
  type SessionV3Notification,
  type SessionV3NotificationName,
} from "@cjhyy/code-shell-core/session-v2";
import {
  memorySessionInputAttempts,
  type SessionInputAttempts,
} from "./session-input-attempts";
import { workbenchEditLabel, type WorkbenchEdits, type WorkbenchEdit } from "../shared/workbench-edits.js";
import type { ShellBusinessOperations } from "../shared/shell-business-contracts";
import type { ExternalWorkbenchMethod } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import type { TerminalCommands, TerminalEvents } from "../shared/pty.js";
import type { DesktopAgentMethod } from "../shared/desktop-agent-methods";
import {
  agentDeliveryMessage,
  SESSION_INPUT_PORT_CHANGED,
  sessionInputAwaitingConfirmation,
} from "../shared/agent-delivery.js";
import {
  DesktopHostErrors,
  isRpcResponse,
  type DesktopHostDelivery,
  type RpcRequest,
  type RpcResponse,
} from "../shared/desktop-host-protocol";
import type { DesktopBusinessReads } from "../shared/desktop-business-contracts";
import type { TaskInboxApi, TaskInboxQuery } from "./task-inbox-api";
import { normalizeStreamEnvelope } from "../shared/stream-envelope";
import type { SessionSnapshot, StreamEventEnvelope } from "./session-stream-types";
import type { ApprovalRequestEnvelope, ApprovalResolvedEnvelope } from "./types";

import type {
  DesktopHostStatus,
  LocalLinkProviderView,
  RpcResponse as AgentResponse,
} from "./types";

type QuickChatApprovalListener = (
  ...args:
    | ["agent/approvalRequest", ApprovalRequestEnvelope]
    | ["agent/approvalResolved", ApprovalResolvedEnvelope]
) => void;

type OfflineStatus = Extract<DesktopHostStatus, "reconnecting" | "unavailable">;
type Listener = (status: DesktopHostStatus) => void;

const providerMethod = "links/listLocalProviders";
const replyDeadlineMs = 15_000;
// Leave room in the shared 128-slot Host window for interactive commands,
// stream handoffs and workbench IPC. Bulk reads wait in their originating preload.
const concurrentReads = 32;
// Network-backed discoveries have their own protocol or provider deadline.
const serviceDeadlines: ReadonlySet<keyof DesktopBusinessReads> = new Set([
  "ccRoom/sessions",
  "models/provider",
  "models/meta",
  "skills/checkUpdate",
  "review/independent",
  "review/independentRecheck",
]);

// These domains keep their original IPC handlers available for rollback.
export const desktopHostRoutes: Record<
  | "localLinkProviders"
  | "taskInbox"
  | "agentStream"
  | "configuration"
  | "agentCommands",
  "host" | "ipc"
> = {
  localLinkProviders: "host",
  taskInbox: "host",
  configuration: "host",
  agentStream: "host",
  agentCommands: "host",
};

type PendingReply = {
  method: string;
  startedAt: number;
  resolve: (value: RpcResponse) => void;
  reject: (error: Error) => void;
  timeout?: ReturnType<typeof setTimeout>;
};

function rpcError(code: number, message: string): Error {
  // contextBridge preserves the message even when a custom Error property is lost.
  return Object.assign(new Error(`${message} (${code})`), { code });
}

/** The caller sees which side of the post a failed agent command ended on. */
function agentDeliveryError(
  method: string,
  cause: { code?: unknown; message?: unknown },
  delivery: DesktopHostDelivery,
): Error {
  const code = typeof cause.code === "number" ? cause.code : DesktopHostErrors.reconnecting;
  // rpcError appends "(code)"; keep one copy of it.
  const detail = String(cause.message ?? "").replace(/ \(-?\d+\)$/, "");
  // The window reads this text back: see shared/agent-delivery.
  const message = agentDeliveryMessage(method, delivery, detail);
  return Object.assign(rpcError(code, message), { data: { delivery } });
}

function supportsProviderCatalog(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  const capabilities = result as Record<string, unknown>;
  const host = capabilities.host;
  return (
    capabilities.protocolVersion === "2.0" &&
    typeof host === "object" &&
    host !== null &&
    "kind" in host &&
    host.kind === "electron" &&
    "version" in host &&
    typeof host.version === "string" &&
    Array.isArray(capabilities.methods) &&
    capabilities.methods.includes(providerMethod)
  );
}

type DirectoryMethod = "session-v2/session/upserted" | "session-v2/session/removed";
type DirectoryNotice = {
  [K in DirectoryMethod]: { method: K; params: SessionV3Notification<K> };
}[DirectoryMethod];
type LiveNotice = {
  [K in Exclude<SessionV3NotificationName, DirectoryMethod>]: {
    method: K;
    params: SessionV3Notification<K>;
  };
}[Exclude<SessionV3NotificationName, DirectoryMethod>];
type LiveListener = (notice: LiveNotice) => void;
type DirectoryListener = (notice: DirectoryNotice) => void;

// The instance and its MessagePort live exclusively in the isolated preload world.
export class DesktopHostClient {
  private port?: MessagePort;
  private frameGeneration?: number;
  private readerBound = false;
  private deniedSessions = new Set<string>();
  private sessionsRevoked = false;
  private sessionPort?: DesktopSessionPort;
  private sessionReceiver?: (event: DesktopSessionEvent) => void;
  readonly sessionV3: DesktopSessionBridge = {
    unassignedProject: unassignedSessionProject,
    createDraftId: (projectId) => {
      if (!this.sessionPort || !this.sessionReceiver || !this.methods.has("agent/run"))
        throw new Error("Native Session creation unavailable");
      return this.sessionPort.createDraftId(projectId);
    },
    discardDraft: async (sessionId) => {
      if (!this.sessionPort || !this.sessionReceiver) throw new Error("Session draft unavailable");
      await this.sessionPort.discardDraft(sessionId);
    },
    listProject: async (projectId, limit) => this.sessionPort?.listProject(projectId, limit),
    listen: (receive) => this.listenSessions(receive),
  };
  private readonly methods = new Set<string>();
  private readonly negotiatedMethods = new Set<string>();
  private quickChatApproval?: QuickChatApprovalListener;

  onQuickChatApproval(listener: QuickChatApprovalListener) {
    this.quickChatApproval = listener;
  }

  private readonly approvalChanges = new Set<(change: { requested: boolean }) => void>();
  /** Which requests this window may answer changed; its list must be read again. */
  onApprovalsChanged(listener: (change: { requested: boolean }) => void): () => void {
    this.approvalChanges.add(listener);
    return () => {
      this.approvalChanges.delete(listener);
    };
  }

  private approvalRead = 0;
  private approvals?: { epoch: string; stateVersion: number; pending: ApprovalRequestEnvelope[] };
  private readonly terminalData = new Set<(message: TerminalEvents["pty/data"]) => void>();
  private readonly terminalCatalog = new Set<() => void>();
  private readonly terminalViewers = new Set<
    (message: TerminalEvents["pty/remoteViewers"]) => void
  >();
  private readonly terminals = new Map<string, { live: boolean; pending: number }>();
  private readonly terminalExit = new Set<(message: TerminalEvents["pty/exit"]) => void>();
  private readonly liveListeners = new Set<LiveListener>();
  private readonly directoryListeners = new Set<DirectoryListener>();
  private readonly streams = new Set<(envelope: StreamEventEnvelope) => void>();
  private readonly resyncs = new Set<(sessionIds: string[]) => void>();
  /** Output frames received but not yet acknowledged to the Host. */
  private streamReceived = 0;
  private streamAckTimer?: ReturnType<typeof setTimeout>;
  private status: DesktopHostStatus = "connecting";
  private readonly listeners = new Set<Listener>();
  private readonly pending = new Map<number, PendingReply>();
  private activeReads = 0;
  private nextQueueLogAt = 0;
  private readonly waitingReads: Array<{
    resolve: () => void;
    reject: (reason: Error) => void;
  }> = [];
  private nextId = 0;
  private initialPort?: Promise<MessagePort | undefined>;
  private finishStartup?: (port?: MessagePort) => void;
  private readonly startupTimeout: ReturnType<typeof setTimeout>;

  constructor(
    private readonly timeoutMs = replyDeadlineMs,
    private readonly logQueue?: (data: Record<string, unknown>) => void,
    private readonly sessionInputs: SessionInputAttempts = memorySessionInputAttempts(),
  ) {
    this.initialPort = new Promise((resolve) => {
      this.finishStartup = resolve;
    });
    this.startupTimeout = setTimeout(() => this.disconnect("unavailable"), timeoutMs);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.status);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async attach(port: MessagePort, frameGeneration?: number): Promise<void> {
    if (this.port === port) return;
    if (
      frameGeneration !== undefined &&
      this.frameGeneration !== undefined &&
      frameGeneration < this.frameGeneration
    ) {
      port.close();
      return;
    }
    if (this.port) this.disconnect("reconnecting", DesktopHostErrors.revoked);
    else if (this.status === "unavailable") this.publish("reconnecting");
    this.frameGeneration = frameGeneration;
    this.port = port;
    this.deniedSessions = new Set();
    this.sessionsRevoked = false;
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (this.port !== port) return;
      if (
        data &&
        typeof data === "object" &&
        "jsonrpc" in data &&
        data.jsonrpc === "2.0" &&
        !("id" in data) &&
        "method" in data &&
        data.method === "session-v2/accessRevoked" &&
        "params" in data &&
        data.params &&
        typeof data.params === "object" &&
        !Array.isArray(data.params) &&
        Object.keys(data.params).every((key) => key === "sessionId")
      ) {
        const { sessionId } = data.params as { sessionId?: unknown };
        if (sessionId === undefined || isDesktopSessionId(sessionId)) {
          if (sessionId === undefined) this.sessionsRevoked = true;
          else this.deniedSessions.add(sessionId);
          this.sessionPort?.revoke(sessionId);
          this.sessionReceiver?.(
            sessionId === undefined
              ? { type: "unbound" }
              : {
                  type: "notice",
                  notice: { method: "session-v2/accessRevoked", params: { sessionId } },
                },
          );
        }
        return;
      }
      if (
        this.status === "ready" &&
        this.methods.has("pty/remoteList") &&
        data &&
        typeof data === "object" &&
        "jsonrpc" in data &&
        data.jsonrpc === "2.0" &&
        !("id" in data) &&
        "method" in data &&
        data.method === "pty/remoteCatalogChanged"
      ) {
        for (const cb of this.terminalCatalog) cb();
        return;
      }
      if (
        this.status === "ready" &&
        this.methods.has("pty/start") &&
        data &&
        typeof data === "object" &&
        "jsonrpc" in data &&
        data.jsonrpc === "2.0" &&
        !("id" in data) &&
        "method" in data &&
        "params" in data &&
        data.params &&
        typeof data.params === "object" &&
        "sessionId" in data.params &&
        typeof data.params.sessionId === "string"
      ) {
        const p = data.params;
        if (data.method === "pty/data" && "data" in p && typeof p.data === "string") {
          for (const cb of this.terminalData)
            cb({
              sessionId: data.params.sessionId,
              data: p.data,
              ...("replay" in p && p.replay === true ? { replay: true } : {}),
            });
          return;
        }
        if (
          data.method === "pty/remoteViewers" &&
          "count" in p &&
          typeof p.count === "number" &&
          Number.isSafeInteger(p.count) &&
          p.count >= 0
        ) {
          for (const cb of this.terminalViewers)
            cb({ sessionId: data.params.sessionId, count: p.count });
          return;
        }
        if (data.method === "pty/exit" && "exitCode" in p && typeof p.exitCode === "number") {
          this.terminals.delete(data.params.sessionId);
          for (const cb of this.terminalExit)
            cb({
              sessionId: data.params.sessionId,
              exitCode: p.exitCode,
              ...("signal" in p && typeof p.signal === "number" && { signal: p.signal }),
            });
          return;
        }
      }
      if (
        this.status === "ready" &&
        this.methods.has("agent/pendingApprovals") &&
        data &&
        typeof data === "object" &&
        "jsonrpc" in data &&
        data.jsonrpc === "2.0" &&
        !("id" in data) &&
        "method" in data &&
        (data.method === "agent/approvalRequest" || data.method === "agent/approvalResolved") &&
        "params" in data &&
        data.params &&
        typeof data.params === "object"
      ) {
        const params = data.params as Partial<ApprovalRequestEnvelope>;
        if (
          !isDesktopSessionId(params.sessionId) ||
          !params.sessionId.startsWith("qchat-host-") ||
          typeof params.requestId !== "string" ||
          !params.requestId
        )
          return;
        if (data.method === "agent/approvalResolved")
          this.quickChatApproval?.(data.method, params as ApprovalResolvedEnvelope);
        else if (params.request)
          this.quickChatApproval?.(data.method, params as ApprovalRequestEnvelope);
        return;
      }
      if (
        this.status === "ready" &&
        this.methods.has("agent/pendingApprovals") &&
        data &&
        typeof data === "object" &&
        !("id" in data) &&
        "method" in data &&
        data.method === "agent/approvalsChanged"
      ) {
        const params = "params" in data ? (data.params as { requested?: unknown } | null) : null;
        for (const listener of this.approvalChanges)
          listener({ requested: params?.requested === true });
        return;
      }
      if (
        this.status === "ready" &&
        this.sessionPort &&
        data &&
        typeof data === "object" &&
        "jsonrpc" in data &&
        data.jsonrpc === "2.0" &&
        !("id" in data) &&
        "method" in data &&
        data.method === "host/workSessionRegistered" &&
        "params" in data &&
        data.params &&
        typeof data.params === "object" &&
        "sessionId" in data.params &&
        isDesktopSessionId(data.params.sessionId)
      ) {
        this.sessionReceiver?.({ type: "registered", sessionId: data.params.sessionId });
        return;
      }
      if (
        this.status === "ready" &&
        data &&
        typeof data === "object" &&
        "jsonrpc" in data &&
        data.jsonrpc === "2.0" &&
        !("id" in data) &&
        "method" in data &&
        ((data.method === "agent/streamEvent" && this.methods.has("agent/subscribe")) ||
          (typeof data.method === "string" &&
            Object.hasOwn(sessionV3Notifications, data.method))) &&
        "params" in data
      ) {
        this.acknowledgeStream(port);
        if (data.method !== "agent/streamEvent") {
          const method = data.method as SessionV3NotificationName;
          const parsed = sessionV3Notifications[method].safeParse(data.params);
          if (parsed.success) {
            const epoch = "epoch" in data ? data.epoch : undefined;
            if (epoch !== undefined && (typeof epoch !== "string" || !epoch || epoch.length > 256))
              return;
            const event = { method, params: parsed.data, ...(epoch && { epoch }) } as Notice;
            if (this.sessionPort?.accepts(event))
              this.sessionReceiver?.({ type: "notice", notice: event });
            if (
              method !== "session-v2/session/upserted" &&
              method !== "session-v2/session/removed"
            ) {
              for (const listener of this.liveListeners)
                listener({ method, params: parsed.data } as LiveNotice);
              return;
            }
            const notice = { method, params: parsed.data } as DirectoryNotice;
            for (const listener of this.directoryListeners) listener(notice);
          }
          return;
        }
        const envelope = normalizeStreamEnvelope(data.params);
        if (envelope?.sessionId)
          for (const listener of this.streams) listener(envelope as StreamEventEnvelope);
        return;
      }
      if (
        data &&
        typeof data === "object" &&
        "method" in data &&
        data.method === "host/streamResync" &&
        !("id" in data) &&
        "params" in data &&
        data.params &&
        typeof data.params === "object" &&
        "sessionIds" in data.params &&
        Array.isArray(data.params.sessionIds)
      ) {
        const ids = data.params.sessionIds.filter(
          (id: unknown): id is string => typeof id === "string" && id.length > 0,
        );
        if (
          "jsonrpc" in data &&
          data.jsonrpc === "2.0" &&
          ids.every(isDesktopSessionId) &&
          ids.length === data.params.sessionIds.length &&
          this.status === "ready"
        ) {
          this.sessionReceiver?.({
            type: "notice",
            notice: { method: "host/streamResync", params: { sessionIds: ids } },
          });
        }
        for (const listener of this.resyncs) listener(ids);
        return;
      }
      if (!isRpcResponse(data) || typeof data.id !== "number") return;
      const request = this.pending.get(data.id);
      if (!request) return;
      clearTimeout(request.timeout);
      this.pending.delete(data.id);
      request.resolve(data);
    };
    port.addEventListener("close", this.onPortLost);
    port.addEventListener("messageerror", this.onPortLost);
    port.start();

    try {
      this.streamReceived = 0;
      const result = await this.request(port, "initialize", {
        protocolVersions: ["2.0"],
        streamAck: true,
      });
      if (this.port !== port) return;
      if (!supportsProviderCatalog(result)) {
        this.disconnect("unavailable");
        return;
      }
      for (const method of (result as { methods: string[] }).methods) {
        this.methods.add(method);
        this.negotiatedMethods.add(method);
      }
      this.publish("ready");
    } catch {
      if (this.port === port) this.disconnect("unavailable");
    }
  }

  private readonly onPortLost = (event: Event): void => {
    if (this.port === event.currentTarget) this.disconnect("reconnecting");
  };

  disconnect(status: OfflineStatus, code: number = DesktopHostErrors.reconnecting): void {
    const port = this.port;
    this.port = undefined;
    clearTimeout(this.streamAckTimer);
    this.streamAckTimer = undefined;
    this.streamReceived = 0;
    this.sessionPort?.close();
    this.sessionPort = undefined;
    this.readerBound = false;
    this.methods.clear();
    if (code === DesktopHostErrors.revoked) this.approvals = undefined;
    if (port) {
      port.onmessage = null;
      port.removeEventListener("close", this.onPortLost);
      port.removeEventListener("messageerror", this.onPortLost);
      port.close();
    }
    if (port && code !== DesktopHostErrors.revoked) {
      // The utility owns these PTYs. Ending the dead generation clears the
      // terminal panel without replaying keystrokes into a replacement shell.
      const ended = [...this.terminals].filter(([, slot]) => slot.live);
      this.terminals.clear();
      for (const [sessionId] of ended)
        for (const cb of this.terminalExit) {
          try {
            cb({ sessionId, exitCode: 1 });
          } catch {
            /* The transport still retires the other panels. */
          }
        }
    }
    const error = rpcError(code, `Desktop Host ${status}: connection closed`);
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      let reason = error;
      if (request.method === "settings/patch")
        reason = rpcError(code, "Settings delivery is unknown. Reconnect and read settings again.");
      const edit = workbenchEditLabel(request.method);
      if (edit)
        reason = rpcError(
          code,
          `${edit} delivery is unknown. Reconnect and reload the current state.`,
        );
      request.reject(reason);
    }
    this.pending.clear();
    this.activeReads = 0;
    this.nextQueueLogAt = 0;
    // An unsent read was admitted by this document only. Do not send it to a
    // replacement Host or through the legacy IPC fallback after disconnect.
    const retired = rpcError(DesktopHostErrors.revoked, "Desktop Host read connection retired");
    for (const waiter of this.waitingReads.splice(0)) waiter.reject(retired);
    this.publish(status);
  }

  private publish(status: DesktopHostStatus): void {
    if (this.finishStartup) {
      clearTimeout(this.startupTimeout);
      this.finishStartup(status === "ready" ? this.port : undefined);
      this.finishStartup = undefined;
      this.initialPort = undefined;
    }
    if (this.status === status) return;
    this.status = status;
    if (status === "ready") for (const cb of this.terminalCatalog) cb();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        /* A detached page listener cannot interrupt the transport. */
      }
    }
  }

  private bindSessions(
    port: MessagePort,
    generation: number | undefined,
    scopes: SessionInputScopes,
  ) {
    if (this.sessionsRevoked || this.readerBound || this.sessionPort)
      throw rpcError(DesktopHostErrors.revoked, "Desktop Session reader already bound");
    this.readerBound = true;
    return (this.sessionPort = new DesktopSessionPort(
      generation,
      async (method, params, check) => {
        if (this.port !== port) throw rpcError(DesktopHostErrors.revoked, "Session port retired");
        check();
        if (method === "session-v2/sessions/queue") return this.request(port, method, params);
        if (method === "session-v2/sessions/control") {
          const action = params.action as { kind: string; expectedRunId?: string };
          if (action.kind === "stop") this.cancelWorkPreflight(params.sessionId as string, action.expectedRunId);
          // A control may already have acted. Never retry it as a read.
          return this.request(port, method, params);
        }
        return method === "session-v2/sessions/submitInput"
          ? this.request(port, method, params, 0)
          : this.readOnPort(port, method, params, this.timeoutMs, check);
      },
      this.sessionInputs,
      scopes,
      this.deniedSessions,
      this.methods.has(desktopSessionAttachmentMethod)
        ? (params) => {
            if (this.port !== port)
              throw rpcError(DesktopHostErrors.revoked, "Session port retired");
            return this.request(port, desktopSessionAttachmentMethod, params);
          }
        : undefined,
    ));
  }

  private listenSessions(receive: (event: DesktopSessionEvent) => void) {
    if (typeof receive !== "function" || this.sessionReceiver)
      throw new Error("Invalid Session listener");
    if (this.sessionsRevoked || this.readerBound || this.sessionPort) {
      receive({ type: "unavailable" });
      return () => {};
    }
    const scopes = new SessionInputScopes();
    this.sessionReceiver = receive;
    const listener: Listener = (status) => {
      if (status === "connecting") return;
      if (status !== "ready") {
        receive({ type: status === "reconnecting" ? "disconnected" : "unavailable" });
        return;
      }
      const generation = this.frameGeneration;
      if (
        !this.port ||
        !generation ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        this.readerBound ||
        this.sessionPort
      ) {
        receive({ type: "unavailable" });
        return;
      }
      const binding = this.bindSessions(this.port, generation, scopes);
      const { request, retireSession, readAttachment } = binding;
      receive({
        type: "ready",
        frameGeneration: generation,
        request,
        retireSession,
        ...(this.methods.has(desktopSessionAttachmentMethod) && { readAttachment }),
      });
    };
    const stop = () => {
      if (this.sessionReceiver !== receive) return;
      this.listeners.delete(listener);
      this.sessionReceiver = undefined;
      this.sessionPort?.close();
      this.sessionPort = undefined;
      scopes.revoke();
    };
    this.listeners.add(listener);
    try {
      listener(this.status);
      return stop;
    } catch (error) {
      stop();
      throw error;
    }
  }

  /** Internal, physical-port-only reader. It shares the exclusive reader grant. */
  sessionReadTransport() {
    type Method = "initialize" | SessionHistoryReadMethod | SessionSubscriptionMethod;
    if (!this.port || this.status !== "ready" || this.sessionReceiver)
      throw rpcError(DesktopHostErrors.revoked, "Desktop Session port unavailable");
    const binding = this.bindSessions(this.port, this.frameGeneration, new SessionInputScopes());
    return <M extends Method>(method: M, params: SessionV3Params<M>): Promise<SessionV3Result<M>> =>
      binding.run(method, params);
  }

  async listLocalProviders(): Promise<LocalLinkProviderView[]> {
    // Calls made while the first document is loading may precede the initial port.
    // Once that attempt completes a disconnected call fails immediately, without replay.
    const port = this.initialPort ? await this.initialPort : this.port;
    if (!port || port !== this.port || this.status !== "ready") {
      throw rpcError(DesktopHostErrors.reconnecting, `Desktop Host ${this.status}`);
    }
    return (await this.readOnPort(port, providerMethod)) as LocalLinkProviderView[];
  }

  listTasks(query: TaskInboxQuery | undefined, readIpc: TaskInboxApi["list"]) {
    return this.read("tasks/list", { ...query }, () => readIpc(query));
  }

  getTask(taskKey: string, readIpc: TaskInboxApi["get"]) {
    return this.read("tasks/get", { taskKey }, () => readIpc(taskKey));
  }

  onTerminalData(cb: (p: TerminalEvents["pty/data"]) => void) {
    this.terminalData.add(cb);
    return () => {
      this.terminalData.delete(cb);
    };
  }
  onTerminalViewers(cb: (p: TerminalEvents["pty/remoteViewers"]) => void) {
    this.terminalViewers.add(cb);
    return () => {
      this.terminalViewers.delete(cb);
    };
  }
  onTerminalCatalogChanged(cb: () => void) {
    this.terminalCatalog.add(cb);
    return () => {
      this.terminalCatalog.delete(cb);
    };
  }
  onTerminalExit(cb: (p: TerminalEvents["pty/exit"]) => void) {
    this.terminalExit.add(cb);
    return () => {
      this.terminalExit.delete(cb);
    };
  }
  async terminal<K extends keyof TerminalCommands>(
    method: K,
    params: TerminalCommands[K]["input"],
    legacy?: () => Promise<TerminalCommands[K]["result"]>,
  ): Promise<TerminalCommands[K]["result"]> {
    if (this.initialPort) await this.initialPort;
    const port = this.port;
    if (this.status !== "ready" || !port || !this.methods.has(method))
      throw rpcError(DesktopHostErrors.reconnecting, "Terminal Host unavailable");
    const sessionId = "sessionId" in params ? params.sessionId : undefined;
    const slot =
      sessionId && (method === "pty/start" || method === "pty/remoteAttach")
        ? (this.terminals.get(sessionId) ?? { live: false, pending: 0 })
        : undefined;
    if (slot && sessionId) {
      slot.pending++;
      this.terminals.set(sessionId, slot);
    }
    try {
      const result = legacy
        ? await legacy()
        : ((await this.request(port, method, { ...params })) as TerminalCommands[K]["result"]);
      if (this.port !== port) throw rpcError(DesktopHostErrors.revoked, "Terminal Host changed");
      if (
        slot &&
        sessionId &&
        (result as { ok?: boolean } | undefined)?.ok &&
        this.terminals.get(sessionId) === slot
      ) {
        slot.live = method !== "pty/remoteAttach" || (result as { live?: boolean }).live === true;
      }
      if (method === "pty/remoteDetach" && sessionId) this.terminals.delete(sessionId);
      return result;
    } finally {
      if (slot && sessionId) {
        slot.pending--;
        if (slot.pending === 0 && !slot.live && this.terminals.get(sessionId) === slot)
          this.terminals.delete(sessionId);
      }
    }
  }

  /** The Host withheld output while this window lagged; reload these sessions. */
  onStreamResync(listener: (sessionIds: string[]) => void): () => void {
    this.resyncs.add(listener);
    return () => {
      this.resyncs.delete(listener);
    };
  }

  /** Acknowledge output in batches so the Host can bound what a window holds. */
  private acknowledgeStream(port: MessagePort): void {
    this.streamReceived++;
    const send = () => {
      if (this.streamAckTimer) clearTimeout(this.streamAckTimer);
      this.streamAckTimer = undefined;
      const received = this.streamReceived;
      this.streamReceived = 0;
      if (received && this.port === port)
        port.postMessage({ jsonrpc: "2.0", method: "host/streamAck", params: { received } });
    };
    if (this.streamReceived >= 256) send();
    else this.streamAckTimer ??= setTimeout(send, 50);
  }

  onSessionNotice(listener: LiveListener): () => void {
    this.liveListeners.add(listener);
    return () => {
      this.liveListeners.delete(listener);
    };
  }

  onDirectoryNotice(listener: DirectoryListener): () => void {
    this.directoryListeners.add(listener);
    return () => {
      this.directoryListeners.delete(listener);
    };
  }

  onStreamEvent(listener: (envelope: StreamEventEnvelope) => void): () => void {
    this.streams.add(listener);
    return () => {
      this.streams.delete(listener);
    };
  }

  private async workbenchPort(
    method:
      | "agent/subscribe"
      | "agent/pendingApprovals"
      | DesktopAgentMethod
      | ExternalWorkbenchMethod
      | "settings/patch"
      | WorkbenchEdit,
  ): Promise<MessagePort | undefined> {
    // Historical v1 Main handlers are a compatibility path for a Host that
    // never offered this capability. Once negotiated, keep its document grant.
    if (this.initialPort) await this.initialPort;
    if (this.status === "ready" && this.methods.has(method) && this.port) return this.port;
    if (this.negotiatedMethods.has(method)) {
      const edit = workbenchEditLabel(method);
      throw rpcError(
        DesktopHostErrors.reconnecting,
        edit ? `${edit} was not sent: Host is unavailable.` : `Desktop Host ${this.status}`,
      );
    }
    return undefined;
  }

  async patchSettings(
    input: ShellBusinessOperations["settings/patch"]["input"],
    legacy: () => Promise<void>,
  ): Promise<void> {
    const port = await this.workbenchPort("settings/patch");
    if (!port) return legacy();
    if (port !== this.port)
      throw rpcError(DesktopHostErrors.revoked, "Settings were not sent: document changed");
    const response = await this.exchange(port, "settings/patch", input, 0);
    if (response.error) {
      const { code, message } = response.error;
      throw rpcError(
        code,
        code === DesktopHostErrors.revoked
          ? "Settings delivery is unknown. Read settings again."
          : message,
      );
    }
  }

  async writeWorkbench<K extends WorkbenchEdit>(
    method: K,
    input: WorkbenchEdits[K]["input"],
    legacy?: () => Promise<WorkbenchEdits[K]["result"]>,
  ): Promise<WorkbenchEdits[K]["result"]> {
    const port = await this.workbenchPort(method);
    if (!port) {
      if (legacy) return legacy();
      throw rpcError(
        DesktopHostErrors.reconnecting,
        `${workbenchEditLabel(method)} was not sent: Host is unavailable.`,
      );
    }
    if (port !== this.port)
      throw rpcError(
        DesktopHostErrors.revoked,
        `${workbenchEditLabel(method)} was not sent: document changed.`,
      );
    const response = await this.exchange(port, method, { ...input }, 0);
    if (response.error) {
      const { code, message } = response.error;
      throw rpcError(
        code,
        code === DesktopHostErrors.revoked
          ? `${workbenchEditLabel(method)} delivery is unknown. Reload the current state.`
          : message,
      );
    }
    return response.result as WorkbenchEdits[K]["result"];
  }

  // Only local, unposted preparations. A scoped Stop belongs to the
  // named turn and must not invalidate a newer submission.
  private readonly preparingWork = new Set<{ sessionId: string }>();
  cancelWorkPreflight(sessionId: string, expectedRunId?: string) {
    if (expectedRunId) return;
    for (const preparation of this.preparingWork)
      if (preparation.sessionId === sessionId) this.preparingWork.delete(preparation);
  }

  /** Work input has one route. Internal injections and ephemeral tasks have their own APIs. */
  async submitWorkInput(
    channel: "native" | "external" | "work",
    params: Record<string, unknown>,
  ): Promise<WorkInputResult> {
    const { sessionId, clientMessageId, ...payload } = params;
    if (!isDesktopSessionId(sessionId) || typeof clientMessageId !== "string" || !clientMessageId)
      throw new SessionInputNotSent(rpcError(-32602, "Missing Session input identity"));
    if (
      targetsQuickChat(params) ||
      params.injected !== undefined ||
      params.behaviorMode !== undefined ||
      params.ephemeral !== undefined
    )
      throw new SessionInputNotSent(rpcError(-32602, "Invalid work Session input"));
    const preparation = { sessionId };
    this.preparingWork.add(preparation);
    const verify = () => {
      if (!this.preparingWork.has(preparation))
        throw new SessionInputNotSent(new Error("Stopped before Session input handoff"));
    };
    try {
      return await this.prepareWorkInput(channel, sessionId, clientMessageId, payload, verify);
    } finally {
      this.preparingWork.delete(preparation);
    }
  }

  private async prepareWorkInput(
    channel: "native" | "external" | "work",
    sessionId: string,
    clientMessageId: string,
    payload: Record<string, unknown>,
    verify: () => void,
  ): Promise<WorkInputResult> {
    const original = this.port;
    const binding = this.sessionPort;
    const slot = JSON.stringify([sessionId, clientMessageId]);
    const prior = await this.sessionInputs.get(slot);
    if ((original && this.port !== original) || binding !== this.sessionPort)
      throw rpcError(DesktopHostErrors.revoked, SESSION_INPUT_PORT_CHANGED);
    if (!binding) {
      const cause = rpcError(DesktopHostErrors.revoked, SESSION_INPUT_PORT_CHANGED);
      if (!prior) throw new SessionInputNotSent(cause);
      throw cause;
    }
    if (!prior) verify();
    const draft = !prior && (channel !== "external" || payload.startup !== undefined)
      ? await binding.workDraft(sessionId, payload.projectId).catch((error) => {
          throw new SessionInputNotSent(error);
        })
      : undefined;
    const draftId = draft?.draftId ?? prior?.draftId;
    if (draftId) {
      // Only Host-selected mounts may be used for creation.
      delete payload.cwd;
      payload.target = { kind: "draft", draftId };
    }
    // A saved input keeps its Host and project. The receipt endpoint checks
    // that scope even when another window owns the live session.
    const key = prior
      ? {
          ...prior.key,
          sessionId,
          inputId: clientMessageId,
        }
      : draft ? {
          hostId: draft.hostId, projectId: draft.projectId, sessionId,
          inputId: clientMessageId, operationId: clientMessageId,
        } : await withCurrentProjection(
          verify,
          () => binding.workKey(sessionId, clientMessageId),
        ).catch((error) => {
          // Only Error.message crosses the context bridge. No command
          // has left this preflight and there was no prior reservation.
          throw error instanceof SessionInputNotSent ? error : new SessionInputNotSent(error);
        });
    if (!prior) verify();
    if (original && this.port !== original)
      throw rpcError(DesktopHostErrors.revoked, SESSION_INPUT_PORT_CHANGED);
    const expectedProject =
      payload.projectId ??
      (payload.bucket !== undefined || payload.projectId === null
        ? unassignedSessionProject
        : undefined);
    if (expectedProject !== undefined && expectedProject !== key.projectId)
      throw rpcError(DesktopHostErrors.revoked, "Session input project changed");
    if (payload.goalReplyKey !== undefined)
      throw new SessionInputNotSent(rpcError(-32602, "Goal replies require a versioned action"));
    const { goal, goalExpected, goalContinuation } = payload;
    if (goal !== undefined || goalContinuation !== undefined || goalExpected !== undefined) {
      if (payload.action !== undefined || (goal !== undefined && goalContinuation !== undefined) ||
          (goal === undefined && (goalExpected !== undefined || !goalContinuation ||
           typeof goalContinuation !== "object" || Array.isArray(goalContinuation))))
        throw new SessionInputNotSent(rpcError(-32602, "Conflicting Goal actions"));
      payload.action = goal !== undefined
        ? { kind: "startGoal", objective: goal, expected: goalExpected ?? null }
        : {
            ...goalContinuation as object,
            kind: "questionKey" in (goalContinuation as object) ? "answerGoal" : "continueGoal",
          };
      delete payload.goal;
      delete payload.goalExpected;
      delete payload.goalContinuation;
    }
    if (channel === "external") delete payload.projectId;
    const input = sessionV3["session-v2/sessions/submitInput"].params.parse({
      ...key,
      channel,
      input: JSON.parse(JSON.stringify(payload)),
    });
    const result = await binding
      .run("session-v2/sessions/submitInput", input, prior, { beforeSubmit: verify })
      .catch((error) => {
        if (error?.delivery === "not_sent" && !prior) throw new SessionInputNotSent(error);
        throw error;
      });
    // The turn itself is followed on the Session's stream, whoever sent this input.
    const { receipt } = result;
    if (receipt.status === "accepted")
      return { ok: true, accepted: true, turnId: receipt.turnId, receipt };
    if (receipt.status === "rejected")
      return { ok: false, reason: "input_rejected", text: receipt.message, receipt };
    throw new Error(sessionInputAwaitingConfirmation(clientMessageId));
  }

  async externalRuntime<T>(
    method: ExternalWorkbenchMethod,
    params: Record<string, unknown>,
    legacy: () => Promise<T>,
  ): Promise<T> {
    const binding = this.sessionPort;
    const port = await this.workbenchPort(method);
    if (method === "external/start" && (binding || this.sessionReceiver)) {
      if (!port || this.port !== port || !binding || binding !== this.sessionPort)
        throw rpcError(DesktopHostErrors.revoked, SESSION_INPUT_PORT_CHANGED);
      // The runtime now owns creation. A lost reply must not leave a native
      // creation capability behind for the same id.
      binding.startExternal(params.sessionId);
    }
    return port ? ((await this.request(port, method, params, 0)) as T) : legacy();
  }

  async agentCommand(
    method: DesktopAgentMethod,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    responseId: string,
    sendIpc: () => Promise<AgentResponse>,
  ): Promise<AgentResponse> {
    let port: MessagePort | undefined;
    try {
      port = await this.workbenchPort(method);
    } catch (error) {
      throw agentDeliveryError(method, error as Error, "not_sent");
    }
    if (!port) return sendIpc();
    // Never resent: once posted, only the session itself can tell what happened.
    const posted = { value: false };
    let response: RpcResponse;
    try {
      response = await this.exchange(port, method, params, timeoutMs, posted);
    } catch (error) {
      throw agentDeliveryError(method, error as Error, posted.value ? "unknown" : "not_sent");
    }
    const error = response.error;
    if (
      error &&
      (error.code === DesktopHostErrors.revoked || error.code === DesktopHostErrors.reconnecting)
    ) {
      const data = error.data as { delivery?: unknown } | undefined;
      throw agentDeliveryError(
        method,
        error,
        data?.delivery === "not_sent" ? "not_sent" : "unknown",
      );
    }
    return { ...response, id: responseId };
  }

  async subscribeSession(
    sessionId: string,
    sinceSeq: number | undefined,
    readIpc: () => Promise<SessionSnapshot>,
  ) {
    const port = await this.workbenchPort("agent/subscribe");
    if (!port) return readIpc();
    return (await this.request(port, "agent/subscribe", {
      sessionId,
      ...(sinceSeq === undefined ? {} : { sinceSeq }),
    })) as SessionSnapshot;
  }

  async pendingApprovals(
    readIpc: () => Promise<ApprovalRequestEnvelope[]>,
  ): Promise<ApprovalRequestEnvelope[]> {
    const port = await this.workbenchPort("agent/pendingApprovals");
    if (!port) return readIpc();
    const generation = ++this.approvalRead;
    const previous = this.approvals;
    const since = previous
      ? { epoch: previous.epoch, stateVersion: previous.stateVersion }
      : undefined;
    // External runtime approvals remain owned by their existing Main controller.
    const [state, legacy] = await Promise.all([
      this.request(port, "agent/pendingApprovals", since ? { since } : {}) as Promise<{
        epoch: string;
        stateVersion: number;
        pending?: ApprovalRequestEnvelope[];
      }>,
      readIpc(),
    ]);
    if (port !== this.port)
      throw rpcError(DesktopHostErrors.revoked, "Desktop Host approval state superseded");
    if (
      !state ||
      typeof state !== "object" ||
      typeof state.epoch !== "string" ||
      !state.epoch ||
      !Number.isSafeInteger(state.stateVersion) ||
      state.stateVersion < 0
    )
      throw new Error("Invalid Desktop Host approval revision");
    if (state.pending !== undefined && !Array.isArray(state.pending))
      throw new Error("Invalid Desktop Host approval snapshot");
    const pending = Array.isArray(state.pending)
      ? state.pending
      : previous?.epoch === state.epoch && previous.stateVersion === state.stateVersion
        ? previous.pending
        : undefined;
    if (
      !pending ||
      pending.some(
        (entry) => !entry || entry.source || typeof entry.requestId !== "string" || !entry.request,
      )
    )
      throw new Error("Invalid Desktop Host approval snapshot");
    const newest = this.approvals;
    if (
      this.approvalRead === generation &&
      (!newest || state.epoch !== newest.epoch || state.stateVersion >= newest.stateVersion)
    )
      this.approvals = { epoch: state.epoch, stateVersion: state.stateVersion, pending };
    return [...pending, ...legacy.filter((entry) => entry.source === "external-runtime")];
  }

  async readBusiness<K extends keyof DesktopBusinessReads>(
    method: K,
    params: DesktopBusinessReads[K]["params"],
    fallback?: () => Promise<DesktopBusinessReads[K]["result"]>,
  ): Promise<DesktopBusinessReads[K]["result"]> {
    if (!fallback && this.initialPort) await this.initialPort;
    if (this.status === "ready" && this.port && this.methods.has(method))
      return (await this.readOnPort(
        this.port,
        method,
        params,
        serviceDeadlines.has(method) ? 0 : this.timeoutMs,
      )) as DesktopBusinessReads[K]["result"];
    if (!fallback || this.negotiatedMethods.has(method))
      throw rpcError(DesktopHostErrors.reconnecting, `Desktop Host ${this.status}`);
    return fallback();
  }

  private async read<T>(
    method: "tasks/list" | "tasks/get",
    params: Record<string, unknown>,
    readIpc: () => Promise<T>,
  ): Promise<T> {
    if (this.status !== "ready" || !this.port || !this.methods.has(method)) return readIpc();
    try {
      return (await this.readOnPort(this.port, method, params)) as T;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === DesktopHostErrors.reconnecting
      )
        return readIpc();
      throw error;
    }
  }

  private async readOnPort(
    port: MessagePort,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.timeoutMs,
    check?: () => void,
  ): Promise<unknown> {
    if (this.activeReads >= concurrentReads) {
      const slot = new Promise<void>((resolve, reject) => {
        this.waitingReads.push({ resolve, reject });
      });
      if (this.logQueue && performance.now() >= this.nextQueueLogAt) {
        this.nextQueueLogAt = performance.now() + 5_000;
        // Count the rest of this synchronous burst before writing one snapshot.
        queueMicrotask(() => {
          if (this.port !== port || !this.waitingReads.length) return;
          const inFlight: Record<string, number> = {};
          let oldestMs = 0;
          for (const request of this.pending.values()) {
            inFlight[request.method] = (inFlight[request.method] ?? 0) + 1;
            oldestMs = Math.max(oldestMs, Math.round(performance.now() - request.startedAt));
          }
          this.logQueue?.({
            waiting: this.waitingReads.length,
            activeReads: this.activeReads,
            inFlight,
            oldestMs,
          });
        });
      }
      await slot;
      if (this.port !== port)
        throw rpcError(DesktopHostErrors.revoked, "Desktop Host read connection retired");
    } else {
      this.activeReads++;
    }
    try {
      check?.();
      return await this.request(port, method, params, timeoutMs);
    } finally {
      if (this.port === port) {
        const next = this.waitingReads.shift();
        if (next) next.resolve();
        else this.activeReads--;
      }
    }
  }

  private async request(
    port: MessagePort,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    const response = await this.exchange(port, method, params, timeoutMs);
    if (response.error)
      throw Object.assign(rpcError(response.error.code, response.error.message), {
        data: response.error.data,
      });
    if (
      isSessionHistoryReadMethod(method) &&
      new TextEncoder().encode(JSON.stringify(response)).length >
        sessionHistoryPageBytes(method, params)
    )
      throw rpcError(-32603, "Invalid Session response size");
    return response.result;
  }

  private exchange(
    port: MessagePort,
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    posted?: { value: boolean },
  ): Promise<RpcResponse> {
    if (this.port !== port)
      return Promise.reject(rpcError(DesktopHostErrors.revoked, "Desktop Host port retired"));
    const id = ++this.nextId;
    const request: RpcRequest = { jsonrpc: "2.0", id, method, ...(params && { params }) };
    return new Promise((resolve, reject) => {
      const timeout =
        timeoutMs <= 0
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(
                rpcError(
                  DesktopHostErrors.reconnecting,
                  `Desktop Host request timed out: ${method}`,
                ),
              );
            }, timeoutMs);
      this.pending.set(id, { method, startedAt: performance.now(), resolve, reject, timeout });
      try {
        port.postMessage(request);
        if (posted) posted.value = true;
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timeout);
        const edit = workbenchEditLabel(method);
        reject(
          method === "session-v2/sessions/submitInput"
            ? new SessionInputNotSent(error)
            : edit
              ? rpcError(
                  DesktopHostErrors.revoked,
                  `${edit} was not sent: unable to post the request.`,
                )
              : error,
        );
      }
    });
  }
}

export function routeLocalProviders(
  client: DesktopHostClient | undefined,
  invokeIpc: () => Promise<LocalLinkProviderView[]>,
  route = desktopHostRoutes.localLinkProviders,
): () => Promise<LocalLinkProviderView[]> {
  return client && route === "host" ? () => client.listLocalProviders() : invokeIpc;
}
