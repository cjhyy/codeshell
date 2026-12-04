import { useRemoteGoalControls } from "./useRemoteGoalControls.js";
import { RemoteTerminalChannel } from "./remoteTerminalChannel.js";
import {
  prepareCcRoomSettingChange,
  type CcRoomOpenRequest,
  type CcRoomSettingSelection,
} from "./ccRoomSettingsRequests.js";
import { localDeadline } from "../remote-deadline.js";
import { RoomHistoryAccumulator } from "../lib/roomHistory.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MobileServerEvent,
  MobileSessionMeta,
  MobileProjectMeta,
  RoomPublic,
  MobileRemotePermissionMode as PermissionMode,
  ApprovalScope,
  ApprovalPathScope,
  CcDiscoveredSession,
  MobileImageBase,
  OutputHistoryRecoveryAcceptance,
  OutputHistoryRecoveryPlan,
  OutputHistoryRecoveryResult,
  MobileHistoryDetail,
  MobileTurnQueueState,
} from "@cjhyy/code-shell-core";
import {
  QueuedLocalMessages,
  activeTurnQueueTarget,
  applyTurnQueueState,
  turnQueueKey,
  type TurnQueueStates,
} from "./turnQueueState.js";
import { initialChatState, type ChatState } from "../lib/streamReducer.js";
import { useBatchedChatReducer } from "./remoteChatReducer.js";
import { t } from "../i18n/translate.js";
import { summarizeApproval, type Risk } from "../lib/riskClassify.js";
import {
  roomMsgToEvent,
  roomHistoryToEvents,
  ccHistoryToEvents,
  extractAskUserOptions,
  recommendedAskAnswer,
  recommendedAskLabels,
} from "../lib/messageMappers.js";
import { projectForCwd } from "../lib/format.js";
import { MobileOutputClient } from "./mobileOutputClient.js";
import { HistoryReadBusyError } from "./mobileHistoryReadQueue.js";
import type { MobileRecoveryProgress } from "../lib/mobileOutputRecovery.js";
import { MobileHistoryRecoveryRequests } from "./mobileHistoryRecoveryRequests.js";
import { useRemoteSocket, type ConnStatus } from "./useRemoteSocket.js";
import { roomsThatStopped, SentRoomApprovals, useRoomAttention } from "./roomAttention.js";
import {
  RoomHistoryPager,
  roomHistoryHasEarlier,
  type RoomHistoryWindow,
} from "./roomHistoryPaging.js";
import type { RoomAttention } from "./roomAttention.js";
import {
  useRemoteSubagents,
  useSubagentNavigation,
  type RemoteSubagents,
} from "./useRemoteSubagents.js";
import {
  prepareMobileAttachments,
  type MobileComposerAttachment,
  type MobileUploadTicket,
} from "../lib/mobileAttachments.js";
import {
  filterNewRoomMessages,
  clearUnreadSession,
  markSessionUnread,
  markRoomSeqApplied,
  maxRoomSeq,
  alignSessionEpoch,
  pruneUnreadSessions,
  rawApprovalResolvedRoute,
  approvalMatchesRoute,
  approvalRouteKey,
  roomMessageSeq,
  selectSessionReplayEntries,
  type SessionReplayEntry,
  type SessionStreamCursor,
  type ApprovalRoute,
} from "./remoteAppSync.js";
import { remotePlatform } from "../lib/platform.js";

/** The host explicitly refused a message, so it was not admitted. */
class MessageRejectedError extends Error {}
/** A recovery invalidated delivery authority; the content must remain a manual draft. */
class MessageRetiredError extends Error {}

/** Which external coding-CLI the CC pane drives. Mirrors desktop CCRoomView. */
export type CcCliKind = "claude-code" | "codex";
export type MobileRuntimeModel = Extract<
  MobileServerEvent,
  { type: "runtime.models.ok" }
>["models"][number];

export interface PendingApproval {
  requestId: string;
  sessionId?: string;
  connectionId?: string;
  generation?: number;
  /** Deadline translated to the local clock from the Host delivery timestamp. */
  expiresAt?: number;
  /** Set for cc-room (external claude CLI) approvals — routes the response via
   *  respondCcApproval(roomId, …) instead of the session approval path. */
  roomId?: string;
  /** The Host refused the response sent for this card; it can be answered again. */
  error?: string;
  toolName: string;
  description: string;
  summary: string;
  risk: Risk;
  /** AskUser options, when this is an AskUser approval. */
  options?: string[];
  /** When true, the user must pick an option (no free text). */
  optionsOnly?: boolean;
  /** CLI AskUserQuestion asking several questions in one request. They are
   *  answered together: the request accepts exactly one response. */
  questions?: Array<{ question: string; header?: string; options: string[]; multiSelect: boolean }>;
  /** A nonblocking question remains answerable after the run ends. */
  asynchronous?: boolean;
  /** A model question: Skip declines it without an answer (no 拒绝 semantics). */
  skippable?: boolean;
  /** Its `expiresAt` auto-resolves unless the user keeps waiting (一直等). */
  keepWaitable?: boolean;
  /** What a timeout picks; absent means the question is skipped. */
  recommended?: string;
  /** Each recommended option label (a multi-select default joins several). */
  recommendedOptions?: string[];
  /** True for path-scoped tools (Read/Edit/Write/…) → show file/dir scope. */
  pathScoped: boolean;
  /** Host-generated card (not a CLI tool call): a one-time room mode approval. */
  purpose?: "room-permission-mode";
}

