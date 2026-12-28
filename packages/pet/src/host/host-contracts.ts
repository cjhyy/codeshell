/**
 * Host contracts used by the Mimi services. Types a Host owns are defined here
 * and re-exported by it; types of the Server package are structural mirrors,
 * holding what Mimi needs, that the real type must stay assignable to.
 */
import type { TurnCompletionKind } from "@cjhyy/code-shell-core/extension";
import type {
  CronJob,
  CronScheduler,
  SessionSettingChoices,
} from "@cjhyy/code-shell-core/extension/host";

// Server mirrors

export interface InputAttachmentMeta {
  id: string;
  sessionId: string;
  kind: "image" | "file" | "directory";
  origin:
    | "paste"
    | "os-drop"
    | "file-panel"
    | "picker"
    | "mention"
    | "generated"
    | "mobile"
    | "im-gateway"
    | "tool";
  path: string;
  absPath: string;
  relPath?: string;
  mime?: string;
  size: number;
  sha256: string;
  originalName?: string;
  createdAt: number;
  sourcePath?: string;
  width?: number;
  height?: number;
  vision?: {
    include: boolean;
    mediaPath?: string;
    detail?: "low" | "standard" | "high";
  };
  directory?: {
    treePath?: string;
    truncated?: boolean;
    entryCount?: number;
  };
}

export interface WorkerFrameMeta {
  origin: "renderer" | "mobile" | "host" | "serve";
  /** Producer label for logs and audits. It is never an authorization input. */
  producer: string;
  /** Mirror this Host-admitted turn's output to workbenches that own no window for it. */
  mirrorMobileChat?: true;
  /** Host only. This turn creates its Session, with these initial choices. */
  creates?: SessionSettingChoices;
}

export interface MobileRunBridge {
  subscribeOutbound(listener: (line: string) => void): () => void;
  injectWorkerMessage(line: string, meta: WorkerFrameMeta): void;
}

export interface MobileRunRequest {
  id: string;
  params: Record<string, unknown>;
}

export type MobileRunAcceptance =
  | { ok: true }
  | {
      ok: false;
      message: string;
      code?: number;
      uncertain?: true;
      /** The worker replied to this run and never accepted its input. */
      answered?: true;
    };

/** Inject agent/run and wait for its validation/queue acknowledgement. */
export type InjectMobileRun = (
  bridge: MobileRunBridge,
  request: MobileRunRequest,
  meta: WorkerFrameMeta,
  timeoutMs?: number,
) => Promise<MobileRunAcceptance>;

/**
 * What a native Session's next turn from a chat or a notice runs with, as
 * `agent/run` fields: its own permission for its verified owner, at most
 * accepting edits for anyone else, and its plan mode, model and effort.
 * Rejects with the Host's reason when the Session cannot take the turn.
 */
export type OwnerRunFields = (
  sessionId: string,
  fromOwner?: true,
) => Promise<Record<string, unknown>>;

/** The stored Session fields Mimi reads. */
export interface DiskSessionMeta {
  engineSessionId: string;
  runId?: string;
  clientMessageId?: string;
  cwd: string;
  title: string;
  model?: string;
  provider?: string;
  /** Catalog position; it also moves on bookkeeping writes, unlike activityAt. */
  updatedAt: number;
  activityAt?: number;
  origin: "desktop" | "automation" | "subagent";
  parentSessionId?: string;
  status?: "active" | "paused" | "completed" | "failed" | "cancelled";
  completionKind?: TurnCompletionKind;
  modelStop?: "refused" | "filtered";
  archivedAt?: number;
}

export type ListSessions = (options: {
  limit: number;
  cursor?: string;
  sessionId?: string;
  includeArchived?: boolean;
}) => Promise<{ sessions: DiskSessionMeta[]; nextCursor: string | null }>;

// IM gateway control plane

export interface MobileRemoteGatewayStatus {
  running: boolean;
  url?: string;
  mode?: "tunnel" | "lan" | "relay";
  tunnelRunning: boolean;
  tunnelConnected: boolean;
  passcodeSet: boolean;
  onlineDeviceCount: number;
}

