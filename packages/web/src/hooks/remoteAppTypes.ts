import type { MobileSessionReads, WorkSessionSnapshot } from "./mobileSessionReads.js";
import type { RemotePushSettings } from "./useRemotePush.js";
import type { useRoomApprovalReview } from "./roomApprovalReview.js";
import type { useRemoteGoalConsent } from "./useRemoteGoalConsent.js";
import type { CcRoomCreateRequest } from "./useRemoteCcRoomCreate.js";
import type { RemoteTerminalChannel } from "./remoteTerminalChannel.js";
import type {
  MobileServerEvent,
  MobileSessionMeta,
  MobileProjectMeta,
  RoomPublic,
  MobileRemotePermissionMode as PermissionMode,
  ApprovalScope,
  ApprovalPathScope,
  CcDiscoveredSession,
  MobileTurnQueueState,
  CcApprovalDecision,
} from "@cjhyy/code-shell-core";
import type { ChatState } from "../lib/streamReducer.js";
import type { ConnStatus } from "./useRemoteSocket.js";
import type { RoomAttention } from "./roomAttention.js";
import type { RemoteSubagents } from "./useRemoteSubagents.js";
import type { MobileComposerAttachment } from "../lib/mobileAttachments.js";
import type { RemoteAppOptions as RemoteAppSyncOptions } from "./remoteAppSync.js";
import type { RoomBrowser } from "./useRoomBrowser.js";

export interface RemoteAppOptions extends RemoteAppSyncOptions {
  /** Read-only browsing of the Host's Claude Code / Codex rooms (`app.roomBrowser`).
   * Independent of `externalCliSessions`: it never scans CLI sessions or selects a
   * project. Off by default; when off nothing is requested for it. */
  roomBrowser?: boolean;
}

/** Which external coding-CLI the CC pane drives. Mirrors desktop CCRoomView. */
export type CcCliKind = "claude-code" | "codex";
export type MobileRuntimeModel = Extract<
  MobileServerEvent,
  { type: "runtime.models.ok" }
>["models"][number];

import type { PendingApproval } from "./pendingApproval.js";
import type { MobileUploadPart, MobileUploadProgress } from "../lib/mobileChunkUpload.js";