export interface RemoteApp {
  reauthenticate?: () => void;
  mobilePush?: {
    enabled: boolean;
    update(
      registration: { platform: "ios" | "android"; token: string } | null,
      refresh?: true,
    ): Promise<boolean>;
  };
  status: ConnStatus;
  accessRequired?: boolean;
  accountAccessRequired?: boolean;
  accountEntryUrl?: string;
  logoutError?: string;
  deviceName: string;
  chat: ChatState;
  sessions: MobileSessionMeta[];
  sessionsHasMore?: boolean;
  loadMoreSessions?: () => void;
  unreadSessionIds: ReadonlySet<string>;
  activeSessionId?: string;
  /** User navigation changes this; asynchronously binding a new session does not. */
  conversationRevision: number;
  /** Increments when this browser's pending session creation fails or loses its connection. */
  sessionCreationFailures?: number;
  /** A never-submitted draft needs a new Host selection after reconnecting. */
  emptySessionReplacement?: {
    fromSessionId: string;
    toSessionId?: string;
    status: "pending" | "failed" | "complete";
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
  /** CLI rooms not being viewed that have unread output or pending approvals. */
  roomAttention?: RoomAttention[];
  /** Child Sessions and controls for the selected live native child. */
  subagents?: RemoteSubagents;
  permissionMode: PermissionMode;
  runtimeModels?: MobileRuntimeModel[];
  nativeModelSelection?: boolean;
  runtimeModelsLoading?: boolean;
  runtimeModelsError?: string;
  refreshRuntimeModels?: () => void;
  loading: {
    sessions: boolean;
    sessionHistory: boolean;
    /** Internal: the room.list fetch that resolves `activeRoom`'s metadata for a
     *  bound CC session. No user-facing room list consumes this. */
    rooms: boolean;
    projects: boolean;
    roomHistory: boolean;
    ccSessions: boolean;
  };
  notice?: string;
  sessionHistoryProgress?: MobileRecoveryProgress;
  historyHasEarlier?: boolean;
  historyLoadingEarlier?: boolean;
  historyEarlierError?: string;
  loadEarlierHistory?: () => Promise<void>;
  loadHistoryDetail?: (ref: string) => Promise<MobileHistoryDetail>;
  reloadHistory?: () => void;
  outputHistoryFailed?: boolean;
  outputHistoricalGap?: boolean;
  outputRecoveryIdentity?: string;
  getSessionOutputRecoveryPlan?: (sessionId: string) => Promise<OutputHistoryRecoveryPlan>;
  applySessionOutputRecovery?: (
    sessionId: string,
    acceptance: OutputHistoryRecoveryAcceptance,
  ) => Promise<OutputHistoryRecoveryResult>;
  logout: () => void;
  /** Reconnect immediately instead of waiting for the next backoff retry. */
  reconnectNow: () => void;
  // actions
  /** Resolves true once the host accepted the message. */
  sendChat: (input: {
    text: string;
    attachments: MobileComposerAttachment[];
    modelKey?: string;
    nativeConnectionId?: string;
    permissionMode?: PermissionMode;
    modelTraceSource?: string;
    /** Retry an earlier intent whose delivery could not be confirmed. The host
     *  ignores an ID it already recorded, so the task never runs twice. */
    clientMessageId?: string;
    /** The conversation displayed by a session-bound composer. */
    expectedSessionId?: string;
    /** The frame reached the socket but neither acceptance nor rejection
     *  arrived (lost connection or timeout): the host may have run it. */
    onUncertain?: (clientMessageId: string) => void;
    onRetired?: () => void;
    /** This attempt was not sent or was explicitly rejected by the host.
     *  Does not settle the delivery of an earlier uncertain attempt. */
    onRejected?: (reason: string) => void;
  }) => Promise<boolean>;
  stopRun: () => void;
  selectSession: (id: string) => boolean;
  newSession: (target?: MobileSessionCreateTarget, name?: string) => boolean;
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
  extendGoal: (sessionId: string) => void;
  clearGoal: (sessionId: string) => void;
  /** Leave the bound CC session (drops the room binding, clears the feed). */
  leaveRoom: () => void;
  // cc rooms (external claude CLI sessions, per selected project)
  activeProjectCwd: string | null;
  activeProjectId: string | null;
  selectProject: (projectIdOrCwd: string) => void;
  ccSessions: CcDiscoveredSession[];
  ccSessionsTotal?: number;
  loadAllCcSessions?: () => void;
  ccProbe: { available: boolean; reason?: string } | null;
  /** Selected CC CLI (Claude Code / Codex). Switching re-probes + re-lists. */
  ccCliKind: CcCliKind;
  setCcCliKind: (kind: CcCliKind) => void;
  openCcSession: (sessionId: string, cwd: string, mode: PermissionMode, kind?: CcCliKind) => void;
  /** Restart the viewed CLI room under another mode (Host may require approval). */
  setCcRoomPermissionMode?: (mode: PermissionMode) => void;
  /** This tab's in-flight CLI open / mode switch, until the Host answers. */
  ccModeRequest?: {
    mode: PermissionMode;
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
  cancelQueuedTurn?: (entryId: string) => void;
  retryQueuedTurn?: (entryId: string) => void;
  resumeTurnQueue?: () => void;
  clearTurnQueue?: () => void;
}

type CcApprovalDecision = Extract<
  import("@cjhyy/code-shell-core").MobileClientEvent,
  { type: "ccRoom.respondApproval" }
>["decision"];

export type MobileSessionCreateTarget =
  | { projectId: string; rootId?: string }
  | { projectId: null }
  | string
  | null;

/** Tools whose grants can be remembered with a path scope (file/dir). */
/** How long a 一直等 waits for Core's deadline-free republish before it reports failure. */
const KEEP_WAITING_ACK_MS = 15_000;

const PATH_SCOPED = new Set([
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "ApplyPatch",
]);

export interface RemoteAppOptions {
  /** Browser host features may observe notifications without opening a second
   * transport or changing the session/room reducer's ownership. */
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  /** Keep navigation across projects independent of the selected conversation.
   * Omitted for legacy clients whose session catalog follows the selected project. */
  sessionCatalog?: "all";
}

export function useRemoteApp(options: RemoteAppOptions = {}): RemoteApp {
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // Token deltas are batched per frame; flush before any other inbound message.
  const [chat, dispatchChat, streamBatcher] = useBatchedChatReducer(initialChatState);
  const [sessions, setSessions] = useState<MobileSessionMeta[]>([]);
  const [sessionsHasMore, setSessionsHasMore] = useState(false);
  const sessionListCursorRef = useRef<string | null>(null);
  const sessionListScopeRef = useRef<string[] | undefined>(undefined);
  const sessionListSequenceRef = useRef(0);
  const sessionListPagedRef = useRef(false);
  const sessionListRequestRef = useRef<{ requestId: string; append: boolean } | undefined>(
    undefined,
  );
  const sessionCatalogIdentityRef = useRef<string | undefined>(undefined);
  const clearSessionCatalog = useCallback(() => {
    setSessions([]);
    setSessionsHasMore(false);
    sessionListCursorRef.current = null;
    sessionListRequestRef.current = undefined;
  }, []);
  const [runtimeModels, setRuntimeModels] = useState<MobileRuntimeModel[]>([]);
  const [nativeModelSelection, setNativeModelSelection] = useState(false);
  const nativeModelSelectionRef = useRef(false);
  const [ccRoomModelSelection, setCcRoomModelSelection] = useState(false);
  const ccRoomModelSelectionRef = useRef(false);
  const [turnQueueSupported, setTurnQueueSupported] = useState(false);
  const turnQueueSupportedRef = useRef(false);
  const [turnQueues, setTurnQueues] = useState<TurnQueueStates>({});
  const turnQueuesRef = useRef<TurnQueueStates>(turnQueues);
  const queuedLocalMessagesRef = useRef(new QueuedLocalMessages());
  const [runtimeModelsLoading, setRuntimeModelsLoading] = useState(false);
  const [runtimeModelsError, setRuntimeModelsError] = useState<string>();
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => new Set());
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  const [sessionCreationFailures, setSessionCreationFailures] = useState(0);
  const [activeSessionCwd, setActiveSessionCwd] = useState<string | null | undefined>();
  const [rooms, setRooms] = useState<RoomPublic[]>([]);
  const roomsRef = useRef<RoomPublic[]>(rooms);
  roomsRef.current = rooms;
  const [projects, setProjects] = useState<MobileProjectMeta[]>([]);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const [activeRoomId, setActiveRoomId] = useState<string | undefined>();
  // activeRoomId via ref so socket callbacks see the latest value.
  const activeRoomIdRef = useRef<string | undefined>(undefined);
  activeRoomIdRef.current = activeRoomId;
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const { attention: roomAttention, observe: observeRoomAttention, viewing } = useRoomAttention();
  const sentCcApprovalsRef = useRef(new SentRoomApprovals<PendingApproval>());
  const [roomHistory, setRoomHistory] = useState<RoomHistoryWindow>();
  const [roomPager] = useState(() => new RoomHistoryPager(setRoomHistory));
  const subagents = useRemoteSubagents(
    useCallback(
      (event: import("@cjhyy/code-shell-core").MobileClientEvent) =>
        sendRef.current?.(event) ?? false,
      [],
    ),
  );
  const observeSubagents = subagents.observe;
  const approvalsRef = useRef(approvals);
  approvalsRef.current = approvals;
  const submittingAsyncApprovalsRef = useRef(new Set<string>());
  /** Synchronous approvals whose card was consumed on send. A correlated
   *  delivery error asks Main to replay them if Core still holds the request. */
  const submittedApprovalsRef = useRef(new Set<string>());
  const retiredApprovalsRef = useRef(new Set<string>());
  const settledApprovalRoutesRef = useRef(new Set<string>());
  /** In-flight 一直等 requests, settled by the deadline-free republish or an error. */
  const keepWaitingRef = useRef(
    new Map<string, { resolve: () => void; reject: (error: Error) => void }>(),
  );
  const requestActiveResyncRef = useRef<() => void>(() => undefined);
  // The SELECTED project (one-true-source for "what am I looking at"), distinct
  // from activeSessionCwd which is derived from the bound session. Drives session
  // list filtering AND ccRoom.listSessions.
  const [activeProjectCwd, setActiveProjectCwd] = useState<string | null>(null);
  const activeProjectCwdRef = useRef(activeProjectCwd);
  activeProjectCwdRef.current = activeProjectCwd;
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  // Which external CLI the CC pane is showing (Claude Code or Codex). Switching
  // re-probes + re-lists for that CLI (mirrors desktop CCRoomView's cliKind).
  const [ccCliKind, setCcCliKind] = useState<CcCliKind>("claude-code");
  const ccCliKindRef = useRef<CcCliKind>(ccCliKind);
  ccCliKindRef.current = ccCliKind;
  // External-CLI sessions discovered for activeProjectCwd (under ccCliKind).
  const [ccSessions, setCcSessions] = useState<CcDiscoveredSession[]>([]);
  const [ccSessionsTotal, setCcSessionsTotal] = useState(0);
  const ccShowAllRef = useRef(false);
  const [ccProbe, setCcProbe] = useState<{ available: boolean; reason?: string } | null>(null);
  /** socket.send via ref — onServerEvent is created BEFORE the socket (it's the
   *  socket's callback), so it can't close over `socket` directly. */
  const sendRef = useRef<
    | ((
        e: import("@cjhyy/code-shell-core").MobileClientEvent,
        expectedGeneration?: number,
      ) => boolean)
    | null
  >(null);
  const [pushEnabled, setPushEnabled] = useState<boolean>();
  const pushRequest = useRef<{ id: string; finish: (ok: boolean) => void } | undefined>(undefined);
  const updatePush = useCallback(
    (
      registration: { platform: "ios" | "android"; token: string } | null,
      refresh?: true,
    ): Promise<boolean> => {
      pushRequest.current?.finish(false);
      const id =
        globalThis.crypto?.randomUUID?.() ??
        `push-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return new Promise((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          if (pushRequest.current?.id === id) pushRequest.current = undefined;
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false), 15000);
        pushRequest.current = { id, finish };
        if (!sendRef.current?.({ type: "push.set", requestId: id, registration, refresh }))
          finish(false);
      });
    },
    [],
  );
  const connectionGenerationRef = useRef(0);
  /** Image PUTs in flight; a lost connection aborts them so sending recovers. */
  const uploadAbortsRef = useRef(new Set<AbortController>());
  const uploadWaitersRef = useRef(
    new Map<
      string,
      {
        resolve: (ticket: MobileUploadTicket) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
        connectionGeneration: number;
      }
    >(),
  );
  const conversationRevisionRef = useRef(0);
  const socketOnlineRef = useRef(false);
  const historyWindowRef = useRef<
    | { sessionId: string; id: string; hasEarlier: boolean; loading?: boolean; error?: string }
    | undefined
  >(undefined);
  const [historyWindow, setHistoryWindow] = useState<typeof historyWindowRef.current>();
  const [historyProgress, setHistoryProgress] = useState<{
    sessionId: string;
    progress: MobileRecoveryProgress;
  }>();
  const [outputHistory, setOutputHistory] = useState<{
    sessionId: string;
    failed: boolean;
    historicalGap?: boolean;
  }>();
  const recoveryFencesRef = useRef(new Set<string>());
  const outputWriteGenerationRef = useRef(0);
  const applyingHistoryRef = useRef<string | undefined>(undefined);
  const [historyRecovery] = useState(
    () =>
      new MobileHistoryRecoveryRequests({
        send: (event) => sendRef.current?.(event) ?? false,
        current: () => ({
          sessionId: boundSessionRef.current,
          roomId: activeRoomIdRef.current,
          revision: conversationRevisionRef.current,
          generation: connectionGenerationRef.current,
          online: socketOnlineRef.current,
        }),
      }),
  );
  useEffect(() => () => historyRecovery.cancel(), [historyRecovery]);
  // A first send can use the Host's implicit session. Once an uncertain reply
  // identifies it, pin retries to that session even if the Host's selection moves.
  const uncertainMessageSessionsRef = useRef(new Map<string, string>());
  // Keep the exact prepared descriptors for an unconfirmed intent. Re-uploading
  // the same File creates a new uploadId and would change the Host fingerprint.
  const preparedMessagesRef = useRef(
    new Map<
      string,
      {
        signature: string;
        sessionId?: string;
        roomId?: string;
        sources: MobileComposerAttachment[];
        attachments: Awaited<ReturnType<typeof prepareMobileAttachments>>;
      }
    >(),
  );
  // A room's send owns its settings while attachments are preparing, and
  // preparedMessages keeps the fence until admission is confirmed or refused.
  const preparingRoomInputsRef = useRef(new Map<string, number>());
  const hasPendingRoomInput = useCallback(
    (roomId: string) =>
      preparingRoomInputsRef.current.has(roomId) ||
      [...preparedMessagesRef.current.values()].some((message) => message.roomId === roomId),
    [],
  );
  const pendingCreateRef = useRef<{
    clientRequestId: string;
    permissionMode: PermissionMode;
    target: MobileSessionCreateTarget;
    replacesSessionId?: string;
    conversationRevision: number;
    connectionGeneration: number;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const unsentCreatedSessionRef = useRef<{
    sessionId: string;
    generation: number;
    target: MobileSessionCreateTarget;
  } | null>(null);
  const replacementSourceRef = useRef<typeof unsentCreatedSessionRef.current>(null);
  const [emptySessionReplacement, setEmptySessionReplacementState] =
    useState<RemoteApp["emptySessionReplacement"]>();
  const emptySessionReplacementRef = useRef<RemoteApp["emptySessionReplacement"]>(undefined);
  const setEmptySessionReplacement = useCallback((value: RemoteApp["emptySessionReplacement"]) => {
    emptySessionReplacementRef.current = value;
    setEmptySessionReplacementState(value);
  }, []);
  const messageAckWaitersRef = useRef(
    new Map<
      string,
      {
        /** "queued": admitted to the Host FIFO; it has not run yet. */
        resolve: (outcome?: "queued") => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
        connectionGeneration: number;
        conversationRevision: number;
      }
    >(),
  );
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>("default");
  const permissionModeRef = useRef<PermissionMode>("default");
  const creationPermissionEchoRef = useRef<{ sessionId: string; mode: PermissionMode } | null>(
    null,
  );
  /** Transient banner message (errors, room-missing, …). Auto-clears. */
  const [notice, setNoticeState] = useState<string | undefined>();
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const noticeMounted = useRef(true);
  useEffect(() => {
    noticeMounted.current = true;
    return () => {
      noticeMounted.current = false;
      if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    };
  }, []);
  const setNotice = useCallback((msg: string) => {
    if (!noticeMounted.current) return;
    setNoticeState(msg);
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => {
      if (!noticeMounted.current) return;
      noticeTimer.current = undefined;
      setNoticeState(undefined);
    }, 5000);
  }, []);
  const failSessionCreation = useCallback((clientRequestId?: string): boolean => {
    const pending = pendingCreateRef.current;
    if (!pending || (clientRequestId && pending.clientRequestId !== clientRequestId)) return false;
    clearTimeout(pending.timer);
    pendingCreateRef.current = null;
    if (
      pending.replacesSessionId &&
      emptySessionReplacementRef.current?.fromSessionId === pending.replacesSessionId
    )
      setEmptySessionReplacement({ fromSessionId: pending.replacesSessionId, status: "failed" });
    setSessionCreationFailures((value) => value + 1);
    return true;
  }, []);
  const beginMobileUpload = useCallback(
    (metadata: MobileImageBase, expectedGeneration: number): Promise<MobileUploadTicket> => {
      return new Promise((resolve, reject) => {
        if (!sendRef.current) {
          reject(new Error("Remote connection is unavailable"));
          return;
        }
        const previous = uploadWaitersRef.current.get(metadata.clientId);
        if (previous) {
          clearTimeout(previous.timer);
          previous.reject(new Error("Attachment upload was replaced"));
        }
        const timer = setTimeout(() => {
          uploadWaitersRef.current.delete(metadata.clientId);
          reject(new Error("Attachment upload ticket timed out"));
        }, 10_000);
        uploadWaitersRef.current.set(metadata.clientId, {
          resolve,
          reject,
          timer,
          connectionGeneration: expectedGeneration,
        });
        if (
          !sendRef.current({ type: "attachment.upload.begin", ...metadata }, expectedGeneration)
        ) {
          uploadWaitersRef.current.delete(metadata.clientId);
          clearTimeout(timer);
          reject(new Error("Remote connection changed before upload ticket request"));
        }
      });
    },
    [],
  );

  const waitForMessageAck = useCallback(
    (
      clientMessageId: string,
      connectionGeneration: number,
      conversationRevision: number,
    ): Promise<"queued" | undefined> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          messageAckWaitersRef.current.delete(clientMessageId);
          reject(new Error("Message acknowledgement timed out"));
        }, 15_000);
        messageAckWaitersRef.current.set(clientMessageId, {
          resolve,
          reject,
          timer,
          connectionGeneration,
          conversationRevision,
        });
      }),
    [],
  );

  const settleMessageAck = useCallback(
    (clientMessageId: string, error?: Error, outcome?: "queued"): void => {
      const waiter = messageAckWaitersRef.current.get(clientMessageId);
      if (!waiter) return;
      messageAckWaitersRef.current.delete(clientMessageId);
      clearTimeout(waiter.timer);
      if (error) waiter.reject(error);
      else waiter.resolve(outcome);
    },
    [],
  );

  useEffect(
    () => () => {
      clearTimeout(pendingCreateRef.current?.timer);
      pendingCreateRef.current = null;
      for (const upload of uploadAbortsRef.current) upload.abort(new Error("Remote app closed"));
      uploadAbortsRef.current.clear();
      for (const waiter of uploadWaitersRef.current.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Remote app closed"));
      }
      uploadWaitersRef.current.clear();
      for (const waiter of messageAckWaitersRef.current.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Remote app closed"));
      }
      messageAckWaitersRef.current.clear();
      preparedMessagesRef.current.clear();
    },
    [],
  );
  /** Which session id the chat view is bound to (for filtering live stream). */
  const boundSessionRef = useRef<string | undefined>(undefined);
  /** Observed/applied cursors always belong to the same Main process epoch. */
  const sessionCursorsRef = useRef<Map<string, SessionStreamCursor>>(new Map());
  /** A newly selected epoch must load its durable history before live recovery. */
  const epochHistorySessionRef = useRef<string | undefined>(undefined);
  const sessionCursor = useCallback((sessionId: string): SessionStreamCursor => {
    let cursor = sessionCursorsRef.current.get(sessionId);
    if (!cursor) {
      cursor = { appliedSeq: 0, observedSeq: 0, awaitingSnapshot: false };
      sessionCursorsRef.current.set(sessionId, cursor);
    }
    return cursor;
  }, []);
  /** Highest room message seq seen per active room. Used as room.history cursor. */
  const lastRoomSeqRef = useRef<Map<string, number>>(new Map());
  /** Recent room seqs already folded into the reducer, for idempotent history/live merge. */
  const roomCatchupRef = useRef<
    | {
        roomId: string;
        requestId: string;
        pager: RoomHistoryAccumulator;
        live: Map<number, unknown>;
        failed?: boolean;
      }
    | undefined
  >(undefined);
  const roomRequestCounterRef = useRef(0);
  const appliedRoomSeqsRef = useRef<Map<string, Set<number>>>(new Map());
  /** The cc (external claude CLI) session id whose on-disk transcript is the
   *  backlog for the current room view. Set on ccRoom.opened, cleared whenever we
   *  switch to a plain session/room so late disk-history replies cannot replay
   *  into a different conversation. */
  const ccHistorySessionRef = useRef<string | undefined>(undefined);
  /** Cwd bound to the currently-open CC room. Project selection may change
   * independently while this room stays open, so reconnect must not derive the
   * subscription cwd from activeProjectCwd. */
  const ccHistoryCwdRef = useRef<string | undefined>(undefined);
  /** The single in-flight CLI open/mode-switch request of this tab. Replies are
   * matched by its requestId (sessionId for older hosts that do not echo it),
   * so a late reply to a superseded request can neither navigate nor overwrite
   * newer state. The conversation revision lets a reply that arrives after the
   * user navigated elsewhere be discarded instead of navigating back. */
  const pendingCcOpenRef = useRef<CcRoomOpenRequest | null>(null);
  const [ccModeRequest, setCcModeRequest] = useState<RemoteApp["ccModeRequest"]>(undefined);
  const [ccTakeOver, setCcTakeOver] = useState<{ roomId?: string; error: string }>();
  const ccBacklogLoadedRef = useRef(false);
  /** Which CLI the currently-open cc session belongs to — selects the on-disk
   *  history reader (claude vs codex rollout) for ccRoom.readHistory. Captured
   *  at open time so a later CLI switch can't misroute this session's backlog. */
  const ccHistoryKindRef = useRef<CcCliKind>("claude-code");
  const activeCwdRef = useRef<string | null | undefined>(undefined);
  const [loading, setLoading] = useState<RemoteApp["loading"]>({
    sessions: false,
    sessionHistory: false,
    rooms: false,
    projects: false,
    roomHistory: false,
    ccSessions: false,
  });

  const setLoadingKey = useCallback((key: keyof RemoteApp["loading"], value: boolean) => {
    setLoading((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
  }, []);

  const requestSessionList = useCallback(
    (append = false, cwds?: string[]) => {
      if (append && (!sessionListCursorRef.current || sessionListRequestRef.current)) return;
      const scope = optionsRef.current.sessionCatalog === "all" ? [] : cwds;
      if (scope !== undefined) {
        const next = scope.length ? [...new Set(scope)].sort() : undefined;
        if (JSON.stringify(next) !== JSON.stringify(sessionListScopeRef.current)) setSessions([]);
        sessionListScopeRef.current = next;
      }
      const cursor = append ? sessionListCursorRef.current : undefined;
      const requestId = `sessions-${++sessionListSequenceRef.current}-${globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
      sessionListRequestRef.current = { requestId, append };
      if (!append) {
        sessionListCursorRef.current = null;
        setSessionsHasMore(false);
      }
      setLoadingKey("sessions", true);
      if (
        !sendRef.current?.({
          type: "session.list",
          requestId,
          ...(cursor ? { cursor } : {}),
          ...(sessionListScopeRef.current ? { cwds: sessionListScopeRef.current } : {}),
        })
      ) {
        sessionListRequestRef.current = undefined;
        setLoadingKey("sessions", false);
      }
    },
    [setLoadingKey],
  );

  const clearApproval = useCallback((requestId: string, route?: ApprovalRoute) => {
    const target = route ?? { requestId };
    const matching = approvalsRef.current.filter((approval) =>
      approvalMatchesRoute(approval, target),
    );
    // Remember the complete worker route so a delayed replay cannot resurrect
    // a request already answered on desktop or in the originating IM chat.
    if (route?.sessionId) settledApprovalRoutesRef.current.add(approvalRouteKey(route));
    for (const approval of matching)
      settledApprovalRoutesRef.current.add(approvalRouteKey(approval));
    if (!route || matching.length || !approvalsRef.current.some((a) => a.requestId === requestId)) {
      submittingAsyncApprovalsRef.current.delete(requestId);
      submittedApprovalsRef.current.delete(requestId);
    }
    approvalsRef.current = approvalsRef.current.filter(
      (approval) => !approvalMatchesRoute(approval, target),
    );
    setApprovals((prev) => prev.filter((approval) => !approvalMatchesRoute(approval, target)));
  }, []);

  useEffect(() => {
    const deadlines = approvals.flatMap((approval) =>
      typeof approval.expiresAt === "number" ? [approval.expiresAt] : [],
    );
    if (!deadlines.length) return;
    const timer = setTimeout(
      () => {
        for (const approval of approvalsRef.current) {
          if (approval.expiresAt !== undefined && approval.expiresAt <= Date.now())
            clearApproval(approval.requestId, approval);
        }
      },
      Math.max(0, Math.min(...deadlines) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [approvals, clearApproval]);

  const rememberRoomMessages = useCallback(
    (roomId: string, messages: unknown[], latestSeq?: number) => {
      const current = lastRoomSeqRef.current.get(roomId) ?? 0;
      lastRoomSeqRef.current.set(roomId, maxRoomSeq(current, messages, latestSeq));
      for (const msg of messages) {
        const seq = roomMessageSeq(msg);
        if (seq !== undefined) markRoomSeqApplied(appliedRoomSeqsRef.current, roomId, seq);
      }
    },
    [],
  );

  const requestRoomCatchup = useCallback(
    (roomId: string, sinceSeq: number) => {
      const requestId = `room-history:${++roomRequestCounterRef.current}`;
      roomCatchupRef.current = {
        roomId,
        requestId,
        pager: new RoomHistoryAccumulator(sinceSeq),
        live: new Map(),
      };
      setLoadingKey("roomHistory", true);
      sendRef.current?.({
        type: "room.history",
        roomId,
        sinceSeq,
        page: true,
        requestId,
        limit: 200,
      });
    },
    [setLoadingKey],
  );

  const wrapSessionEvents = useCallback(
    (sessionId: string, events: unknown[]) =>
      events.map((event) => ({
        method: "agent/streamEvent",
        params: { sessionId, event },
      })),
    [],
  );

  const clearApprovalsIfTerminal = useCallback((events: unknown[]) => {
    if (
      events.some((event) => {
        const type = (event as { type?: unknown } | null)?.type;
        return type === "turn_complete" || type === "error";
      })
    ) {
      // Modern requests have a worker-owned deadline and resolution. A history
      // snapshot may replay an older terminal event after a live question was
      // restored; it cannot revoke that newer question's authority.
      const keep = (approval: PendingApproval) =>
        approval.asynchronous || approval.expiresAt !== undefined;
      approvalsRef.current = approvalsRef.current.filter(keep);
      setApprovals((prev) => prev.filter(keep));
    }
  }, []);

  const appendSessionEvents = useCallback(
    (sessionId: string, events: unknown[]) => {
      if (events.length === 0) return;
      dispatchChat({ kind: "append", events: wrapSessionEvents(sessionId, events) });
      clearApprovalsIfTerminal(events);
    },
    [clearApprovalsIfTerminal, wrapSessionEvents],
  );

  const clearSessionUnread = useCallback((sessionId?: string) => {
    setUnreadSessionIds((prev) => clearUnreadSession(prev, sessionId));
  }, []);

  const sessionCwdById = useMemo(() => {
    const out = new Map<string, string | null>();
    for (const s of sessions) out.set(s.id, s.cwd || null);
    return out;
  }, [sessions]);

  const addApproval = useCallback((a: PendingApproval) => {
    if (a.expiresAt === undefined) keepWaitingRef.current.get(a.requestId)?.resolve();
    if (retiredApprovalsRef.current.has(a.requestId)) return;
    if (settledApprovalRoutesRef.current.has(approvalRouteKey(a))) return;
    if (a.expiresAt !== undefined && a.expiresAt <= Date.now()) return;
    if (
      applyingHistoryRef.current &&
      (a.sessionId ?? boundSessionRef.current) === applyingHistoryRef.current
    ) {
      retiredApprovalsRef.current.add(a.requestId);
      return;
    }
    // Isolate to the bound session: an approval for some OTHER desktop session
    // must not pop on this phone's feed. If nothing is bound yet, auto-bind to
    // the approval's session (same first-coherent-conversation rule as streams)
    // so the request the user sees belongs to the conversation they're driving.
    if (activeRoomIdRef.current) return; // rooms don't surface chat approvals
    if (a.sessionId) {
      if (boundSessionRef.current && a.sessionId !== boundSessionRef.current) return;
      // A pending creation owns the unbound view; only its acceptance binds it.
      if (!boundSessionRef.current && pendingCreateRef.current) return;
      if (!boundSessionRef.current) {
        boundSessionRef.current = a.sessionId;
        setActiveSessionId(a.sessionId);
      }
    }
    setApprovals((prev) => {
      const existing = prev.find((p) => approvalRouteKey(p) === approvalRouteKey(a));
      if (!existing) return [...prev.filter((p) => p.requestId !== a.requestId), a];
      // The same request republished without a deadline (someone chose 一直等).
      if (existing.expiresAt === a.expiresAt && existing.keepWaitable === a.keepWaitable)
        return prev;
      return prev.map((p) =>
        p === existing ? { ...p, expiresAt: a.expiresAt, keepWaitable: a.keepWaitable } : p,
      );
    });
  }, []);

  const requestSessionHistory = useCallback(
    (sessionId: string, select = false) => {
      if (
        (select && !sendRef.current?.({ type: "session.select", sessionId })) ||
        !sendRef.current?.({ type: "session.history", sessionId })
      ) {
        setLoadingKey("sessionHistory", false);
        setNotice(t("mobile.notice.sessionRecoveryIncomplete"));
        return false;
      }
      return true;
    },
    [setLoadingKey, setNotice],
  );

  const outputClientRef = useRef<MobileOutputClient | null>(null);
  const outputClient = (outputClientRef.current ??= new MobileOutputClient({
    send: (event) => sendRef.current?.(event) ?? false,
    current: () => ({
      sessionId: boundSessionRef.current,
      roomId: activeRoomIdRef.current,
      revision: conversationRevisionRef.current,
    }),
    historyWindow: (sessionId, window) => {
      const previous = historyWindowRef.current;
      const value = window
        ? { sessionId, ...window }
        : previous?.sessionId === sessionId
          ? undefined
          : previous;
      historyWindowRef.current = value;
      setHistoryWindow(value);
    },
    prependHistory: (sessionId, items) =>
      dispatchChat({ kind: "prependHistory", sessionId, items }),
    progress: (sessionId, progress) =>
      setHistoryProgress((previous) =>
        progress
          ? { sessionId, progress }
          : previous?.sessionId === sessionId
            ? undefined
            : previous,
      ),
    commit: (sessionId, result) => {
      const cursor = sessionCursor(sessionId);
      cursor.epoch = result.snapshot.epoch;
      cursor.appliedSeq = result.snapshot.nextSeq - 1;
      cursor.observedSeq = cursor.appliedSeq;
      cursor.awaitingSnapshot = false;
      cursor.historyUnpaired = undefined;
      epochHistorySessionRef.current = undefined;
      recoveryFencesRef.current.delete(sessionId);
      setOutputHistory((previous) => ({
        sessionId,
        failed: false,
        historicalGap:
          (result.snapshot as { historicalGap?: true }).historicalGap ||
          (previous?.sessionId === sessionId && previous.historicalGap) ||
          undefined,
      }));
      dispatchChat({
        kind: "hydrate",
        chat: result.chat,
        verifiedInputIds: result.verifiedInputIds ?? result.view?.verifiedInputIds,
      });
      setLoadingKey("sessionHistory", false);
      setNoticeState(undefined);
    },
    legacy: (sessionId, events?: Record<string, unknown>[]) => {
      if (boundSessionRef.current !== sessionId || activeRoomIdRef.current) return;
      // An explicit repair must prove its new journal before writes resume.
      if (recoveryFencesRef.current.has(sessionId)) {
        setLoadingKey("sessionHistory", false);
        return;
      }
      if (events) {
        // The output client has joined every bounded, selected legacy page.
        // This proves saved display history, never a live output cursor.
        epochHistorySessionRef.current = undefined;
        const cursor = sessionCursor(sessionId);
        cursor.historyUnpaired = true;
        cursor.awaitingSnapshot = true;
        dispatchChat({ kind: "replay", events });
        dispatchChat({ kind: "stream_epoch_changed" });
        setNotice(t("mobile.notice.sessionRecoveryHistoryOnly"));
        setLoadingKey("sessionHistory", false);
        return;
      }
      epochHistorySessionRef.current = sessionId;
      sessionCursor(sessionId).historyUnpaired = true;
      requestSessionHistory(sessionId);
    },
    awaitingJournal: () => {
      // A selected live producer has no prior output. No read/request remains
      // pending while the user composes its first input.
      setLoadingKey("sessionHistory", false);
    },
    failed: (sessionId) => {
      recoveryFencesRef.current.add(sessionId);
      setOutputHistory((previous) => ({
        sessionId,
        failed: true,
        historicalGap: previous?.sessionId === sessionId ? previous.historicalGap : undefined,
      }));
      sessionCursor(sessionId).awaitingSnapshot = true;
      dispatchChat({ kind: "stream_epoch_changed" });
      setNotice(t("mobile.notice.sessionRecoveryIncomplete"));
      setLoadingKey("sessionHistory", false);
    },
  }));
  useEffect(() => () => outputClient.cancel(false), [outputClient]);

  const loadEarlierHistory = useCallback(async () => {
    if (activeRoomIdRef.current)
      return roomPager.load(activeRoomIdRef.current, (event) => sendRef.current?.(event) ?? false);
    const window = historyWindowRef.current;
    if (!window || window.loading || !window.hasEarlier)
      throw new Error(t("mobile.historyRecovery.detailUnavailable"));
    const current = () =>
      historyWindowRef.current?.sessionId === window.sessionId &&
      historyWindowRef.current?.id === window.id;
    historyWindowRef.current = { ...window, loading: true, error: undefined };
    setHistoryWindow(historyWindowRef.current);
    try {
      await outputClient.loadEarlier();
    } catch (error) {
      const message = t(
        error instanceof HistoryReadBusyError
          ? "mobile.historyRecovery.detailBusy"
          : "mobile.historyRecovery.detailUnavailable",
      );
      if (current()) {
        historyWindowRef.current = { ...historyWindowRef.current!, loading: false, error: message };
        setHistoryWindow(historyWindowRef.current);
      }
      throw new Error(message, { cause: error });
    } finally {
      if (current() && historyWindowRef.current?.loading) {
        historyWindowRef.current = { ...historyWindowRef.current, loading: false };
        setHistoryWindow(historyWindowRef.current);
      }
    }
  }, [outputClient, roomPager]);
  const loadHistoryDetail = useCallback(
    async (ref: string) => {
      try {
        return await outputClient.loadDetail(ref);
      } catch (error) {
        throw new Error(
          t(
            error instanceof HistoryReadBusyError
              ? "mobile.historyRecovery.detailBusy"
              : "mobile.historyRecovery.detailUnavailable",
          ),
          { cause: error },
        );
      }
    },
    [outputClient],
  );
  const reloadHistory = useCallback(() => {
    const sessionId = boundSessionRef.current;
    if (!socketOnlineRef.current || !sessionId || activeRoomIdRef.current) return;
    if (
      emptySessionReplacementRef.current &&
      emptySessionReplacementRef.current.status !== "complete"
    )
      return;
    if (
      unsentCreatedSessionRef.current?.sessionId === sessionId &&
      unsentCreatedSessionRef.current.generation === connectionGenerationRef.current
    )
      return;
    setLoadingKey("sessionHistory", true);
    if (!outputClient.begin(sessionId)) requestSessionHistory(sessionId, true);
  }, [outputClient, requestSessionHistory, setLoadingKey]);

  const goalControls = useRemoteGoalControls({
    sessionId: activeRoomId ? undefined : activeSessionId,
    epoch: conversationRevisionRef.current,
    selection: () => ({
      sessionId: activeRoomIdRef.current ? undefined : boundSessionRef.current,
      epoch: conversationRevisionRef.current,
    }),
    loading: loading.sessionHistory,
    blocked: !!activeSessionId && recoveryFencesRef.current.has(activeSessionId),
    chat,
    send: (event) => sendRef.current?.(event) ?? false,
    publish: (event, expected) => dispatchChat({ kind: "goalProjection", raw: event, expected }),
    notice: setNotice,
  });

  const terminal = useMemo(() => new RemoteTerminalChannel(), []);
  const onServerEvent = useCallback(
    (event: MobileServerEvent) => {
      streamBatcher.flush();
      if (event.type === "push.state") {
        if (pushRequest.current?.id === event.requestId) {
          if (event.state !== "failed") setPushEnabled(event.state === "enabled");
          pushRequest.current.finish(event.state !== "failed");
        }
        return;
      }
      if (terminal.accept(event)) return;
      const unsent = unsentCreatedSessionRef.current;
      const source = unsent ?? replacementSourceRef.current;
      if (
        source &&
        ((event.type === "session.stream" && event.sessionId === source.sessionId) ||
          (event.type === "session.list.ok" &&
            event.sessions.some((session) => session.id === source.sessionId)))
      ) {
        unsentCreatedSessionRef.current = null;
        replacementSourceRef.current = null;
        if (
          emptySessionReplacementRef.current?.status !== "complete" &&
          emptySessionReplacementRef.current?.fromSessionId === source.sessionId
        ) {
          if (pendingCreateRef.current?.replacesSessionId === source.sessionId) {
            clearTimeout(pendingCreateRef.current.timer);
            pendingCreateRef.current = null;
          }
          setEmptySessionReplacement(undefined);
          if (event.type === "session.list.ok")
            queueMicrotask(() => requestActiveResyncRef.current());
        }
      }
      if (
        event.type === "auth.ok" &&
        unsent &&
        boundSessionRef.current === unsent.sessionId &&
        !activeRoomIdRef.current
      ) {
        // This proves only an unused draft, not authority on the new socket.
        // Keep its local content visible while normal creation obtains a new grant.
        replacementSourceRef.current = unsent;
        setEmptySessionReplacement({ fromSessionId: unsent.sessionId, status: "pending" });
        setLoadingKey("sessionHistory", false);
        setOutputHistory(undefined);
      }
      if (goalControls.handle(event)) return;
      if (event.type === "auth.ok") {
        pushRequest.current?.finish(false);
        setPushEnabled(event.capabilities?.mobilePush?.enabled);
        if (optionsRef.current.sessionCatalog === "all") {
          const identity = event.device?.id;
          if (sessionCatalogIdentityRef.current !== identity) clearSessionCatalog();
          sessionCatalogIdentityRef.current = identity;
        }
        unsentCreatedSessionRef.current = null;
        nativeModelSelectionRef.current = event.capabilities?.nativeModelSelection === 1;
        setNativeModelSelection(nativeModelSelectionRef.current);
        ccRoomModelSelectionRef.current = event.capabilities?.ccRoomModelSelection === 1;
        setCcRoomModelSelection(ccRoomModelSelectionRef.current);
        turnQueueSupportedRef.current = event.capabilities?.turnQueue === 1;
        setTurnQueueSupported(turnQueueSupportedRef.current);
      }
      if (historyRecovery.observe(event)) return;
      if (
        "sessionId" in event &&
        event.sessionId === applyingHistoryRef.current &&
        (event.type === "session.snapshot" ||
          event.type === "session.history.ok" ||
          event.type === "session.stream")
      )
        return;
      if (outputClient.observe(event)) return;
      observeRoomAttention(event, activeRoomIdRef.current);
      observeSubagents(event);
      switch (event.type) {
        case "auth.ok":
          socketOnlineRef.current = true;
          // Pull the world on connect.
          break;
        case "chat.accepted": {
          const waiter = event.clientMessageId
            ? messageAckWaitersRef.current.get(event.clientMessageId)
            : undefined;
          const creation = pendingCreateRef.current;
          const mayBind = event.clientRequestId
            ? Boolean(
                creation &&
                creation.clientRequestId === event.clientRequestId &&
                creation.conversationRevision === conversationRevisionRef.current &&
                creation.connectionGeneration === connectionGenerationRef.current,
              )
            : (!emptySessionReplacementRef.current ||
                emptySessionReplacementRef.current.status === "complete") &&
              (!event.clientMessageId ||
                Boolean(
                  waiter &&
                  waiter.conversationRevision === conversationRevisionRef.current &&
                  waiter.connectionGeneration === connectionGenerationRef.current,
                ));
          if (
            creation &&
            ((event.clientRequestId && creation.clientRequestId === event.clientRequestId) ||
              (!event.clientRequestId &&
                !event.clientMessageId &&
                event.sessionId &&
                mayBind &&
                creation.conversationRevision === conversationRevisionRef.current &&
                creation.connectionGeneration === connectionGenerationRef.current))
          ) {
            clearTimeout(creation.timer);
            pendingCreateRef.current = null;
            if (event.clientRequestId && event.sessionId && mayBind) {
              const target =
                event.projectId !== undefined
                  ? {
                      projectId: event.projectId,
                      ...(event.rootId ? { rootId: event.rootId } : {}),
                    }
                  : "cwd" in event
                    ? (event.cwd ?? null)
                    : creation.target;
              unsentCreatedSessionRef.current = {
                sessionId: event.sessionId,
                generation: creation.connectionGeneration,
                target,
              };
              if (creation.replacesSessionId)
                setEmptySessionReplacement({
                  fromSessionId: creation.replacesSessionId,
                  toSessionId: event.sessionId,
                  status: "complete",
                });
            }
            if (
              mayBind &&
              event.sessionId &&
              creation.permissionMode !== permissionModeRef.current
            ) {
              // The user can change the draft while creation is in flight. Apply
              // that choice to the new id, never to the previous selection.
              creationPermissionEchoRef.current = {
                sessionId: event.sessionId,
                mode: permissionModeRef.current,
              };
              sendRef.current?.({
                type: "permission.setMode",
                sessionId: event.sessionId,
                mode: permissionModeRef.current,
              });
            }
          }
          if (event.clientMessageId && event.sessionId && !waiter) {
            const queued = queuedLocalMessagesRef.current.takeAccepted(
              event.clientMessageId,
              event.sessionId,
              preparedMessagesRef.current,
              uncertainMessageSessionsRef.current,
            );
            if (
              queued?.target.kind === "session" &&
              !activeRoomIdRef.current &&
              boundSessionRef.current === queued.target.sessionId
            )
              dispatchChat({
                kind: "raw",
                raw: {
                  type: "session_user_message",
                  text: queued.text,
                  clientMessageId: event.clientMessageId,
                  attachments: event.attachments ?? queued.attachments,
                },
              });
          }
          if (event.clientMessageId) {
            if (waiter) uncertainMessageSessionsRef.current.delete(event.clientMessageId);
            settleMessageAck(
              event.clientMessageId,
              waiter && waiter.connectionGeneration !== connectionGenerationRef.current
                ? new Error("Message acknowledgement arrived on a different connection")
                : undefined,
            );
          }
          if (mayBind && event.sessionId) {
            setActiveSessionId(event.sessionId);
            boundSessionRef.current = event.sessionId;
            clearSessionUnread(event.sessionId);
          }
          if (mayBind && "cwd" in event) setActiveSessionCwd(event.cwd ?? null);
          if (mayBind && event.sessionId && event.modelKey) {
            // A newly started external producer has no old subscription. Recover
            // its first journal entries and subscribe before live output continues.
            if (outputClient.begin(event.sessionId))
              setLoadingKey("sessionHistory", outputClient.pending(event.sessionId));
          }
          // A freshly minted session won't be on disk until its first turn, so
          // pull the list now so the new conversation shows up as a row.
          requestSessionList();
          break;
        }
        case "attachment.upload.ready": {
          const waiter = uploadWaitersRef.current.get(event.clientId);
          if (!waiter) break;
          uploadWaitersRef.current.delete(event.clientId);
          clearTimeout(waiter.timer);
          if (waiter.connectionGeneration !== connectionGenerationRef.current) {
            waiter.reject(new Error("Upload ticket arrived on a different connection"));
          } else {
            waiter.resolve(event);
          }
          break;
        }
        case "attachment.upload.failed": {
          const waiter = uploadWaitersRef.current.get(event.clientId);
          if (!waiter) break;
          uploadWaitersRef.current.delete(event.clientId);
          clearTimeout(waiter.timer);
          waiter.reject(new Error(event.message));
          break;
        }
        case "room.accepted": {
          const waiter = messageAckWaitersRef.current.get(event.clientMessageId);
          if (
            !waiter &&
            preparedMessagesRef.current.get(event.clientMessageId)?.roomId === event.roomId
          )
            preparedMessagesRef.current.delete(event.clientMessageId);
          settleMessageAck(
            event.clientMessageId,
            waiter && waiter.connectionGeneration !== connectionGenerationRef.current
              ? new Error("Message acknowledgement arrived on a different connection")
              : undefined,
          );
          break;
        }
        case "chat.queued": {
          const waiter = messageAckWaitersRef.current.get(event.clientMessageId);
          settleMessageAck(
            event.clientMessageId,
            waiter && waiter.connectionGeneration !== connectionGenerationRef.current
              ? new Error("Message acknowledgement arrived on a different connection")
              : undefined,
            "queued",
          );
          break;
        }
        case "queue.state": {
          const { type: _type, ...state } = event;
          const applied = applyTurnQueueState(turnQueuesRef.current, state);
          if (applied.states !== turnQueuesRef.current) {
            queuedLocalMessagesRef.current.observeOwnedEntries(
              state,
              preparedMessagesRef.current,
              uncertainMessageSessionsRef.current,
              messageAckWaitersRef.current,
            );
            // Only a current snapshot may retire this tab's pending bubbles.
            queuedLocalMessagesRef.current.retain(state);
            turnQueuesRef.current = applied.states;
            setTurnQueues(applied.states);
          }
          if (applied.lostUnconfirmed > 0)
            setNotice(t("mobile.queue.lostUnconfirmed", { count: applied.lostUnconfirmed }));
          break;
        }
        case "queue.error":
          setNotice(event.message);
          break;
        case "chat.uncertain":
          if (messageAckWaitersRef.current.has(event.clientMessageId))
            uncertainMessageSessionsRef.current.set(event.clientMessageId, event.sessionId);
          settleMessageAck(event.clientMessageId, new Error(event.message));
          setNotice(event.message);
          break;
        case "session.list.ok": {
          const pending = sessionListRequestRef.current;
          if (event.requestId) {
            if (event.requestId !== pending?.requestId) break;
            sessionListPagedRef.current = true;
          } else if (sessionListPagedRef.current || (pending && event.nextCursor !== undefined)) {
            // Socket health probes have no request id and must not replace a
            // selected project's list or discard already loaded pages.
            break;
          }
          sessionListRequestRef.current = undefined;
          sessionListCursorRef.current = event.nextCursor ?? null;
          setSessionsHasMore(Boolean(event.nextCursor));
          const refreshedIds = new Set(event.sessions.map((session) => session.id));
          const retainLoadedSessions =
            optionsRef.current.sessionCatalog === "all" && Boolean(event.nextCursor);
          setSessions((previous) =>
            pending?.append
              ? [
                  ...new Map(
                    [...previous, ...event.sessions].map((session) => [session.id, session]),
                  ).values(),
                ]
              : retainLoadedSessions
                ? [
                    ...event.sessions,
                    // A refreshed first page cannot prove that older loaded
                    // rows disappeared: new activity may have moved them into
                    // later pages. Keep them until a complete catalog arrives.
                    ...previous.filter((session) => !refreshedIds.has(session.id)),
                  ]
                : event.sessions,
          );
          // A page/project is only part of the catalog, so its missing ids do
          // not prove that another conversation or its unread marker was deleted.
          setUnreadSessionIds((prev) =>
            clearUnreadSession(
              event.nextCursor === undefined
                ? pruneUnreadSessions(
                    prev,
                    event.sessions.map((session) => session.id),
                  )
                : prev,
              event.activeSessionId,
            ),
          );
          setLoadingKey("sessions", false);
          if (
            event.activeSessionId &&
            (conversationRevisionRef.current === 0 ||
              event.activeSessionId === boundSessionRef.current)
          ) {
            // A refresh may reflect an earlier async create or another tab's
            // device selection. Only an explicit acknowledgement/select owns
            // navigation once this browser has chosen its conversation.
            setActiveSessionId(event.activeSessionId);
            if (conversationRevisionRef.current === 0) {
              // A displayed initial conversation needs the same per-viewer
              // selection as a tapped row before it may receive commands.
              conversationRevisionRef.current += 1;
              boundSessionRef.current = event.activeSessionId;
              setLoadingKey("sessionHistory", true);
              if (!outputClient.begin(event.activeSessionId)) {
                requestSessionHistory(event.activeSessionId, true);
              }
            }
            const active = event.sessions.find((s) => s.id === event.activeSessionId);
            if (active) setActiveSessionCwd(active.cwd || null);
            // A retained older row keeps its confirmed root (including null).
            // Its absence from a refreshed first page cannot retire that target.
            else if (!pending?.append && !sessionListScopeRef.current && !retainLoadedSessions)
              setActiveSessionCwd(undefined);
          }
          break;
        }
        case "session.history.ok":
          if (outputClient.owns(event.sessionId)) break;
          // Only apply if it's the session we're currently viewing.
          if (event.sessionId === boundSessionRef.current && !activeRoomIdRef.current) {
            const cursor = sessionCursor(event.sessionId);
            // An earlier retry may finish after a fresh live turn starts.
            // Only an explicitly requested history can replace that projection.
            if (
              cursor.historyUnpaired !== undefined &&
              epochHistorySessionRef.current !== event.sessionId
            )
              break;
            dispatchChat({ kind: "replay", events: event.events });
            if (epochHistorySessionRef.current === event.sessionId) {
              epochHistorySessionRef.current = undefined;
              dispatchChat({ kind: "stream_epoch_changed" });
              // History carries no live cursor. A full snapshot could repeat
              // a reply already saved here, so keep the durable projection
              // until a subsequent top-level start proves a fresh boundary.
              cursor.historyUnpaired = true;
              cursor.awaitingSnapshot = true;
              setNotice(t("mobile.notice.sessionRecoveryHistoryOnly"));
            }
            setLoadingKey("sessionHistory", false);
          }
          break;
        case "session.snapshot": {
          if (outputClient.owns(event.sessionId)) {
            outputClient.advanceSnapshot(event.sessionId, event.outputCursor);
            break;
          }
          if (event.sessionId !== boundSessionRef.current || activeRoomIdRef.current) break;
          if (epochHistorySessionRef.current === event.sessionId) break;
          const session = sessionCursor(event.sessionId);
          if (event.outputCursor && outputClient.begin(event.sessionId)) {
            session.awaitingSnapshot = true;
            break;
          }
          const changed = alignSessionEpoch(session, event.epoch);
          if (session.historyUnpaired) break;
          if (changed) {
            dispatchChat({ kind: "stream_epoch_changed" });
            setApprovals([]);
            session.awaitingSnapshot = true;
          }
          // After a restart only a full new-domain prefix can release the
          // barrier. An older filtered reply (or an evicted prefix) cannot.
          if (
            session.awaitingSnapshot &&
            event.nextSeq > 1 &&
            !event.entries.some((entry) => entry.seq === 1)
          ) {
            if (changed) {
              sendRef.current?.({
                type: "session.sync",
                sessionId: event.sessionId,
                sinceSeq: 0,
                epoch: session.epoch,
              });
            } else {
              setNotice(t("mobile.notice.sessionRecoveryIncomplete"));
            }
            setLoadingKey("sessionHistory", false);
            break;
          }
          if (
            event.entries.some(
              (entry, index) =>
                entry.seq > session.appliedSeq &&
                entry.seq !==
                  (index > 0 ? event.entries[index - 1]!.seq + 1 : session.appliedSeq + 1),
            )
          ) {
            session.awaitingSnapshot = true;
            if (!outputClient.begin(event.sessionId))
              setNotice(t("mobile.notice.sessionRecoveryIncomplete"));
            setLoadingKey("sessionHistory", false);
            break;
          }
          const appliedSeq = session.appliedSeq;
          const { events, cursor } = selectSessionReplayEntries(
            event.entries as SessionReplayEntry[],
            appliedSeq,
          );
          session.appliedSeq = cursor;
          session.observedSeq = Math.max(session.observedSeq, cursor);
          session.awaitingSnapshot = false;
          appendSessionEvents(event.sessionId, events);
          setLoadingKey("sessionHistory", false);
          break;
        }
        case "session.stream": {
          if (!Number.isSafeInteger(event.seq) || event.seq < 1) break;
          const session = sessionCursor(event.sessionId);
          const hadCursor =
            session.epoch !== undefined || session.appliedSeq > 0 || session.observedSeq > 0;
          const changed = alignSessionEpoch(session, event.epoch);
          if (changed) session.awaitingSnapshot = hadCursor || event.seq > 1;
          if (event.seq <= session.observedSeq) break;
          session.observedSeq = event.seq;
          if (activeRoomIdRef.current) {
            setUnreadSessionIds((prev) => markSessionUnread(prev, event.sessionId));
            break;
          }
          if (boundSessionRef.current) {
            if (event.sessionId !== boundSessionRef.current) {
              setUnreadSessionIds((prev) =>
                markSessionUnread(prev, event.sessionId, boundSessionRef.current),
              );
              break;
            }
          } else if (pendingCreateRef.current) {
            // Another task's output while a new session awaits its acceptance:
            // binding it would move the new conversation (and its draft) there.
            setUnreadSessionIds((prev) => markSessionUnread(prev, event.sessionId));
            break;
          } else {
            boundSessionRef.current = event.sessionId;
            setActiveSessionId(event.sessionId);
            setActiveSessionCwd(sessionCwdById.get(event.sessionId));
          }
          clearSessionUnread(event.sessionId);
          const rawOutput = event.event as { outputCursor?: string } | null;
          if (changed && outputClient.owns(event.sessionId)) outputClient.begin(event.sessionId);
          if (
            !outputClient.owns(event.sessionId) &&
            rawOutput?.outputCursor &&
            outputClient.begin(event.sessionId)
          ) {
            session.awaitingSnapshot = true;
          }
          const held = outputClient.hold(event.sessionId, event.event);
          if (held === "pending") break;
          if (held === "covered") {
            if (event.seq === session.appliedSeq + 1) session.appliedSeq = event.seq;
            else if (event.seq > session.appliedSeq + 1) {
              session.awaitingSnapshot = true;
              if (!outputClient.catchUp(event.sessionId)) outputClient.begin(event.sessionId);
            }
            break;
          }
          if (!changed && !session.awaitingSnapshot && event.seq > session.appliedSeq + 1) {
            session.awaitingSnapshot = true;
            if (!outputClient.catchUp(event.sessionId) && !outputClient.begin(event.sessionId))
              setNotice(t("mobile.notice.sessionRecoveryIncomplete"));
            break;
          }
          if (changed) {
            dispatchChat({ kind: "stream_epoch_changed" });
            setApprovals([]);
            session.awaitingSnapshot = hadCursor || event.seq > 1;
            if (session.awaitingSnapshot && epochHistorySessionRef.current !== event.sessionId) {
              // Main captures/replies synchronously on this ordered socket.
              // Its full snapshot covers every live frame preceding the reply,
              // so waiting needs no unbounded client-side event journal.
              sendRef.current?.({
                type: "session.sync",
                sessionId: event.sessionId,
                sinceSeq: 0,
                epoch: session.epoch,
              });
            }
          }
          if (session.historyUnpaired && epochHistorySessionRef.current !== event.sessionId) {
            const raw = event.event as Record<string, unknown> | null;
            if (raw?.type === "stream_request_start" && !raw.agentId) {
              session.historyUnpaired = false;
              session.awaitingSnapshot = false;
              // Every older snapshot entry is either already in history or
              // unprovable. None may be replayed into this new live turn.
              session.appliedSeq = event.seq - 1;
              setNoticeState((notice) =>
                notice === t("mobile.notice.sessionRecoveryHistoryOnly") ? undefined : notice,
              );
            }
          }
          if (session.awaitingSnapshot || event.seq <= session.appliedSeq) break;
          session.appliedSeq = event.seq;
          appendSessionEvents(event.sessionId, [event.event]);
          outputClient.applied(event.sessionId, event.event);
          break;
        }
        case "permission.mode":
          if (
            pendingCreateRef.current ||
            (emptySessionReplacementRef.current &&
              emptySessionReplacementRef.current.status !== "complete")
          )
            break;
          if (
            creationPermissionEchoRef.current &&
            creationPermissionEchoRef.current.sessionId === event.sessionId
          ) {
            if (creationPermissionEchoRef.current.mode !== event.mode) break;
            creationPermissionEchoRef.current = null;
          }
          if (
            !event.sessionId ||
            !boundSessionRef.current ||
            event.sessionId === boundSessionRef.current
          ) {
            permissionModeRef.current = event.mode;
            setPermissionModeState(event.mode);
          }
          break;
        case "approval.resolved":
          clearApproval(event.approvalId, { ...event, requestId: event.approvalId });
          break;
        case "room.list.ok":
          // The Host list is authoritative: a viewed room it reports stopped
          // (closed on Desktop, CLI exited, a missed room.closed) runs no turn.
          if (
            roomsThatStopped(roomsRef.current, event.rooms).includes(activeRoomIdRef.current ?? "")
          )
            dispatchChat({ kind: "raw", raw: { type: "turn_complete", reason: "aborted_tools" } });
          setRooms(event.rooms);
          setLoadingKey("rooms", false);
          break;
        case "room.projects.ok":
          projectsRef.current = event.projects;
          setProjects(event.projects);
          if (activeProjectIdRef.current) {
            const selected = event.projects.find(
              (project) => project.id === activeProjectIdRef.current,
            );
            if (selected) setActiveProjectCwd(selected.path);
          }
          setLoadingKey("projects", false);
          break;
        case "room.message":
          if (event.roomId === activeRoomIdRef.current && event.msg) {
            // CC disk backlog is replayed with `replay` below. Folding live room
            // messages before that replay would display them briefly and then
            // wipe them while also advancing sinceSeq, so let room.history pull
            // them after the backlog has landed.
            if (ccHistorySessionRef.current && !ccBacklogLoadedRef.current) break;
            const seq = roomMessageSeq(event.msg);
            if (seq === undefined) {
              setNotice("Room message has an invalid sequence");
              break;
            }
            const catchup = roomCatchupRef.current;
            if (catchup?.roomId === event.roomId) {
              if (catchup.failed) break;
              if (catchup.live.size >= 10_000 && !catchup.live.has(seq)) {
                catchup.failed = true;
                setLoadingKey("roomHistory", false);
                setNotice("Room catchup live buffer exceeds its limit; reconnect to recover");
                break;
              }
              catchup.live.set(seq, event.msg);
              break;
            }
            if (seq > (lastRoomSeqRef.current.get(event.roomId) ?? 0) + 1) {
              requestRoomCatchup(event.roomId, lastRoomSeqRef.current.get(event.roomId) ?? 0);
              roomCatchupRef.current!.live.set(seq, event.msg);
              break;
            }
            const freshMessages = filterNewRoomMessages(
              event.roomId,
              [event.msg],
              appliedRoomSeqsRef.current,
            );
            if (freshMessages.length === 0) break;
            rememberRoomMessages(event.roomId, freshMessages);
            dispatchChat({ kind: "raw", raw: roomMsgToEvent(freshMessages[0]) });
          }
          break;
        case "room.history.ok": {
          if (event.roomId !== activeRoomIdRef.current) break;
          const catchup = roomCatchupRef.current;
          if (
            !catchup ||
            catchup.failed ||
            catchup.roomId !== event.roomId ||
            event.requestId !== catchup.requestId
          )
            break;
          try {
            if (!event.page) throw new Error("This Host does not support complete room history");
            const cursor = catchup.pager.accept({ ...event.page, messages: event.messages });
            if (cursor) {
              sendRef.current?.({
                type: "room.history",
                roomId: event.roomId,
                page: true,
                cursor,
                limit: 200,
                requestId: catchup.requestId,
              });
              break;
            }
            const fresh = filterNewRoomMessages(
              event.roomId,
              catchup.pager.messages,
              appliedRoomSeqsRef.current,
            );
            rememberRoomMessages(event.roomId, fresh, event.page.throughSeq);
            dispatchChat({ kind: "append", events: roomHistoryToEvents(fresh) });
            roomCatchupRef.current = undefined;
            const live = [...catchup.live.entries()].sort(([a], [b]) => a - b);
            for (const [seq, msg] of live) {
              const applied = lastRoomSeqRef.current.get(event.roomId) ?? 0;
              if (seq <= applied) continue;
              if (seq !== applied + 1) {
                requestRoomCatchup(event.roomId, applied);
                for (const [pendingSeq, pendingMsg] of live)
                  if (pendingSeq > applied)
                    roomCatchupRef.current!.live.set(pendingSeq, pendingMsg);
                break;
              }
              rememberRoomMessages(event.roomId, [msg]);
              dispatchChat({ kind: "raw", raw: roomMsgToEvent(msg) });
            }
            if (!roomCatchupRef.current) setLoadingKey("roomHistory", false);
          } catch (error) {
            // Keep the failed boundary and buffered live messages. Do not fold
            // a partial range or advance the durable catchup position.
            catchup.failed = true;
            setNotice(String(error));
            setLoadingKey("roomHistory", false);
          }
          break;
        }
        case "room.opened":
          // The room is internal CC-session transport; surface it as a 会话 to the
          // user (no room concept in the UI).
          if (event.status === "missing") {
            setNotice(t("mobile.notice.roomMissing"));
            setActiveRoomId(undefined);
            setLoadingKey("roomHistory", false);
          }
          break;
        case "room.closed":
          // Keep the internal room snapshot in sync (resolves activeRoom metadata).
          setRooms((prev) => prev.map((r) => (r.id === event.roomId ? { ...r, open: false } : r)));
          // The room's process is gone, so no turn is running any more. Its
          // stopped process cannot report its own turn end.
          if (event.roomId === activeRoomIdRef.current) {
            dispatchChat({ kind: "raw", raw: { type: "turn_complete", reason: "aborted_tools" } });
          }
          break;
        case "room.recovery":
          if (event.roomId === activeRoomIdRef.current) {
            ccBacklogLoadedRef.current = false;
            if (roomCatchupRef.current?.roomId === event.roomId)
              roomCatchupRef.current.failed = true;
            setLoadingKey("roomHistory", false);
            setNotice(event.message);
          }
          break;
        case "room.error": {
          const card =
            event.approvalRequestId && sentCcApprovalsRef.current.take(event.approvalRequestId);
          if (card) {
            // The CLI still waits for this answer: give the card back with the reason.
            if (card.roomId === activeRoomIdRef.current && event.roomId === card.roomId)
              setApprovals((prev) =>
                prev.some((p) => p.requestId === card.requestId)
                  ? prev
                  : [...prev, { ...card, error: event.message }],
              );
            else setNotice(event.message || t("mobile.notice.roomError"));
            break;
          }
          const failed = pendingCcOpenRef.current;
          if (event.requestId && failed && event.requestId === failed.requestId) {
            // The Host refused this tab's CLI open / mode switch (approval
            // denied, timed out, busy room, …). Nothing changed; say why.
            pendingCcOpenRef.current = null;
            setCcModeRequest(undefined);
            // A refused take-over is shown on its own card, not as a notice.
            if (failed.takeOver) setCcTakeOver({ roomId: failed.roomId, error: event.message });
            else if (failed.revision === conversationRevisionRef.current)
              setNotice(event.message || t("mobile.notice.ccRoomOpenFailed"));
            break;
          }
          if (event.requestId && event.requestId !== roomCatchupRef.current?.requestId) break;
          if (
            event.roomId === activeRoomIdRef.current &&
            roomCatchupRef.current?.roomId === event.roomId
          ) {
            roomCatchupRef.current!.failed = true;
            setLoadingKey("roomHistory", false);
          }
          if (event.clientMessageId) {
            // An uncertain admission keeps its intent id, so a retry is deduplicated.
            settleMessageAck(
              event.clientMessageId,
              event.uncertain ? new Error(event.message) : new MessageRejectedError(event.message),
            );
          }
          setNotice(event.message || t("mobile.notice.roomError"));
          break;
        }
        case "error":
          if (event.clientRequestId && !failSessionCreation(event.clientRequestId)) break;
          // A failed 一直等 leaves the question as it was; it is not a lost decision.
          if (event.keepWaitingApprovalId) {
            keepWaitingRef.current
              .get(event.keepWaitingApprovalId)
              ?.reject(new Error(event.message));
            setNotice(event.message);
            break;
          }
          if (event.approvalId) {
            submittingAsyncApprovalsRef.current.delete(event.approvalId);
            // The decision did not reach Core. The request may still be
            // pending there; an authoritative resync replays its card.
            if (submittedApprovalsRef.current.delete(event.approvalId)) {
              requestActiveResyncRef.current();
            }
          }
          if (event.clientMessageId) {
            // Older Hosts sent a generic error for this ambiguous timeout.
            // Preserve its intent ID just as for the additive chat.uncertain event.
            settleMessageAck(
              event.clientMessageId,
              event.message === "worker did not acknowledge the run"
                ? new Error(event.message)
                : new MessageRejectedError(event.message),
            );
          }
          setNotice(event.message);
          setLoading({
            sessions: false,
            sessionHistory: false,
            rooms: false,
            projects: false,
            roomHistory: false,
            ccSessions: false,
          });
          break;
        case "goal.extended":
          // Surface a real failure; success is silent (the run simply continues).
          if (!event.ok) setNotice(event.message || t("mobile.notice.goalExtendFailed"));
          break;
        case "model.current":
          // The worker confirmed the model actually applied. (No model display in
          // the phone UI yet; handled explicitly so it isn't a silent default.)
          break;
        case "runtime.models.ok":
          setRuntimeModels(event.models);
          setRuntimeModelsLoading(false);
          setRuntimeModelsError(event.message);
          break;
        case "approval.request": {
          // Legacy server-shaped approval (kept for back-compat).
          const { summary, risk } = summarizeApproval(undefined, event.risk);
          addApproval({
            requestId: event.approvalId,
            toolName: event.title,
            description: event.body,
            summary: event.body || summary,
            risk,
            pathScoped: false,
          });
          break;
        }
        case "ccRoom.probe.ok":
          // kind guard: ignore a probe reply for a CLI we've since switched away
          // from (else a slow claude probe could overwrite a codex result).
          if (event.kind === ccCliKindRef.current) {
            setCcProbe({ available: event.available, reason: event.reason });
          }
          break;
        case "ccRoom.listSessions.ok":
          // cwd + kind echo guard: ignore a reply for a project/CLI we've left.
          if (
            event.cwd === activeProjectCwdRef.current &&
            event.kind === ccCliKindRef.current &&
            Boolean(event.all) === ccShowAllRef.current
          ) {
            setCcSessions(event.sessions);
            setCcSessionsTotal(event.total ?? event.sessions.length);
            setLoadingKey("ccSessions", false);
          }
          break;
        case "ccRoom.opened": {
          const request = pendingCcOpenRef.current;
          // Hosts that echo requestId are matched exactly; older hosts by session.
          const matches =
            !!request &&
            (event.requestId !== undefined
              ? event.requestId === request.requestId
              : request.modelKey === undefined && event.sessionId === request.sessionId) &&
            event.sessionId === request.sessionId &&
            (!request.roomId || event.roomId === request.roomId);
          if (!request || !matches) break;
          pendingCcOpenRef.current = null;
          setCcModeRequest(undefined);
          // Only this browser's latest open request may change navigation.
          if (request.revision !== conversationRevisionRef.current) break;
          if (request.modelKey !== undefined && event.modelKey === undefined) {
            setNotice("此电脑未确认 CLI 模型设置，请更新桌面端后重试。");
            sendRef.current?.({ type: "room.list" });
            break;
          }
          if (event.status === "missing") {
            setNotice(t("mobile.notice.ccRoomOpenFailed"));
            break;
          }
          if (request.switching && event.roomId === activeRoomIdRef.current) {
            // Same conversation, restarted under a new mode: keep the feed and
            // subscription, only adopt the mode the Host actually applied.
            setRooms((previous) =>
              previous.map((room) =>
                room.id === event.roomId
                  ? {
                      ...room,
                      open: event.status === "running",
                      observing: event.status === "observing",
                      ...(event.permissionMode ? { permissionMode: event.permissionMode } : {}),
                      ...(event.modelKey !== undefined ? { modelKey: event.modelKey } : {}),
                    }
                  : room,
              ),
            );
            sendRef.current?.({ type: "room.list" });
            break;
          }
          outputClient.cancel();
          // An opened cc room behaves like room.open — bind the room feed. But the
          // resident room only carries messages from open-time onward; the prior
          // external-CLI transcript lives on disk, so subscribeTranscript returns
          // its atomic backlog first, then keeps appending new lines through the
          // room feed. Without the snapshot the detail view looks empty.
          if (activeRoomIdRef.current && activeRoomIdRef.current !== event.roomId) {
            sendRef.current?.({
              type: "ccRoom.unsubscribeTranscript",
              roomId: activeRoomIdRef.current,
            });
          }
          activeRoomIdRef.current = event.roomId;
          setActiveRoomId(event.roomId);
          setRooms((previous) =>
            previous.map((room) =>
              room.id === event.roomId
                ? {
                    ...room,
                    open: event.status === "running",
                    observing: event.status === "observing",
                    ...(event.permissionMode ? { permissionMode: event.permissionMode } : {}),
                    ...(event.modelKey !== undefined ? { modelKey: event.modelKey } : {}),
                  }
                : room,
            ),
          );
          // Refresh metadata even when this room was created after the last
          // room.list snapshot, so the mobile view can display read-only state.
          sendRef.current?.({ type: "room.list" });
          ccHistorySessionRef.current = event.sessionId;
          ccHistoryCwdRef.current = request.cwd;
          ccBacklogLoadedRef.current = false;
          boundSessionRef.current = undefined;
          roomCatchupRef.current = undefined;
          setApprovals([]);
          setLoadingKey("sessionHistory", false);
          setLoadingKey("roomHistory", true);
          dispatchChat({ kind: "reset" });
          lastRoomSeqRef.current.set(event.roomId, 0);
          appliedRoomSeqsRef.current.delete(event.roomId);
          if (ccHistoryCwdRef.current) {
            sendRef.current?.({
              type: "ccRoom.subscribeTranscript",
              roomId: event.roomId,
              cwd: ccHistoryCwdRef.current,
              sessionId: event.sessionId,
              limit: 150,
              kind: ccHistoryKindRef.current,
            });
          } else {
            ccBacklogLoadedRef.current = true;
            requestRoomCatchup(event.roomId, 0);
          }
          break;
        }
        case "ccRoom.transcriptSubscribed":
          // Atomic snapshot + live subscription. roomCursor identifies exactly
          // where the snapshot ended in the shared room log; the incremental
          // history request closes response-delivery races and uses the same seq
          // dedupe as reconnect recovery.
          if (
            event.roomId === activeRoomIdRef.current &&
            event.sessionId === ccHistorySessionRef.current
          ) {
            if (!event.active) {
              setNotice("External transcript is not being followed");
              setLoadingKey("roomHistory", false);
              break;
            }
            dispatchChat({ kind: "replay", events: ccHistoryToEvents(event.messages) });
            roomPager.start(
              {
                roomId: event.roomId,
                sessionId: event.sessionId,
                cwd: ccHistoryCwdRef.current ?? "",
                kind: ccHistoryKindRef.current,
              },
              event,
            );
            setLoadingKey("roomHistory", false);
            ccBacklogLoadedRef.current = true;
            lastRoomSeqRef.current.set(event.roomId, event.roomCursor);
            appliedRoomSeqsRef.current.delete(event.roomId);
            setLoadingKey("roomHistory", true);
            requestRoomCatchup(event.roomId, event.roomCursor);
          }
          break;
        case "ccRoom.readHistory.ok":
          if (event.before !== undefined) {
            roomPager.accept(event, activeRoomIdRef.current, (messages, key) =>
              dispatchChat({ kind: "prependEvents", key, events: ccHistoryToEvents(messages) }),
            );
            break;
          }
          // Prior on-disk Claude Code transcript for the cc session we just opened.
          // Replay it as the conversation backlog. Guard on the session ref so a
          // late reply for a session we've since left can't clobber the feed.
          if (event.sessionId === ccHistorySessionRef.current) {
            dispatchChat({ kind: "replay", events: ccHistoryToEvents(event.messages) });
            setLoadingKey("roomHistory", false);
            ccBacklogLoadedRef.current = true;
            const roomId = activeRoomIdRef.current;
            if (roomId) {
              setLoadingKey("roomHistory", true);
              requestRoomCatchup(roomId, lastRoomSeqRef.current.get(roomId) ?? 0);
            }
          }
          break;
        case "ccRoom.approvalRequest": {
          // Only surface for the room this phone is viewing (rooms are shared, but
          // an approval card for some other room would be confusing here) — or
          // the Host mode card of this tab's own pending open, whose room may
          // not exist (or be bound here) yet.
          const forPendingOpen =
            event.req.purpose === "room-permission-mode" &&
            !!event.req.modeChange?.openRequestId &&
            event.req.modeChange.openRequestId === pendingCcOpenRef.current?.requestId;
          if (event.roomId !== activeRoomIdRef.current && !forPendingOpen) break;
          const summarized = summarizeApproval(
            event.req.input as Record<string, unknown> | undefined,
            undefined,
          );
          const hostModeCard = event.req.purpose === "room-permission-mode";
          const risk = hostModeCard ? ("high" as const) : summarized.risk;
          const summary =
            hostModeCard && event.req.modeChange
              ? `${event.req.modeChange.cwd} · ${event.req.modeChange.fromMode ?? "新打开"} → ${event.req.modeChange.toMode}`
              : summarized.summary;
          // AskUserQuestion is parsed in main → `askUser` carries the question +
          // option labels. Render a choice card; the chosen label is sent back as
          // the decision's `answer` (main bakes it into the CLI's `answers`
          // record). CC AskUser always allows a free-text "Other", so optionsOnly
          // stays false.
          const askUser = event.req.askUser;
          setApprovals((prev) =>
            prev.some((p) => p.requestId === event.req.requestId)
              ? prev
              : [
                  ...prev,
                  {
                    requestId: event.req.requestId,
                    roomId: event.roomId,
                    toolName: event.req.displayName ?? event.req.toolName,
                    description: askUser?.question ?? event.req.description ?? "",
                    summary: askUser ? askUser.question : summary,
                    risk,
                    options: askUser?.options,
                    optionsOnly: false,
                    ...(askUser?.questions && askUser.questions.length > 1
                      ? { questions: askUser.questions }
                      : {}),
                    pathScoped: PATH_SCOPED.has(event.req.toolName),
                    ...(hostModeCard ? { purpose: "room-permission-mode" as const } : {}),
                  },
                ],
          );
          break;
        }
        case "ccRoom.approvalResolved":
          sentCcApprovalsRef.current.take(event.requestId);
          clearApproval(event.requestId);
          break;
        default:
          break;
      }
    },
    [
      addApproval,
      failSessionCreation,
      appendSessionEvents,
      clearApproval,
      clearSessionUnread,
      clearSessionCatalog,
      observeRoomAttention,
      observeSubagents,
      roomPager,
      rememberRoomMessages,
      requestRoomCatchup,
      requestSessionList,
      requestSessionHistory,
      sessionCwdById,
      setLoadingKey,
      settleMessageAck,
      setNotice,
      sessionCursor,
      streamBatcher,
      terminal,
    ],
  );

  const onRawLine = useCallback(
    (raw: unknown) => {
      const obj = raw as Record<string, unknown>;
      if (obj.method !== "agent/streamEvent") streamBatcher.flush();
      if (typeof obj.method === "string") {
        optionsRef.current.onNotification?.(
          obj.method,
          obj.params && typeof obj.params === "object"
            ? (obj.params as Record<string, unknown>)
            : {},
        );
      }
      // Permission requests arrive as agent/approvalRequest worker lines.
      if (obj.method === "agent/approvalRequest" && obj.params) {
        const params = obj.params as Record<string, unknown>;
        const rq = params.request as
          | {
              toolName?: string;
              description?: string;
              args?: Record<string, unknown>;
              riskLevel?: string;
            }
          | undefined;
        if (rq) {
          const { summary, risk } = summarizeApproval(rq.args, rq.riskLevel, rq.toolName);
          const askOptions = extractAskUserOptions(rq.args);
          addApproval({
            requestId: String(params.requestId),
            sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
            connectionId: typeof params.connectionId === "string" ? params.connectionId : undefined,
            generation: typeof params.generation === "number" ? params.generation : undefined,
            expiresAt:
              typeof params.expiresAt === "number"
                ? localDeadline(params.expiresAt, obj.serverTime)
                : undefined,
            toolName: rq.toolName ?? t("mobile.tool.fallbackName"),
            description: rq.description ?? "",
            summary: askOptions ? (rq.description ?? summary) : summary,
            risk,
            options: askOptions?.options,
            optionsOnly: askOptions?.optionsOnly,
            asynchronous: rq.toolName === "__ask_user__" && rq.args?.asynchronous === true,
            ...(rq.toolName === "__ask_user__" && rq.args?.skippable === true
              ? {
                  skippable: true,
                  recommended: recommendedAskAnswer(rq.args),
                  recommendedOptions: recommendedAskLabels(rq.args),
                }
              : {}),
            ...(rq.toolName === "__ask_user__" && rq.args?.keepWaitable === true
              ? { keepWaitable: true }
              : {}),
            pathScoped: PATH_SCOPED.has(rq.toolName ?? ""),
          });
        }
        return;
      }
      const resolvedRoute = rawApprovalResolvedRoute(raw);
      if (resolvedRoute) {
        clearApproval(resolvedRoute.requestId, resolvedRoute);
        return;
      }
      // Everything else (agent/streamEvent) folds through the reducer, but it
      // MUST be isolated to ONE session — otherwise concurrent desktop sessions
      // interleave their text_deltas into one garbled feed ("不是同一个会话推到
      // 一起"). Rule:
      //   - in a room → ignore session streams entirely (room has its own feed)
      //   - bound to a session → only that session's events
      //   - nothing bound yet, event has a sessionId → AUTO-BIND to it (follow
      //     the first coherent conversation, never merge several)
      //   - event with no sessionId while unbound → drop (can't attribute it)
      if (obj.method === "agent/streamEvent" && obj.params) {
        if (activeRoomIdRef.current) return; // room view owns the feed
        if (applyingHistoryRef.current === boundSessionRef.current && applyingHistoryRef.current)
          return;
        const params = obj.params as Record<string, unknown>;
        if (params.sessionId === unsentCreatedSessionRef.current?.sessionId)
          unsentCreatedSessionRef.current = null;
        if (
          replacementSourceRef.current &&
          params.sessionId === replacementSourceRef.current.sessionId &&
          boundSessionRef.current === params.sessionId &&
          emptySessionReplacementRef.current?.status !== "complete"
        ) {
          replacementSourceRef.current = null;
          clearTimeout(pendingCreateRef.current?.timer);
          pendingCreateRef.current = null;
          setEmptySessionReplacement(undefined);
        }
        const sid = typeof params.sessionId === "string" ? params.sessionId : undefined;
        if (boundSessionRef.current) {
          if (sid && sid !== boundSessionRef.current) return;
        } else if (pendingCreateRef.current) {
          return; // the pending creation's acceptance decides the binding
        } else if (sid) {
          // Auto-bind to the first session we see so the feed is coherent.
          boundSessionRef.current = sid;
          setActiveSessionId(sid);
          setActiveSessionCwd(sessionCwdById.get(sid));
        } else {
          return;
        }
        if (outputClient.rejectUnsequenced(boundSessionRef.current!)) return;
        streamBatcher.push(raw);
        clearApprovalsIfTerminal([params.event]);
      }
    },
    [addApproval, clearApproval, clearApprovalsIfTerminal, sessionCwdById, streamBatcher],
  );

  const requestActiveResync = useCallback(() => {
    if (applyingHistoryRef.current) return;
    const roomId = activeRoomIdRef.current;
    if (roomId) {
      const ccSessionId = ccHistorySessionRef.current;
      const ccCwd = ccHistoryCwdRef.current;
      if (ccSessionId && ccCwd) {
        setLoadingKey("roomHistory", true);
        sendRef.current?.({
          type: "ccRoom.subscribeTranscript",
          roomId,
          cwd: ccCwd,
          sessionId: ccSessionId,
          limit: 150,
          kind: ccHistoryKindRef.current,
        });
        return;
      }
      if (ccHistorySessionRef.current && !ccBacklogLoadedRef.current) return;
      setLoadingKey("roomHistory", true);
      requestRoomCatchup(roomId, lastRoomSeqRef.current.get(roomId) ?? 0);
      return;
    }
    const sessionId = boundSessionRef.current;
    if (!sessionId) return;
    if (
      emptySessionReplacementRef.current &&
      emptySessionReplacementRef.current.status !== "complete"
    )
      return;
    if (
      unsentCreatedSessionRef.current?.sessionId === sessionId &&
      unsentCreatedSessionRef.current.generation === connectionGenerationRef.current
    )
      return;
    const cursor = sessionCursor(sessionId);
    const recovery = outputClient.resync(sessionId);
    if (recovery) {
      if (recovery === "started") {
        cursor.awaitingSnapshot = outputClient.pending(sessionId);
        setLoadingKey("sessionHistory", cursor.awaitingSnapshot);
      }
      return;
    }
    if (epochHistorySessionRef.current === sessionId || cursor.historyUnpaired) {
      epochHistorySessionRef.current = sessionId;
      setLoadingKey("sessionHistory", true);
      requestSessionHistory(sessionId);
      return;
    }
    sendRef.current?.({
      type: "session.sync",
      sessionId,
      sinceSeq: cursor.awaitingSnapshot ? 0 : cursor.appliedSeq,
      ...(cursor.epoch ? { epoch: cursor.epoch } : {}),
    });
  }, [setLoadingKey, sessionCursor, requestRoomCatchup, requestSessionHistory]);
  requestActiveResyncRef.current = requestActiveResync;

  const socket = useRemoteSocket({
    onServerEvent,
    onRawLine,
    onResyncNeeded: requestActiveResync,
  });
  useEffect(
    () => () => {
      pushRequest.current?.finish(false);
    },
    [socket.connectionGeneration],
  );
  sendRef.current = socket.send;
  connectionGenerationRef.current = socket.connectionGeneration;
  useEffect(
    () => terminal.bind(socket.send, socket.status === "online", socket.connectionGeneration),
    [terminal, socket.send, socket.status, socket.connectionGeneration],
  );

  useEffect(() => {
    if (
      optionsRef.current.sessionCatalog === "all" &&
      (socket.status === "unpaired" || socket.accessRequired)
    ) {
      sessionCatalogIdentityRef.current = undefined;
      clearSessionCatalog();
    }
  }, [socket.status, socket.accessRequired, clearSessionCatalog]);

  const retryEmptySessionReplacement = useCallback(() => {
    const source = replacementSourceRef.current;
    if (
      !source ||
      !socketOnlineRef.current ||
      activeRoomIdRef.current ||
      boundSessionRef.current !== source.sessionId ||
      pendingCreateRef.current ||
      emptySessionReplacementRef.current?.status === "complete"
    )
      return;
    const clientRequestId =
      globalThis.crypto?.randomUUID?.() ??
      `mobile-replace-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const permissionMode = permissionModeRef.current;
    const generation = connectionGenerationRef.current;
    pendingCreateRef.current = {
      clientRequestId,
      permissionMode,
      target: source.target,
      replacesSessionId: source.sessionId,
      conversationRevision: conversationRevisionRef.current,
      connectionGeneration: generation,
      timer: setTimeout(() => {
        if (failSessionCreation(clientRequestId))
          setNotice("重新建立空白会话超时，输入内容已保留，请重试。");
      }, 30_000),
    };
    setEmptySessionReplacement({ fromSessionId: source.sessionId, status: "pending" });
    outputClient.cancel(false);
    setLoadingKey("sessionHistory", false);
    const target =
      source.target && typeof source.target === "object"
        ? source.target
        : { cwd: source.target ?? null };
    if (
      !sendRef.current?.(
        { type: "session.create", clientRequestId, permissionMode, ...target },
        generation,
      )
    ) {
      failSessionCreation(clientRequestId);
      setNotice("连接已变化，输入内容已保留，请重试建立会话。");
    }
  }, [failSessionCreation, outputClient, setEmptySessionReplacement, setLoadingKey, setNotice]);

  useEffect(() => {
    if (
      socket.status === "online" &&
      emptySessionReplacementRef.current?.status === "pending" &&
      !pendingCreateRef.current
    )
      retryEmptySessionReplacement();
  }, [socket.status, socket.connectionGeneration, retryEmptySessionReplacement]);

  useEffect(() => {
    historyRecovery.cancel();
  }, [
    historyRecovery,
    activeSessionId,
    activeRoomId,
    activeProjectId,
    socket.connectionGeneration,
  ]);

  useEffect(() => {
    socketOnlineRef.current = socket.status === "online";
    if (socketOnlineRef.current) return;
    nativeModelSelectionRef.current = false;
    setNativeModelSelection(false);
    creationPermissionEchoRef.current = null;
    // The Host cancels a disconnected tab's pending CLI mode request; its reply
    // can never reach this socket, so stop showing it as pending.
    if (pendingCcOpenRef.current) {
      pendingCcOpenRef.current = null;
      setCcModeRequest(undefined);
    }
    failSessionCreation();
    sessionListRequestRef.current = undefined;
    setLoadingKey("sessions", false);
    outputClient.cancel(false);
    historyRecovery.cancel();
    roomCatchupRef.current = undefined;
    setLoadingKey("sessionHistory", false);
    setLoadingKey("roomHistory", false);
    submittingAsyncApprovalsRef.current.clear();
    submittedApprovalsRef.current.clear();
    // An offline tab may miss another device's resolution. Only the Host's
    // pending replay can restore authority after this connection is replaced.
    approvalsRef.current = [];
    setApprovals([]);
    const error = new Error("Remote connection was lost");
    for (const upload of uploadAbortsRef.current) upload.abort(error);
    uploadAbortsRef.current.clear();
    for (const waiter of uploadWaitersRef.current.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    uploadWaitersRef.current.clear();
    for (const waiter of messageAckWaitersRef.current.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    messageAckWaitersRef.current.clear();
  }, [socket.status, failSessionCreation]);

  // ── actions ────────────────────────────────────────────────────────────
  const getSessionOutputRecoveryPlan = useCallback(
    async (sessionId: string) => {
      const revision = conversationRevisionRef.current;
      const generation = connectionGenerationRef.current;
      const plan = await historyRecovery.plan(sessionId);
      if (
        plan.status === "blocked" &&
        plan.reason === "not_needed" &&
        plan.sessionId === sessionId &&
        socketOnlineRef.current &&
        !activeRoomIdRef.current &&
        boundSessionRef.current === sessionId &&
        conversationRevisionRef.current === revision &&
        connectionGenerationRef.current === generation &&
        recoveryFencesRef.current.has(sessionId)
      ) {
        // A transient browser read failure need not imply damaged Host history.
        // Retry one normal read after the Host says repair is unnecessary. Only
        // outputClient.commit's fresh journal/snapshot proof may unlock writes.
        reloadHistory();
      }
      return plan;
    },
    [historyRecovery, reloadHistory],
  );
  const applySessionOutputRecovery = useCallback(
    async (
      sessionId: string,
      acceptance: OutputHistoryRecoveryAcceptance,
    ): Promise<OutputHistoryRecoveryResult> => {
      if (
        !socketOnlineRef.current ||
        activeRoomIdRef.current ||
        boundSessionRef.current !== sessionId ||
        applyingHistoryRef.current
      )
        throw new Error("Recovery selection changed");
      recoveryFencesRef.current.add(sessionId);
      applyingHistoryRef.current = sessionId;
      outputWriteGenerationRef.current++;
      preparedMessagesRef.current.clear();
      setOutputHistory((previous) => ({
        sessionId,
        failed: true,
        historicalGap: previous?.sessionId === sessionId ? previous.historicalGap : undefined,
      }));
      const error = new MessageRetiredError(
        "History recovery retired the pending submission; its draft is retained",
      );
      for (const upload of uploadAbortsRef.current) upload.abort(error);
      for (const waiter of uploadWaitersRef.current.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      uploadWaitersRef.current.clear();
      for (const [id, waiter] of messageAckWaitersRef.current) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
        messageAckWaitersRef.current.delete(id);
      }
      approvalsRef.current = approvalsRef.current.filter((approval) => {
        if (approval.roomId || (approval.sessionId && approval.sessionId !== sessionId))
          return true;
        retiredApprovalsRef.current.add(approval.requestId);
        return false;
      });
      for (const id of submittedApprovalsRef.current) retiredApprovalsRef.current.add(id);
      for (const id of submittingAsyncApprovalsRef.current) retiredApprovalsRef.current.add(id);
      setApprovals(approvalsRef.current);
      submittedApprovalsRef.current.clear();
      submittingAsyncApprovalsRef.current.clear();
      // Preserve the Host's selected-session authority while retiring local old reads.
      outputClient.cancel(false);
      const revision = conversationRevisionRef.current;
      try {
        const result = await historyRecovery.apply(sessionId, acceptance);
        if (revision !== conversationRevisionRef.current || boundSessionRef.current !== sessionId)
          throw new Error("Recovery selection changed");
        if (result.status === "applied") {
          for (const [id, target] of uncertainMessageSessionsRef.current)
            if (target === sessionId) uncertainMessageSessionsRef.current.delete(id);
          sessionCursorsRef.current.delete(sessionId);
          epochHistorySessionRef.current = undefined;
          setOutputHistory({ sessionId, failed: true, historicalGap: true });
          dispatchChat({ kind: "stream_epoch_changed" });
          // An acknowledgement only starts a fresh proof; commit() alone unlocks writes.
          applyingHistoryRef.current = undefined;
          outputClient.begin(sessionId);
          setLoadingKey("sessionHistory", outputClient.pending(sessionId));
        }
        return result;
      } finally {
        if (applyingHistoryRef.current === sessionId) applyingHistoryRef.current = undefined;
      }
    },
    [historyRecovery, outputClient, setLoadingKey],
  );

  const sendChat = useCallback(
    async (input: {
      text: string;
      attachments: MobileComposerAttachment[];
      modelKey?: string;
      nativeConnectionId?: string;
      permissionMode?: PermissionMode;
      modelTraceSource?: string;
      clientMessageId?: string;
      expectedSessionId?: string;
      onUncertain?: (clientMessageId: string) => void;
      onRetired?: () => void;
      onRejected?: (reason: string) => void;
    }): Promise<boolean> => {
      const reject = (reason: string): false => {
        setNotice(reason);
        input.onRejected?.(reason);
        return false;
      };
      if (
        input.expectedSessionId &&
        (boundSessionRef.current !== input.expectedSessionId || activeRoomIdRef.current)
      ) {
        return reject("当前会话已改变，请回到原会话后再发送。");
      }
      const permissionMode = input.permissionMode ?? permissionModeRef.current;
      const text = input.text.trim();
      if (!text && input.attachments.length === 0) return reject("请输入消息或添加附件后再发送。");
      if (socket.status !== "online") return reject("与电脑的连接尚未就绪，请连接后再发送。");
      const refusePendingRoomSwitch = (roomId: string | undefined): boolean => {
        const pending = pendingCcOpenRef.current;
        if (!roomId || !pending?.switching || pending.roomId !== roomId) return false;
        reject("请等待此会话的模型或权限设置确认后再发送。");
        return true;
      };
      if (refusePendingRoomSwitch(activeRoomIdRef.current)) return false;
      if (
        input.nativeConnectionId &&
        (!nativeModelSelectionRef.current || activeRoomIdRef.current || input.modelKey)
      ) {
        reject("当前连接不支持这项原生模型选择，请重新连接桌面端后再试。");
        if (input.clientMessageId) input.onUncertain?.(input.clientMessageId);
        return false;
      }
      if (
        pendingCreateRef.current ||
        (emptySessionReplacementRef.current &&
          emptySessionReplacementRef.current.status !== "complete")
      )
        return reject("新对话尚未准备完成，请等待创建完成后再发送。");
      unsentCreatedSessionRef.current = null;
      replacementSourceRef.current = null;
      const connectionGeneration = socket.connectionGeneration;
      const conversationRevision = conversationRevisionRef.current;
      const outputWriteGeneration = outputWriteGenerationRef.current;
      const roomId = activeRoomIdRef.current;
      const sessionId =
        (input.clientMessageId
          ? uncertainMessageSessionsRef.current.get(input.clientMessageId)
          : undefined) ?? boundSessionRef.current;
      if (!roomId && sessionId && recoveryFencesRef.current.has(sessionId))
        return reject("会话记录尚未恢复完成，请先恢复记录再发送。");
      const clientMessageId =
        input.clientMessageId ??
        globalThis.crypto?.randomUUID?.() ??
        `mobile-message-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const signature = JSON.stringify([
        text,
        roomId,
        input.modelKey,
        input.nativeConnectionId,
        permissionMode,
        input.modelTraceSource,
      ]);
      const prepared = preparedMessagesRef.current.get(clientMessageId);
      if (prepared && !roomId) {
        const original =
          prepared.sessionId ?? uncertainMessageSessionsRef.current.get(clientMessageId);
        if (
          !original ||
          sessionId !== original ||
          (boundSessionRef.current !== undefined && boundSessionRef.current !== original)
        ) {
          setNotice("原发送会话尚未核对或选择已改变，请重新载入原会话核对结果。草稿仍保留。");
          input.onUncertain?.(clientMessageId);
          return false;
        }
      }
      if (
        prepared &&
        (prepared.signature !== signature ||
          prepared.sources.length !== input.attachments.length ||
          prepared.sources.some(
            (source, index) =>
              source.clientId !== input.attachments[index]?.clientId ||
              source.file !== input.attachments[index]?.file,
          ))
      ) {
        setNotice("原发送意图已改变，请重新载入会话核对结果后再发送。草稿仍保留。");
        input.onUncertain?.(clientMessageId);
        return false;
      }
      let attachments: Awaited<ReturnType<typeof prepareMobileAttachments>>;
      if (roomId && roomsRef.current.find((room) => room.id === roomId)?.observing) {
        return reject(t("mobile.notice.ccRoomObserving"));
      }
      const upload = new AbortController();
      uploadAbortsRef.current.add(upload);
      if (roomId)
        preparingRoomInputsRef.current.set(
          roomId,
          (preparingRoomInputsRef.current.get(roomId) ?? 0) + 1,
        );
      try {
        attachments =
          prepared?.attachments ??
          (await prepareMobileAttachments(input.attachments, {
            beginUpload: (metadata) => beginMobileUpload(metadata, connectionGeneration),
            fetch: ((input, init) => remotePlatform().fetch(input, init)) as typeof fetch,
            signal: upload.signal,
          }));
      } catch (error) {
        if (outputWriteGeneration !== outputWriteGenerationRef.current) {
          input.onRetired?.();
          setNotice(t("mobile.historyRecovery.noReplay"));
          return false;
        }
        return reject(
          t("mobile.notice.attachmentSendFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        uploadAbortsRef.current.delete(upload);
        if (roomId) {
          const remaining = (preparingRoomInputsRef.current.get(roomId) ?? 1) - 1;
          if (remaining > 0) preparingRoomInputsRef.current.set(roomId, remaining);
          else preparingRoomInputsRef.current.delete(roomId);
        }
      }
      if (refusePendingRoomSwitch(roomId)) return false;
      if (outputWriteGeneration !== outputWriteGenerationRef.current) {
        input.onRetired?.();
        return false;
      }
      if (conversationRevision !== conversationRevisionRef.current)
        return reject("发送前所选会话已改变，请核对当前会话后再发送。");
      if (!roomId && sessionId && recoveryFencesRef.current.has(sessionId))
        return reject("会话记录尚未恢复完成，请先恢复记录再发送。");
      const summaries = attachments.map(({ name, mime, size }) => ({ name, mime, size }));
      preparedMessagesRef.current.set(clientMessageId, {
        signature,
        sessionId,
        roomId,
        sources: input.attachments.map((source) => ({ ...source })),
        attachments,
      });
      const acknowledged = waitForMessageAck(
        clientMessageId,
        connectionGeneration,
        conversationRevision,
      );
      let queued: boolean;
      // A queue-capable Host runs this immediately when the conversation is
      // idle, otherwise holds it in its FIFO behind the current turn.
      const hostQueue = turnQueueSupportedRef.current ? ({ queue: true } as const) : {};
      if (roomId) {
        // NO optimistic echo for rooms: RoomManager persists the user line and
        // broadcasts it back to every client (incl. us) as a `room.message`,
        // which the reducer renders. Echoing locally too would double the
        // bubble. The broadcast round-trips over loopback/LAN ~instantly.
        queued = socket.send(
          {
            type: "room.send",
            roomId,
            text,
            clientMessageId,
            attachments,
            ...hostQueue,
          },
          connectionGeneration,
        );
      } else {
        queued = socket.send(
          {
            type: "chat.send",
            permissionMode,
            ...(input.modelKey ? { modelKey: input.modelKey } : {}),
            ...(input.nativeConnectionId ? { nativeConnectionId: input.nativeConnectionId } : {}),
            ...(input.modelTraceSource ? { modelTraceSource: input.modelTraceSource } : {}),
            text,
            sessionId,
            clientMessageId,
            attachments,
            ...(sessionId ? hostQueue : {}),
          },
          connectionGeneration,
        );
      }
      if (!queued) {
        if (!prepared) preparedMessagesRef.current.delete(clientMessageId);
        settleMessageAck(clientMessageId, new Error("Remote connection changed before send"));
        await acknowledged.catch(() => undefined);
        return reject("发送前与电脑的连接已改变，请重新连接后再发送。");
      }
      let admission: "queued" | undefined;
      try {
        admission = await acknowledged;
      } catch (error) {
        // Only an explicit host rejection proves the message was not admitted.
        const retired = error instanceof MessageRetiredError;
        if (retired) input.onRetired?.();
        const uncertain = !retired && !(error instanceof MessageRejectedError);
        if (!uncertain) preparedMessagesRef.current.delete(clientMessageId);
        if (uncertain) input.onUncertain?.(clientMessageId);
        if (!retired && !uncertain)
          return reject(error instanceof Error ? error.message : String(error));
        setNotice(
          retired ? t("mobile.historyRecovery.noReplay") : t("mobile.composer.sendUncertain"),
        );
        return false;
      }
      preparedMessagesRef.current.delete(clientMessageId);
      if (admission === "queued") {
        // Admitted but not run: the Host lists it in queue.state. Its user line
        // appears only when the Host actually starts it (deferred chat.accepted
        // for sessions, the persisted room message for CLI rooms).
        queuedLocalMessagesRef.current.remember(clientMessageId, {
          text,
          attachments: summaries,
          target: roomId ? { kind: "room", roomId } : { kind: "session", sessionId: sessionId! },
        });
        return true;
      }
      if (
        !roomId &&
        conversationRevision === conversationRevisionRef.current &&
        !activeRoomIdRef.current &&
        (sessionId === undefined || boundSessionRef.current === sessionId)
      ) {
        // Sessions don't echo the user turn back over the stream, so add the
        // local bubble only after the server has accepted this exact message.
        dispatchChat({ kind: "user", text, attachments: summaries, clientMessageId });
      }
      return true;
    },
    [beginMobileUpload, setNotice, settleMessageAck, socket, waitForMessageAck],
  );

  const stopRun = useCallback(() => {
    const roomId = activeRoomIdRef.current;
    if (roomId) {
      // A CLI room runs in its own resident process, not a native session.
      // Closing it stops the process; the next message resumes the same CLI
      // conversation.
      socket.send({ type: "room.close", roomId });
      return;
    }
    socket.send({ type: "run.stop", sessionId: boundSessionRef.current });
  }, [socket]);

  const refreshSessions = useCallback(
    (cwds?: string[]) => {
      requestSessionList(false, cwds);
    },
    [requestSessionList],
  );
  const loadMoreSessions = useCallback(() => requestSessionList(true), [requestSessionList]);

  const selectSession = useCallback(
    (id: string) => {
      if (!socketOnlineRef.current) {
        setNotice(t("mobile.connection.offlineTitle"));
        return false;
      }
      conversationRevisionRef.current += 1;
      unsentCreatedSessionRef.current = null;
      replacementSourceRef.current = null;
      setEmptySessionReplacement(undefined);
      clearTimeout(pendingCreateRef.current?.timer);
      pendingCreateRef.current = null;
      creationPermissionEchoRef.current = null;
      if (activeRoomIdRef.current) {
        socket.send({
          type: "ccRoom.unsubscribeTranscript",
          roomId: activeRoomIdRef.current,
        });
      }
      setActiveSessionId(id);
      clearSessionUnread(id);
      const cwd = sessionCwdById.get(id);
      setActiveSessionCwd(cwd);
      if (cwd === null) {
        setActiveProjectCwd(null);
        setActiveProjectId(null);
      }
      boundSessionRef.current = id;
      const cursor = sessionCursor(id);
      epochHistorySessionRef.current =
        cursor.awaitingSnapshot || cursor.historyUnpaired !== undefined ? id : undefined;
      ccHistorySessionRef.current = undefined;
      ccHistoryCwdRef.current = undefined;
      ccBacklogLoadedRef.current = false;
      roomCatchupRef.current = undefined;
      setActiveRoomId(undefined);
      setApprovals([]);
      setLoadingKey("roomHistory", false);
      setLoadingKey("sessionHistory", true);
      dispatchChat({ kind: "reset" });
      activeRoomIdRef.current = undefined;
      if (!outputClient.begin(id)) {
        requestSessionHistory(id, true);
      }
      return true;
    },
    [
      clearSessionUnread,
      socket,
      sessionCwdById,
      setLoadingKey,
      sessionCursor,
      requestSessionHistory,
      setNotice,
    ],
  );

  /** Select a project (like the desktop sidebar): set the one-true-source cwd and
   *  pull that project's chat sessions + external cc sessions. */
  const selectProject = useCallback(
    (projectIdOrCwd: string) => {
      outputClient.cancel();
      conversationRevisionRef.current += 1;
      setLoadingKey("sessionHistory", false);
      setLoadingKey("roomHistory", false);
      roomCatchupRef.current = undefined;
      const project = projectsRef.current.find(
        (candidate) => candidate.id === projectIdOrCwd || candidate.path === projectIdOrCwd,
      );
      const cwd = project?.path ?? projectIdOrCwd;
      setActiveProjectId(project?.id ?? null);
      setActiveProjectCwd(cwd);
      const roots = project?.roots?.length ? project.roots.map((root) => root.path) : [cwd];
      // Selecting an older row in the current project must retain loaded pages
      // and their provider metadata instead of immediately resetting to page 1.
      if (
        optionsRef.current.sessionCatalog !== "all" &&
        JSON.stringify([...new Set(roots)].sort()) !== JSON.stringify(sessionListScopeRef.current)
      )
        requestSessionList(false, roots);
      socket.send({ type: "room.projects" });
      // CC discovery (probe + listSessions) is driven by the auto-discover effect
      // keyed on the effective cwd — setting activeProjectCwd above triggers it.
      // Doing it here too would double-fetch.
    },
    [socket, requestSessionList, setLoadingKey],
  );

  const openCcSession = useCallback(
    (sessionId: string, cwd: string, mode: PermissionMode, kind = ccCliKindRef.current) => {
      if (!socketOnlineRef.current) {
        setNotice(t("mobile.connection.offlineTitle"));
        return;
      }
      outputClient.cancel();
      unsentCreatedSessionRef.current = null;
      replacementSourceRef.current = null;
      setEmptySessionReplacement(undefined);
      clearTimeout(pendingCreateRef.current?.timer);
      pendingCreateRef.current = null;
      creationPermissionEchoRef.current = null;
      conversationRevisionRef.current += 1;
      setLoadingKey("sessionHistory", false);
      setLoadingKey("roomHistory", false);
      roomCatchupRef.current = undefined;
      // Pin the CLI this session belongs to so its on-disk backlog is read with
      // the right reader even if the user switches the pane's CLI afterward.
      ccHistoryKindRef.current = kind;
      const requestId = `cc-open-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      pendingCcOpenRef.current = {
        requestId,
        sessionId,
        cwd,
        mode,
        revision: conversationRevisionRef.current,
        switching: false,
      };
      setCcModeRequest({ mode, switching: false });
      const sent = socket.send({
        type: "ccRoom.openSession",
        sessionId,
        cwd,
        mode,
        kind,
        requestId,
      });
      if (!sent && pendingCcOpenRef.current?.requestId === requestId) {
        pendingCcOpenRef.current = null;
        setCcModeRequest(undefined);
      }
    },
    [socket, setLoadingKey, setNotice],
  );

  const changeCcRoomSetting = useCallback(
    (selection: CcRoomSettingSelection) => {
      const roomId = activeRoomIdRef.current;
      const prepared = prepareCcRoomSettingChange(selection, {
        roomId,
        room: roomsRef.current.find((room) => room.id === roomId),
        sessionId: ccHistorySessionRef.current,
        cwd: ccHistoryCwdRef.current,
        kind: ccHistoryKindRef.current,
        revision: conversationRevisionRef.current,
        online: socketOnlineRef.current,
        modelSelection: ccRoomModelSelectionRef.current,
        inputPending: !!roomId && hasPendingRoomInput(roomId),
        changePending: pendingCcOpenRef.current !== null,
        hasQueuedTurns: !!turnQueuesRef.current[`room:${roomId}`]?.entries.length,
        models: runtimeModels,
      });
      if (!prepared.request) {
        if (prepared.notice) setNotice(prepared.notice);
        return;
      }
      const { request, event } = prepared;
      pendingCcOpenRef.current = request;
      setCcTakeOver(undefined);
      setCcModeRequest({
        mode: request.mode,
        switching: true,
        ...(request.modelKey !== undefined ? { modelKey: request.modelKey } : {}),
        ...(request.takeOver ? { takeOver: true as const } : {}),
      });
      if (!socket.send(event) && pendingCcOpenRef.current?.requestId === request.requestId) {
        // No Host admission: keep the actual settings, conversation and draft.
        pendingCcOpenRef.current = null;
        setCcModeRequest(undefined);
        setNotice(t("mobile.connection.offlineTitle"));
      }
    },
    [socket, setNotice, runtimeModels, hasPendingRoomInput],
  );
  const setCcRoomPermissionMode = useCallback(
    (mode: PermissionMode) => changeCcRoomSetting({ mode }),
    [changeCcRoomSetting],
  );
  const setCcRoomModel = useCallback(
    (modelKey: string | null) => changeCcRoomSetting({ modelKey }),
    [changeCcRoomSetting],
  );
  const takeOverCcRoom = useCallback(
    () => changeCcRoomSetting({ takeOver: true }),
    [changeCcRoomSetting],
  );

  const respondCcApproval = useCallback(
    (roomId: string, requestId: string, decision: CcApprovalDecision) => {
      const a = approvalsRef.current.find((p) => p.requestId === requestId);
      if (!a) return; // approve-once: already resolved
      // An unsent response never reaches the CLI, which is still waiting.
      // Keep the card so the user can retry once the connection recovers.
      if (!socket.send({ type: "ccRoom.respondApproval", roomId, requestId, decision })) {
        setNotice(t("mobile.notice.approvalSendFailed"));
        return;
      }
      sentCcApprovalsRef.current.remember(a);
      approvalsRef.current = approvalsRef.current.filter((p) => p.requestId !== requestId);
      setApprovals((prev) => prev.filter((p) => p.requestId !== requestId));
    },
    [setNotice, socket],
  );

  const newSession = useCallback(
    (target?: MobileSessionCreateTarget, name?: string) => {
      const clientRequestId =
        globalThis.crypto?.randomUUID?.() ??
        `mobile-create-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const stableTarget =
        target === undefined && activeProjectIdRef.current
          ? { projectId: activeProjectIdRef.current }
          : target;
      // Creation needs the host's acceptance. Send it before switching the
      // view: offline, a dropped frame used to leave the view on the new target
      // while a later first send fell back to the previous (possibly another
      // project's) session.
      const permissionMode = permissionModeRef.current;
      const created = socket.send(
        stableTarget && typeof stableTarget === "object"
          ? {
              type: "session.create",
              clientRequestId,
              permissionMode,
              ...stableTarget,
              ...(name ? { name } : {}),
            }
          : stableTarget === undefined
            ? { type: "session.create", clientRequestId, permissionMode, ...(name ? { name } : {}) }
            : {
                type: "session.create",
                permissionMode,
                clientRequestId,
                cwd: stableTarget,
                ...(name ? { name } : {}),
              },
      );
      if (!created) {
        if (!failSessionCreation()) setSessionCreationFailures((value) => value + 1);
        setNotice(t("mobile.notice.createOffline"));
        return false;
      }
      outputClient.cancel();
      conversationRevisionRef.current += 1;
      unsentCreatedSessionRef.current = null;
      replacementSourceRef.current = null;
      setEmptySessionReplacement(undefined);
      creationPermissionEchoRef.current = null;
      clearTimeout(pendingCreateRef.current?.timer);
      pendingCreateRef.current = {
        clientRequestId,
        permissionMode,
        target: stableTarget ?? null,
        conversationRevision: conversationRevisionRef.current,
        connectionGeneration: socket.connectionGeneration,
        timer: setTimeout(() => {
          if (failSessionCreation(clientRequestId)) setNotice("创建会话超时，请重试。");
        }, 30_000),
      };
      if (activeRoomIdRef.current) {
        socket.send({
          type: "ccRoom.unsubscribeTranscript",
          roomId: activeRoomIdRef.current,
        });
      }
      const selectedProject =
        stableTarget && typeof stableTarget === "object" && stableTarget.projectId
          ? projectsRef.current.find((project) => project.id === stableTarget.projectId)
          : undefined;
      const selectedRoot =
        selectedProject &&
        stableTarget &&
        typeof stableTarget === "object" &&
        "rootId" in stableTarget &&
        stableTarget.rootId
          ? selectedProject.roots?.find((root) => root.id === stableTarget.rootId)
          : selectedProject?.roots?.find((root) => root.id === selectedProject.primaryRootId);
      const nextCwd =
        stableTarget && typeof stableTarget === "object"
          ? stableTarget.projectId === null
            ? null
            : (selectedRoot?.path ?? selectedProject?.path)
          : stableTarget === undefined
            ? activeCwdRef.current
            : stableTarget;
      if (stableTarget && typeof stableTarget === "object") {
        setActiveProjectId(stableTarget.projectId);
        setActiveProjectCwd(
          stableTarget.projectId === null ? null : (selectedProject?.path ?? null),
        );
      }
      boundSessionRef.current = undefined;
      ccHistorySessionRef.current = undefined;
      ccHistoryCwdRef.current = undefined;
      ccBacklogLoadedRef.current = false;
      roomCatchupRef.current = undefined;
      // Enter a visible "fresh conversation" state immediately — clear the active
      // session + chat so the user sees the new-conversation surface right away
      // (the drawer closes after this; without it the screen looks unchanged and
      // tapping 新建 feels like a no-op). The real id arrives via chat.accepted.
      setActiveSessionId(undefined);
      // The real id arrives via chat.accepted, which binds boundSessionRef. A
      // chat.send sent before then carries sessionId:undefined, which the server
      // resolves to this device's just-minted session (WS-ordered: session.create
      // is processed before the following chat.send) — so no id race to guard.
      setActiveRoomId(undefined);
      setActiveSessionCwd(nextCwd === undefined ? undefined : (nextCwd ?? null));
      setApprovals([]);
      setLoadingKey("sessionHistory", false);
      setLoadingKey("roomHistory", false);
      dispatchChat({ kind: "reset" });
      return true;
    },
    [socket, setLoadingKey, setNotice, failSessionCreation],
  );

  const respondApproval = useCallback(
    (
      requestId: string,
      decision: "approve" | "reject",
      opts?: {
        reason?: string;
        answer?: string;
        scope?: ApprovalScope;
        pathScope?: ApprovalPathScope;
      },
    ) => {
      const a = approvalsRef.current.find((p) => p.requestId === requestId);
      // Dedup at the source: if this approval is already gone from the ref it was
      // already responded to (rapid double-tap before setApprovals flushes / the
      // card unmounts). Sending again would violate the approve-once invariant.
      if (
        !a ||
        retiredApprovalsRef.current.has(requestId) ||
        recoveryFencesRef.current.has(a.sessionId ?? boundSessionRef.current ?? "")
      )
        return;
      if (a.expiresAt !== undefined && a.expiresAt <= Date.now()) {
        clearApproval(requestId, a);
        return;
      }
      if (a.asynchronous && submittingAsyncApprovalsRef.current.has(requestId)) return;
      const sent = socket.send({
        type: "approval.respond",
        approvalId: requestId,
        decision,
        sessionId: a?.sessionId,
        ...(a.connectionId !== undefined ? { connectionId: a.connectionId } : {}),
        ...(a.generation !== undefined ? { generation: a.generation } : {}),
        reason: opts?.reason,
        answer: opts?.answer,
        scope: opts?.scope,
        pathScope: opts?.pathScope,
      });
      if (!sent) return;
      if (a.asynchronous) {
        // Keep the card until the worker accepts this late answer. A rejected
        // delivery unlocks it for retry without losing the user's question.
        submittingAsyncApprovalsRef.current.add(requestId);
        return;
      }
      submittedApprovalsRef.current.add(requestId);
      // Update the ref synchronously too so a second tap in the same tick (before
      // the async setApprovals commits) sees it gone and no-ops above.
      approvalsRef.current = approvalsRef.current.filter((p) => p.requestId !== requestId);
      setApprovals((prev) => prev.filter((p) => p.requestId !== requestId));
    },
    [socket, clearApproval],
  );
  const keepWaitingApproval = useCallback(
    (requestId: string): Promise<void> => {
      const a = approvalsRef.current.find((p) => p.requestId === requestId);
      if (!a?.keepWaitable || a.expiresAt === undefined || a.expiresAt <= Date.now())
        return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const pending = keepWaitingRef.current;
        const settle = (error?: Error) => {
          clearTimeout(timer);
          if (pending.get(requestId)?.resolve === done) pending.delete(requestId);
          if (error) reject(error);
          else resolve();
        };
        const done = () => settle();
        const timer = setTimeout(
          () => settle(new Error("一直等没有得到确认，请重试。")),
          KEEP_WAITING_ACK_MS,
        );
        pending.set(requestId, { resolve: done, reject: settle });
        // Core republishes the request without a deadline; addApproval settles it.
        const sent = socket.send({
          type: "approval.keepWaiting",
          approvalId: requestId,
          sessionId: a.sessionId,
          ...(a.connectionId !== undefined ? { connectionId: a.connectionId } : {}),
          ...(a.generation !== undefined ? { generation: a.generation } : {}),
        });
        if (!sent) settle(new Error("未连接到电脑，请稍后重试。"));
      });
    },
    [socket],
  );
  const setPermissionMode = useCallback(
    (mode: PermissionMode) => {
      // A CLI room's mode is a spawn-time argument of its process; the native
      // session mode does not govern it. Never pretend to change it here.
      if (activeRoomIdRef.current) return;
      if (boundSessionRef.current && recoveryFencesRef.current.has(boundSessionRef.current)) return;
      permissionModeRef.current = mode;
      setPermissionModeState(mode);
      if (
        pendingCreateRef.current ||
        (emptySessionReplacementRef.current &&
          emptySessionReplacementRef.current.status !== "complete")
      )
        return;
      if (creationPermissionEchoRef.current) creationPermissionEchoRef.current.mode = mode;
      socket.send({ type: "permission.setMode", sessionId: boundSessionRef.current, mode });
    },
    [socket],
  );

  const extendGoal = goalControls.continueGoal;
  const clearGoal = goalControls.clearGoal;

  // Leave the bound CC session: drop the room binding and clear the feed. (There
  // is no user-facing room create/open/close — CC sessions are opened via
  // openCcSession; the room is internal transport.)
  const leaveRoom = useCallback(() => {
    outputClient.cancel();
    conversationRevisionRef.current += 1;
    if (activeRoomIdRef.current) {
      socket.send({
        type: "ccRoom.unsubscribeTranscript",
        roomId: activeRoomIdRef.current,
      });
    }
    setActiveRoomId(undefined);
    ccHistorySessionRef.current = undefined;
    ccHistoryCwdRef.current = undefined;
    ccBacklogLoadedRef.current = false;
    roomCatchupRef.current = undefined;
    // The room's cards belong to the conversation being left and must not
    // block other conversations. The host keeps the requests pending and
    // replays them when the room is opened again.
    approvalsRef.current = approvalsRef.current.filter((approval) => !approval.roomId);
    setApprovals((prev) => prev.filter((approval) => !approval.roomId));
    setLoadingKey("roomHistory", false);
    setLoadingKey("sessionHistory", false);
    dispatchChat({ kind: "reset" });
  }, [setLoadingKey, socket]);

  // activeRoom resolves the bound room's metadata (name/cwd) from the room.list
  // snapshot — used for the CC session's title/subtitle and the cc-history cwd.
  // There is no rendered room list; this lookup is internal.
  const activeRoom = useMemo(() => rooms.find((r) => r.id === activeRoomId), [rooms, activeRoomId]);
  useEffect(() => viewing(activeRoomId), [viewing, activeRoomId]);
  useSubagentNavigation(subagents, socket, activeSessionId, activeRoomId);
  const activeCwd = activeRoom?.cwd || activeSessionCwd;
  const refreshRuntimeModels = useCallback(() => {
    if (socket.status !== "online") return;
    setRuntimeModelsError(undefined);
    setRuntimeModelsLoading(socket.send({ type: "runtime.models" }));
  }, [socket.status, socket.send]);
  useEffect(() => {
    if (!runtimeModelsLoading) return;
    const timeout = setTimeout(() => {
      setRuntimeModelsLoading(false);
      setRuntimeModelsError("无法读取外部模型，请重试或更新桌面端。");
    }, 15_000);
    return () => clearTimeout(timeout);
  }, [runtimeModelsLoading]);
  useEffect(() => {
    if (socket.status !== "online") setRuntimeModelsLoading(false);
  }, [socket.status]);
  const activeContextCwd = projectForCwd(activeCwd, projects)?.path ?? activeCwd;
  activeCwdRef.current = activeContextCwd;

  useEffect(() => {
    if (socket.status !== "online") return;
    setLoadingKey("rooms", true);
    socket.send({ type: "room.list" });
    // Pull the disk project list on connect; main re-broadcasts room.projects.ok
    // on every disk change, so a desktop add/remove/pin reaches us live too.
    socket.send({ type: "room.projects" });
  }, [socket.status, socket.send, activeCwd, setLoadingKey]);

  // Auto-discover CC (external claude CLI) sessions for the effective project cwd
  // — mirrors the desktop CCRoomView, which probes + lists on mount/cwd-change.
  // Without this, the CcSessionList shows (its cwd derives from activeCwd) but the
  // probe is never sent unless the user happens to tap a project via
  // selectProject, so it hangs on "正在检测…" forever. selectProject still does an
  // eager refresh on explicit project switches; this covers the implicit cwd.
  const ccDiscoverCwd = activeProjectCwd ?? activeContextCwd ?? null;
  const loadAllCcSessions = useCallback(() => {
    if (socket.status !== "online" || !ccDiscoverCwd) return;
    ccShowAllRef.current = true;
    setLoadingKey("ccSessions", true);
    if (
      !socket.send({ type: "ccRoom.listSessions", cwd: ccDiscoverCwd, kind: ccCliKind, all: true })
    )
      setLoadingKey("ccSessions", false);
  }, [socket, ccDiscoverCwd, ccCliKind, setLoadingKey]);
  useEffect(() => {
    if (socket.status !== "online" || !ccDiscoverCwd) return;
    // Adopt this cwd as the project context so the listSessions echo guard
    // (event.cwd === activeProjectCwdRef.current) matches the reply.
    setActiveProjectCwd(ccDiscoverCwd);
    const project = projectForCwd(ccDiscoverCwd, projectsRef.current);
    if (project?.id) setActiveProjectId(project.id);
    setCcProbe(null);
    ccShowAllRef.current = false;
    setCcSessions([]);
    setCcSessionsTotal(0);
    setLoadingKey("ccSessions", true);
    socket.send({ type: "ccRoom.probe", kind: ccCliKind });
    socket.send({ type: "ccRoom.listSessions", cwd: ccDiscoverCwd, kind: ccCliKind });
  }, [socket.status, socket.send, ccDiscoverCwd, ccCliKind, setLoadingKey]);

  // Host-owned pending turns of the visible conversation. The Host also pushes
  // a snapshot after session.select; this covers rooms and reconnects.
  const turnQueueTarget = activeTurnQueueTarget(activeRoomId, activeSessionId);
  const turnQueueTargetId = turnQueueTarget ? turnQueueKey(turnQueueTarget) : "";
  const turnQueueTargetRef = useRef(turnQueueTarget);
  turnQueueTargetRef.current = turnQueueTarget;
  // A Session's command authority is re-established by its (recovery) selection;
  // ask again once that load settles so a reconnect sees changes it missed.
  const turnQueueSelectionSettled = !(
    turnQueueTarget?.kind === "session" && loading.sessionHistory
  );
  useEffect(() => {
    const target = turnQueueTargetRef.current;
    if (socket.status !== "online" || !turnQueueSupported || !target) return;
    if (!turnQueueSelectionSettled) return;
    socket.send({ type: "queue.sync", target });
  }, [
    socket.status,
    socket.send,
    turnQueueSupported,
    turnQueueTargetId,
    turnQueueSelectionSettled,
  ]);
  const controlTurnQueue = useCallback(
    (action: "queue.cancel" | "queue.retry" | "queue.resume" | "queue.clear", entryId?: string) => {
      const target = turnQueueTargetRef.current;
      if (!target || !turnQueueSupportedRef.current) return;
      const sent =
        action === "queue.cancel" || action === "queue.retry"
          ? !!entryId && socket.send({ type: action, target, entryId })
          : socket.send({ type: action, target });
      if (!sent) setNotice(t("mobile.connection.offlineTitle"));
    },
    [socket, setNotice],
  );
  const cancelQueuedTurn = useCallback(
    (entryId: string) => controlTurnQueue("queue.cancel", entryId),
    [controlTurnQueue],
  );
  const retryQueuedTurn = useCallback(
    (entryId: string) => controlTurnQueue("queue.retry", entryId),
    [controlTurnQueue],
  );
  const resumeTurnQueue = useCallback(() => controlTurnQueue("queue.resume"), [controlTurnQueue]);
  const clearTurnQueue = useCallback(() => controlTurnQueue("queue.clear"), [controlTurnQueue]);
  const turnQueue = turnQueueTarget ? turnQueues[turnQueueTargetId] : undefined;

  return {
    turnQueueSupported,
    turnQueue: turnQueueSupported ? turnQueue : undefined,
    cancelQueuedTurn,
    retryQueuedTurn,
    resumeTurnQueue,
    clearTurnQueue,
    status: socket.status,
    reauthenticate: socket.reauthenticate,
    mobilePush:
      socket.status === "online" && pushEnabled !== undefined
        ? { enabled: pushEnabled, update: updatePush }
        : undefined,
    emptySessionReplacement,
    retryEmptySessionReplacement,
    accessRequired: socket.accessRequired,
    accountAccessRequired: socket.accountAccessRequired,
    accountEntryUrl: socket.accountEntryUrl,
    logoutError: socket.logoutError,
    deviceName: socket.deviceName,
    chat,
    sessions,
    sessionsHasMore,
    loadMoreSessions,
    unreadSessionIds,
    activeSessionId,
    conversationRevision: conversationRevisionRef.current,
    sessionCreationFailures,
    activeCwd,
    projects,
    activeRoom,
    activeRoomId,
    approvals,
    roomAttention,
    subagents,
    permissionMode,
    runtimeModels,
    nativeModelSelection,
    runtimeModelsLoading,
    runtimeModelsError,
    refreshRuntimeModels,
    loading,
    notice,
    ...(activeRoomId
      ? {
          historyHasEarlier: roomHistoryHasEarlier(roomHistory, activeRoomId),
          historyLoadingEarlier: roomHistory?.roomId === activeRoomId && roomHistory.loading,
          historyEarlierError: roomHistory?.roomId === activeRoomId ? roomHistory.error : undefined,
        }
      : {
          historyHasEarlier:
            historyWindow?.sessionId === activeSessionId && historyWindow?.hasEarlier,
          historyLoadingEarlier:
            historyWindow?.sessionId === activeSessionId && historyWindow?.loading,
          historyEarlierError:
            historyWindow?.sessionId === activeSessionId ? historyWindow?.error : undefined,
        }),
    loadEarlierHistory,
    loadHistoryDetail,
    reloadHistory,
    sessionHistoryProgress:
      !activeRoomId && loading.sessionHistory && historyProgress?.sessionId === activeSessionId
        ? historyProgress?.progress
        : undefined,
    outputHistoryFailed:
      !activeRoomId && !!activeSessionId && recoveryFencesRef.current.has(activeSessionId),
    outputHistoricalGap:
      !activeRoomId && outputHistory?.sessionId === activeSessionId
        ? outputHistory?.historicalGap
        : undefined,
    outputRecoveryIdentity: `${socket.connectionGeneration}:${conversationRevisionRef.current}:${activeProjectId ?? ""}:${activeSessionId ?? ""}`,
    getSessionOutputRecoveryPlan,
    applySessionOutputRecovery,
    logout: socket.logout,
    reconnectNow: socket.reconnectNow,
    sendChat,
    stopRun,
    selectSession,
    newSession,
    refreshSessions,
    respondApproval,
    keepWaitingApproval,
    setPermissionMode,
    goalControlBusy: goalControls.busy,
    extendGoal,
    clearGoal,
    leaveRoom,
    activeProjectCwd,
    activeProjectId,
    selectProject,
    ccSessions,
    ccSessionsTotal,
    loadAllCcSessions,
    ccProbe,
    ccCliKind,
    setCcCliKind,
    openCcSession,
    setCcRoomPermissionMode,
    setCcRoomModel,
    takeOverCcRoom,
    ccTakeOverError: ccTakeOver?.roomId === activeRoomId ? ccTakeOver?.error : undefined,
    ccRoomModelSelection,
    ccModeRequest,
    respondCcApproval,
    terminal,
  };
}