export interface GatewayControlEventInput {
  /** Opaque 256-bit key for resuming one durable notification across restarts. */
  deliveryKey?: string;
  type:
    | "tunnel.connected"
    | "tunnel.disconnected"
    | "tunnel.error"
    | "pet.task.completed"
    | "pet.task.failed"
    | "pet.task.cancelled"
    | "pet.task.reported"
    | "session.reply"
    | "automation.completed"
    | "automation.failed"
    | "automation.stopped"
    | "automation.cancelled"
    | "automation.missed";
  text: string;
  title?: string;
  button?: { text: string; url: string };
  attachments?: GatewayControlEventAttachment[];
  target?: { channel: string; target: string; accountId?: string; threadId?: string };
  /** Epoch ms: never delivered at or after it; settled `expired` instead. */
  expiresAt?: number;
  /**
   * Retry budget (1..20). Budgeted deliveries give up, and never resend a
   * possibly delivered send on a channel without client ids (`unknown`).
   * Absent: retried until delivered (the at-least-once events).
   */
  maxAttempts?: number;
  /**
   * One of Mimi's messages: refused because the conversation must be written
   * to first (or the bot's login expired), it settles `failed` at once with
   * that reason instead of retrying, and her notice queue resends it when
   * the owner writes again.
   */
  waitsForOwner?: true;
}

export interface GatewayControlEventAttachment {
  kind: PetChatControlAttachmentKind;
  name: string;
  mimeType: string;
  size: number;
  /** Validated local path consumed only by the owner-authenticated loopback gateway. */
  path: string;
}

export type PetChatControlAttachmentKind = "image" | "file" | "audio" | "video";

export interface PetChatControlAttachment {
  id: string;
  kind: PetChatControlAttachmentKind;
  name?: string;
  mimeType?: string;
  size: number;
  dataBase64: string;
}

export interface PetChatControlRequest {
  typingRequestId?: string;
  message: string;
  attachments?: PetChatControlAttachment[];
  origin?: {
    accountId?: string;
    threadId?: string;
    channel: string;
    target: string;
    senderId: string;
    isDirectMessage?: boolean;
    messageId?: string;
    capabilities: PetChatControlChannelCapabilities;
    channels?: PetChatControlGatewayChannel[];
  };
}

export interface PetChatControlGatewayChannel {
  channel: string;
  capabilities: PetChatControlChannelCapabilities;
}

export interface PetChatControlChannelCapabilities {
  inbound: {
    text: true;
    attachments: PetChatControlAttachmentKind[];
  };
  outbound: {
    text: true;
    /** Owner-addressed send outside the current reply call. Optional for legacy Gateway clients. */
    proactive?: boolean;
    /** Fresh-adapter send support. Optional for legacy Gateway clients. */
    direct?: boolean;
    plainText?: boolean;
    maxTextLength?: number;
    button: "native" | "link";
    attachments: PetChatControlAttachmentKind[];
    maxAttachments?: number;
    maxAttachmentBytes?: number;
  };
}

export interface PetChatControlResult {
  text: string;
  petSessionId: string;
  reason?: string;
  /** This input joined an in-flight Mimi turn; no separate channel reply is due. */
  suppressReply?: boolean;
  button?: { text: string; url: string };
  /** Host-produced reply attachments for attachment-capable channels. */
  attachments?: GatewayControlEventAttachment[];
}

export interface SessionRouteControlRequest {
  channel: string;
  target: string;
  senderId: string;
  messageId?: string;
  text: string;
  hasAttachments?: boolean;
  isDirectMessage: boolean;
}

// IM gateway owner targets

export type ImGatewayChannel =
  | "telegram"
  | "discord"
  | "slack"
  | "lark"
  | "dingtalk"
  | "wecom"
  | "wechat"
  | "matrix"
  | "mattermost"
  | "line"
  | "whatsapp"
  | "teams";

export interface ImGatewayOwnerTarget {
  id: string;
  channel: ImGatewayChannel;
  label: string;
  maxTextLength: number;
  attachments: readonly PetChatControlAttachmentKind[];
  maxAttachments: number;
  maxAttachmentBytes: number;
  /**
   * "unknown" means a send is attempted but its platform prerequisite is not
   * proven (WeChat without a stored inbound context token); the send reports
   * the real outcome instead of the target being hidden.
   */
  proactiveReady: "ready" | "unknown";
  /**
   * The owner wrote from this target in a private chat (adapter-confirmed).
   * Absent means unknown or a group: private content must not go there.
   */
  isDirect?: true;
}

export type ImGatewayOwnerChannelReadiness = "ready" | "unknown" | "unavailable";

/** One bound channel (at least one allowlisted owner target) and how sendable it is now. */
export interface ImGatewayOwnerChannel {
  id: ImGatewayChannel;
  label: string;
  ready: ImGatewayOwnerChannelReadiness;
  /** Owner target to use for this channel; absent while the channel is unavailable. */
  targetId?: string;
  /** `targetId` is a confirmed private chat (see {@link ImGatewayOwnerTarget.isDirect}). */
  isDirect?: true;
}

// Desktop notifications

export interface DesktopNotificationInput {
  key: string;
  title: string;
  body: string;
  urgent?: boolean;
  /** Conversation to open when the native notification is clicked. */
  sessionId?: string;
}