export interface RemoteApp {
  bots?: import("./useBotChats.js").BotChats;
  openQuickChat: MobileSessionReads["openQuickChat"];
  workSessionRead: WorkSessionSnapshot & {
    writer?: {
      sessionId: string;
      resolve(action: "retry" | "fork"): ReturnType<MobileSessionReads["queueClient"]["resolveWriter"]>;
    };
    hostId?: string;
    readRange: MobileSessionReads["readRange"];
    readMessage?: MobileSessionReads["readMessage"];
    readItem: MobileSessionReads["readItem"];
    readFile: MobileSessionReads["readFile"];
    retry: MobileSessionReads["retry"];
    expand: MobileSessionReads["expand"];
    collapse: MobileSessionReads["collapse"];
    loadEarlier: MobileSessionReads["loadEarlier"];
    loadLatest: MobileSessionReads["loadLatest"];
  };
  reauthenticate?: () => void;
  mobilePush?: RemotePushSettings;
  status: ConnStatus;
  accessRequired?: boolean;
  accountAccessRequired?: boolean;
  gatewayReason?: string;
  accountEntryUrl?: string;
  logoutError?: string;
  hostIdentity?: { name: string; environmentId: string };
  deviceName: string;
  chat: ChatState;
  sessions: (MobileSessionMeta & { cliRoomId?: string })[];
  sessionsHasMore?: boolean;
  loadMoreSessions?: () => void;
  unreadSessionIds: ReadonlySet<string>;
  activeSessionId?: string;
  /** User navigation changes this; asynchronously binding a new session does not. */
  conversationRevision: number;
  /** Increments when this browser's pending session creation fails or loses its connection. */
  sessionCreationFailures?: number;
  cancelPendingCreation?: () => void;
  /** A new Session that the Host did not register needs a new selection after reconnecting. */
  emptySessionReplacement?: {
    fromSessionId: string;
    toSessionId?: string;
    status: "pending" | "failed" | "complete";
    /** Its first message can have arrived, so sending that again can repeat it. */
    unconfirmed?: true;
  };
  retryEmptySessionReplacement?: () => void;
  activeCwd?: string | null;
  projects: MobileProjectMeta[];
  /** The bound room — for the user this is always an external CC (Claude Code)
   *  session. The room is internal transport; there is no user-facing room list. */
  activeRoom?: RoomPublic;
  /** Set while a CLI room is bound, even before its metadata has loaded. */
  activeRoomId?: string;
  approvals: PendingApproval[];
  relayDrafts?: import("./relayQuestionDrafts.js").RelayQuestionDrafts;
  /** Read-only room catalog and room-log viewer; present only with `roomBrowser`. */
  roomBrowser?: RoomBrowser;
  /** CLI rooms not being viewed that have unread output or pending approvals. */
  roomAttention?: RoomAttention[];
  roomApprovalReview?: Omit<ReturnType<typeof useRoomApprovalReview>, "observe">;
  /** Child Sessions and controls for the selected live native child. */
  subagents?: RemoteSubagents;
  permissionMode: PermissionMode;
  runtimeModels?: MobileRuntimeModel[];
  composerApproval?: ReturnType<
    typeof import("./useComposerCatalog.js").useComposerCatalog
  >["composerApproval"];
  composerChanging?: boolean;
  refreshComposer?: (force?: boolean) => void;
  composerCatalog?: import("@cjhyy/code-shell-core").MobileComposerCatalog;
  nativeModelSelection?: boolean;
  /** The connected computer takes larger files in resumable chunks. */
  largeUploads?: import("@cjhyy/code-shell-core").MobileLargeUploads;
  runtimeModelsLoading?: boolean;
  runtimeModelsError?: string;
  refreshRuntimeModels?: (sessionId?: string, force?: boolean) => void;
  nativeModelCatalog?: Extract<MobileServerEvent, { type: "runtime.models.ok" }>["nativeCatalog"];
  loading: {
    sessions: boolean;
    sessionHistory: boolean;
    /** Internal: the room.list fetch that resolves `activeRoom`'s metadata for a
     *  bound CC session. No user-facing room list consumes this. */
    rooms: boolean;
    projects: boolean;
    roomOpening: boolean;
    ccSessions: boolean;
  };
  notice?: string;
  historyHasEarlier?: boolean;
  historyLoadingEarlier?: boolean;
  historyEarlierError?: string;
  loadEarlierHistory?: () => Promise<void>;
  reloadHistory?: () => void;
  logout: () => void | Promise<boolean>;
  /** Reconnect immediately instead of waiting for the next backoff retry. */
  reconnectNow: () => void;
  // actions
  roomDraftAuthority?: string;
  roomWriter?: import("./roomRecovery.js").WriterCheck;
  checkRoomWriter?: () => Promise<void>;
  checkDelivery?: (
    kind: "session" | "room",
    id: string,
    inputId: string,
  ) => Promise<"accepted" | "rejected" | "missing" | "unknown">;
  /** Resolves true once the host accepted the message. */
  sendChat: (input: {
    guideRunId?: string;
    goalInput?: import("@cjhyy/code-shell-core").MobileGoalInput;
    turnModel?: import("@cjhyy/code-shell-core").MobileTurnModel;
    command?: import("@cjhyy/code-shell-core").MobileCommandIntent;
    text: string;
    attachments: MobileComposerAttachment[];
    modelKey?: string;
    nativeConnectionId?: string;
    /** The Session's model (`null`: none) when `modelKey` or `nativeConnectionId` was
     *  picked. The pick then becomes the Session's model before the message goes out,
     *  unless someone changed it to another one meanwhile. */
    expectedModel?: string | null;
    permissionMode?: PermissionMode;
    modelTraceSource?: string;
    /** Retry an earlier intent whose delivery could not be confirmed. The host
     *  ignores an ID it already recorded, so the task never runs twice. */
    clientMessageId?: string;
    /** The conversation displayed by a session-bound composer. */
    expectedSessionId?: string;
    expectedDraftKey?: string;
    expectedRoomId?: string;
    /** The frame reached the socket but neither acceptance nor rejection
     *  arrived (lost connection or timeout): the host may have run it.
     *  A room may never be able to tell. `forget` ends its wait for an answer. */
    onUncertain?: (clientMessageId: string, forget?: () => void) => void;
    checkOnly?: boolean;
    onRetryable?: (clientMessageId: string) => void;
    /** The user sends again, under the original key, after the Host answered it has no record of it. */
    resend?: boolean;
    onLateReceipt?: (clientMessageId: string, accepted: boolean) => void;
    onRetired?: () => void;
    /** This attempt was not sent or was explicitly rejected by the host.
     *  Does not settle the delivery of an earlier uncertain attempt. */
    onRejected?: (reason: string) => void;
    /** Ends an upload that is still in progress. Nothing was submitted by then. */
    cancelUpload?: AbortSignal;
    /** The connection, or leaving the conversation, ended the upload or came between it and
     *  the message. Nothing was submitted, and the same key and files continue with what
     *  already arrived. `part` is missing when this attempt never reached the computer. */
    onUploadPaused?: (clientMessageId: string, part?: MobileUploadPart) => void;
    /** Resumable uploads only. `waiting`: the connection is gone and will be continued. */
    onUploadProgress?: (progress: MobileUploadProgress) => void;
  }) => Promise<boolean>;
  stopRun: () => void;
  selectSession: (id: string) => boolean;
  newSession: (
    target?: MobileSessionCreateTarget,
    name?: string,
    defaultMode?: PermissionMode | "desktop",
    bot?: import("@cjhyy/code-shell-core/session-v2").BotStart,
  ) => boolean;
  /** Omit roots to refresh the current scope; [] selects all projects. */
  refreshSessions: (cwds?: string[]) => void;
  respondApproval: (
    requestId: string,
    decision: "approve" | "reject",
    opts?: {
      reason?: string;
      answer?: string;
      scope?: ApprovalScope;
      pathScope?: ApprovalPathScope;
    },
  ) => void;
  /** Drop a model question's auto-resolve deadline (一直等). Resolves once the
   *  request is republished without one; rejects when that did not happen. */
  keepWaitingApproval: (requestId: string) => Promise<void>;
  setPermissionMode: (mode: PermissionMode) => void;
  goalControlBusy: boolean;
  goalConsent?: NonNullable<ReturnType<typeof useRemoteGoalConsent>["consent"]>;
  replyGoalConsent?: ReturnType<typeof useRemoteGoalConsent>["reply"];
  extendGoal: (sessionId: string) => void;
  clearGoal: (sessionId: string) => void;
  /** Leave the bound CC session (drops the room binding, clears the feed). */
  leaveRoom: () => void;
  // cc rooms (external claude CLI sessions, per selected project)
  activeProjectCwd: string | null;
  activeProjectId: string | null;
  selectProject: (projectIdOrCwd: string, options?: { replacingDraft?: boolean }) => void;
  ccSessions: CcDiscoveredSession[];
  ccSessionsTotal?: number;
  loadAllCcSessions?: () => void;
  ccProbe: { available: boolean; reason?: string } | null;
  /** Selected CC CLI (Claude Code / Codex). Switching re-probes + re-lists. */
  ccCliKind: CcCliKind;
  setCcCliKind: (kind: CcCliKind) => void;
  /** Without `mode` the Host keeps the room's mode, else the mode the CLI last ran the session in. */
  openCcSession: (sessionId: string, cwd: string, mode?: PermissionMode, kind?: CcCliKind) => void;
  /** Start a new Host-hosted CLI conversation (roomCreate capability), then view it. */
  createCcRoom?: (cwd: string, kind: CcCliKind, mode?: PermissionMode) => void;
  ccRoomCreateSupported?: boolean;
  /** This tab's room.create, until the Host answers. */
  ccRoomCreating?: CcRoomCreateRequest;
  /** Restart the viewed CLI room under another mode (Host may require approval). */
  setCcRoomPermissionMode?: (mode: PermissionMode) => void;
  /** This tab's in-flight CLI open / mode switch, until the Host answers. */
  ccModeRequest?: {
    /** Absent: an open that keeps the Host's mode. */
    mode?: PermissionMode;
    switching: boolean;
    modelKey?: string | null;
    takeOver?: true;
  };
  /** Take over the viewed observe-only CLI session (Desktop's 继续对话 / 接管). */
  takeOverCcRoom?: () => void;
  /** Why the Host refused this tab's last take-over of the viewed room. */
  ccTakeOverError?: string;
  ccRoomModelSelection?: boolean;
  /** Changes only this room model, preserving the Host's current permission mode. */
  setCcRoomModel?: (modelKey: string | null) => void;
  respondCcApproval: (roomId: string, requestId: string, decision: CcApprovalDecision) => void;
  /** Shared Desktop terminals ride this socket outside the chat state. */
  terminal: RemoteTerminalChannel;
  /** The Host owns a pending-turn FIFO (turnQueue capability). */
  turnQueueSupported?: boolean;
  /** Host-authoritative pending turns of the active session or CLI room. */
  turnQueue?: MobileTurnQueueState;
  copyQueuedText?: (entryId: string) => Promise<string>;
  moveQueuedTurn?: (entryId: string, to: number) => void;
  cancelQueuedTurn?: (entryId: string) => void;
  retryQueuedTurn?: (entryId: string) => void;
  resumeTurnQueue?: () => void;
  clearTurnQueue?: () => void;
  guideRunId?: string;
  guideQueued?: () => void;
}

export type MobileSessionCreateTarget =
  | { projectId: string; rootId?: string }
  | { projectId: null }
  | string
  | null;