// IM notices

export interface ImNoticeOwner {
  targetId: string;
  /** Safe text for a client that cannot revalidate a private destination. */
  nonDirectBody?: string;
}

// Worker host actions

/**
 * Handles one `__host_action__` action for a live worker Session. Must resolve
 * to a JSON-serializable plain object (conventionally `{ ok: true, ... }`):
 * Core rejects any other reply shape as malformed. Throw to report failure;
 * the message becomes `{ ok: false, error }`.
 */
export type HostActionHandler = (
  sessionId: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface HostWorkerRequestOptions {
  settleOnExit?: boolean;
  failFast?: boolean;
  waitForRunCompletion?: boolean;
  onSteerReady?: () => void;
  meta: WorkerFrameMeta;
}

/** A parse result also represents invalid JSON, so it never triggers a second parse. */
export interface ParsedWorkerLine {
  readonly line: string;
  /** Shared by downstream readers; copy the affected fields before projecting changes. */
  readonly message: unknown;
}

// Private Host calls

export interface BusinessGrant {
  readonly requestId: string;
  readonly permit: Int32Array;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

/** One private duplex port. Request ids, cancellation and outstanding replies expire with the port. */
export interface PrivatePort {
  send(message: unknown): void;
  listen(receive: (message: unknown) => void, closed: () => void): void;
  close(): void;
}

export interface MimiPrivatePeer {
  call<R>(method: string, input: unknown, signal?: AbortSignal): Promise<R>;
  notify(method: string, input: unknown): void;
  close(): void;
}

/** The Host's implementation of the private duplex channel over a {@link PrivatePort}. */
export interface MimiPrivatePeers {
  connect(
    port: PrivatePort,
    handle: (method: string, input: unknown, signal: AbortSignal) => unknown,
    onClose?: () => void,
    onNotice?: (method: string, input: unknown) => void,
  ): MimiPrivatePeer;
  /** Whether a posted request lost its reply with its port. */
  replyLost(error: unknown): boolean;
}

// Task inbox

export type TaskInboxSource =
  | "session"
  | "legacy-run"
  | "automation"
  | "mimi-delegation"
  | "subagent"
  | "background-shell"
  | "background-job"
  | "external-runtime";

export type TaskInboxStatus =
  | "queued"
  | "running"
  | "waiting"
  | "paused"
  | "done"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface TaskInboxPetViewOptions {
  /** Keep only these statuses; applied before the cut so they cannot be crowded out. */
  statuses?: readonly TaskInboxStatus[];
  now?: number;
}

/** Bounded disclosure of the task inbox. */
export interface TaskInboxPetView {
  version: number;
  total: number;
  truncated: boolean;
  staleSources: TaskInboxSource[];
  tasks: Array<{
    taskKey: string;
    source: TaskInboxSource;
    title: string;
    status: TaskInboxStatus;
    updatedAt: number;
    taskId?: string;
    sessionId?: string;
    automationId?: string;
    projectId?: string;
    workspacePath?: string;
    summary?: string;
    stale?: boolean;
  }>;
}

// Mimi attention

export interface PetNavigationRequest {
  agentSessionId: string;
  snapshotVersion: number;
  generation: number;
  requestId?: string;
  routeGeneration?: number;
}

export interface PetPeek {
  id: string;
  title: string;
  detail: string;
  receiptKeys: string[];
  action:
    | { type: "open_session"; target: PetNavigationRequest }
    | { type: "open_pet_pending"; count: number };
}

export type PetAttentionEvent =
  | { kind: "count"; surfaceablePendingCount: number }
  | { kind: "peek"; peek: PetPeek }
  | { kind: "retire"; receiptKeys: string[] };

export interface PetAttentionSnapshot {
  surfaceablePendingCount: number;
}

export interface PetIpcAttention {
  getSnapshot(): PetAttentionSnapshot | Promise<PetAttentionSnapshot>;
  subscribe(listener: (event: PetAttentionEvent) => void): () => void;
  setActiveSession(sessionId: string | null, signal?: AbortSignal): void | Promise<void>;
  markReceipts(
    keys: readonly string[],
    state: "seen" | "dismissed",
    signal?: AbortSignal,
  ): void | Promise<void>;
}

// Automation

type CronCreateOptions = NonNullable<Parameters<CronScheduler["create"]>[3]>;

/** Scheduler calls behind Mimi's timed rules. */
export interface MimiCronCalls {
  petList: { input: undefined; result: CronJob[] };
  petCreate: {
    input: { name: string; schedule: string; prompt: string; options: CronCreateOptions };
    result: CronJob;
  };
  petDelete: { input: string; result: boolean };
}
