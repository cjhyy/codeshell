import { botWaiting, relayMember, relayRequest, type BotChat } from "../lib/botChats.js";
import { useBotMessages } from "./useBotMessages.js";
import { useBotChats } from "./useBotChats.js";
import type { BotStart } from "@cjhyy/code-shell-core/session-v2";
import { useSessionQueue } from "./useSessionQueue.js";
import { notifyFailure, notifyLocal, useRemoteNotice } from "./useRemoteNotice.js";
import { sendMobileInput, MessageRejectedError, type PreparedMessage } from "./mobileInput.js";
import {
  EMPTY_WORK_DIRECTORY,
  LocalInputError,
  MobileInputNotSent,
  MobileSessionReads,
  workSelectionRunning,
  type WorkSessionSnapshot,
} from "./mobileSessionReads.js";
import { RoomRecovery, type WriterCheck } from "./roomRecovery.js";
import { useComposerCatalog, type ComposerReceiver } from "./useComposerCatalog.js";
import { useRemotePush } from "./useRemotePush.js";
import { useRuntimeModelCatalog, useRuntimeModelRefresh } from "./useRuntimeModelCatalog.js";
import { PATH_SCOPED, roomApprovalCard, useRoomApprovalReview } from "./roomApprovalReview.js";
import { useRemoteGoalControls } from "./useRemoteGoalControls.js";
import { useRemoteGoalConsent } from "./useRemoteGoalConsent.js";
import { listedWorkSessions, useSessionApprovalBadges } from "./useSessionApprovalBadges.js";
import { useRemoteCcRoomCreate, withOpenedRoom, type OpenedRoom } from "./useRemoteCcRoomCreate.js";
import { RemoteTerminalChannel } from "./remoteTerminalChannel.js";
import {
  acceptedSessionTarget,
  confirmsWorkCreation,
  workDraftRoot,
  sessionCreateCwd,
  sessionCreateEvent,
  useCcModeRequestTimeout,
  useUnusedSessionReplacement,
  useWorkSessionSelection,
  type MobileSessionCreateEvent,
} from "./mobileSessionCreate.js";
import {
  prepareCcRoomSettingChange,
  type CcRoomOpenRequest,
  type CcRoomSettingSelection,
} from "./ccRoomSettingsRequests.js";
import { sessionPermission } from "./sessionModel.js";
import { sessionApproval, sessionStopTarget } from "../session/client.js";
import { localDeadline } from "../remote-deadline.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  MobileServerEvent,
  MobileProjectMeta,
  RoomPublic,
  MobileRemotePermissionMode as PermissionMode,
  ApprovalScope,
  ApprovalPathScope,
  MobileAttachmentSummary,
  CcApprovalDecision,
  MobileLargeUploads,
} from "@cjhyy/code-shell-core";
import {
  QueuedLocalMessages,
  activeTurnQueueTarget,
  applyTurnQueueState,
  turnQueueKey,
  type TurnQueueStates,
} from "./turnQueueState.js";
import { initialChatState } from "../lib/streamReducer.js";
import { useBatchedChatReducer } from "./remoteChatReducer.js";
import { t } from "../i18n/translate.js";
import { approvalToolName, summarizeApproval } from "../lib/riskClassify.js";
import {
  extractAskUserOptions,
  recommendedAskAnswer,
  recommendedAskLabels,
} from "../lib/messageMappers.js";
import { projectForCwd } from "../lib/format.js";
import { useRemoteSocket } from "./useRemoteSocket.js";
import { workActivityUnread, type WorkActivity } from "./workUnread.js";
import { SentRoomApprovals, useRoomAttention } from "./roomAttention.js";
import { RoomBrowserModel, useRoomBrowser, useRoomListRequest } from "./useRoomBrowser.js";
import { useRemoteSubagents, useSubagentNavigation } from "./useRemoteSubagents.js";
import { type MobileUploadTicket } from "../lib/mobileAttachments.js";
import { readLargeUploads } from "./mobileResumableUpload.js";
import {
  isStandaloneRoomEvent,
  clearUnreadSession,
  markSessionUnread,
  rawApprovalResolvedRoute,
  approvalMatchesRoute,
  approvalRouteKey,
  type ApprovalRoute,
} from "./remoteAppSync.js";
import { RelayQuestionDrafts } from "./relayQuestionDrafts.js";
import { newRequestId, remotePlatform } from "../lib/platform.js";

export type { PendingApproval } from "./pendingApproval.js";
export type {
  CcCliKind,
  MobileRuntimeModel,
  RemoteApp,
  MobileSessionCreateTarget,
} from "./remoteAppTypes.js";
import type { PendingApproval } from "./pendingApproval.js";
import { noticeMissedDecision, requestItem } from "./missedDecision.js";
import type {
  CcCliKind,
  RemoteApp,
  RemoteAppOptions,
  MobileSessionCreateTarget,
} from "./remoteAppTypes.js";

const emptyWorkRead = (): WorkSessionSnapshot => EMPTY_WORK_DIRECTORY;

/** How long a 一直等 waits for Core's deadline-free republish before it reports failure. */
const KEEP_WAITING_ACK_MS = 15_000;

export type { RemoteAppOptions } from "./remoteAppTypes.js";

export function useRemoteApp(options: RemoteAppOptions = {}): RemoteApp {
  const externalCliSessions = options.externalCliSessions !== false;
  const discoverCliSessions = externalCliSessions && options.discoverExternalCliSessions !== false;
  const requestRoomList =
    externalCliSessions || options.externalRoomApprovals === true || options.roomBrowser === true;
  const optionsRef = useRef(options);
  optionsRef.current = options;
  // Token deltas are batched per frame; flush before any other inbound message.
  const [approvalBadges, approvalBadgeVersion] = useSessionApprovalBadges(true);
  const [sessionReads] = useState(
    () => new MobileSessionReads(() => remotePlatform().storage(), undefined, approvalBadges),
  );
  const workRead = useSyncExternalStore(
    sessionReads.subscribe,
    sessionReads.getSnapshot,
    emptyWorkRead,
  );
  const [chat, dispatchChat, streamBatcher] = useBatchedChatReducer(initialChatState);
  const modelCatalog = useRuntimeModelCatalog();
  const { runtimeModels, nativeModelCatalog, runtimeModelsLoading, runtimeModelsError } =
    modelCatalog;
  const modelCatalogRef = useRef(modelCatalog);
  modelCatalogRef.current = modelCatalog;
  const acceptModelCatalog = modelCatalog.accept;
  const resetModels = modelCatalog.reset;
  const forgetNativeModels = modelCatalog.forgetNative;
  const [composerGeneration, setComposerGeneration] = useState<number>();
  const [composerSync, setComposerSync] = useState(0);
  const changingComposer = useRef(false);
  const receiveComposer = useRef<ComposerReceiver | undefined>(undefined);
  const [nativeModelSelection, setNativeModelSelection] = useState(false);
  const fileAttachmentsRef = useRef(false);
  const nativeModelSelectionRef = useRef(false);
  const [largeUploads, setLargeUploads] = useState<MobileLargeUploads>();
  const largeUploadsRef = useRef<MobileLargeUploads>(undefined);
  const [ccRoomModelSelection, setCcRoomModelSelection] = useState(false);
  const ccRoomModelSelectionRef = useRef(false);
  const [roomRecovery] = useState(() => new RoomRecovery());
  const [roomDraftAuthority, setRoomDraftAuthority] = useState<string>();
  const [writer, setWriter] = useState<WriterCheck>();
  const [turnQueueSupported, setTurnQueueSupported] = useState(false);
  const turnQueueSupportedRef = useRef(false);
  const sessionReplacementRef = useRef(false);
  /** Messages being sent, also while their files move to another connection. */
  const sendsRef = useRef(0);
  const [turnQueues, setTurnQueues] = useState<TurnQueueStates>({});
  const turnQueuesRef = useRef<TurnQueueStates>(turnQueues);
  const queuedLocalMessagesRef = useRef(new QueuedLocalMessages());
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => new Set());
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  const [sessionCreationFailures, setSessionCreationFailures] = useState(0);
  const [activeSessionCwd, setActiveSessionCwd] = useState<string | null | undefined>();
  const [rooms, setRooms] = useState<RoomPublic[]>([]);
  const roomsRef = useRef<RoomPublic[]>(rooms);
  roomsRef.current = rooms;
  const [projects, setProjects] = useState<MobileProjectMeta[]>([]);
  const sessions = useMemo(
    () => approvalBadges.project(listedWorkSessions(workRead, projects)),
    [projects, workRead, approvalBadges, approvalBadgeVersion],
  );
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const [activeRoomId, setActiveRoomId] = useState<string | undefined>();
  // activeRoomId via ref so socket callbacks see the latest value.
  const activeRoomIdRef = useRef<string | undefined>(undefined);
  activeRoomIdRef.current = activeRoomId;
  const relayDrafts = useMemo(
    () => new RelayQuestionDrafts(),
    [sessionReads.queueClient.authorityEpoch],
  );
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const { attention: roomAttention, observe: observeRoomAttention, viewing, markRoomUnread } = useRoomAttention();
  const sentCcApprovalsRef = useRef(new SentRoomApprovals<PendingApproval>());
  const subagents = useRemoteSubagents(
    sessionReads,
    workRead.selection,
    useCallback(
      (event: import("@cjhyy/code-shell-core").MobileClientEvent) =>
        sendRef.current?.(event) ?? false,
      [],
    ),
  );
  const observeSubagents = subagents.observe;
  const relayChat = useRef<BotChat | undefined>(undefined);
  const [relayRefresh, setRelayRefresh] = useState(0);
  const approvalsRef = useRef(approvals);
  approvalsRef.current = approvals;
  const settledApprovalRoutesRef = useRef(new Set<string>());
  // A group lookup and the live worker can publish the same question in
  // either order. Keep the confirmed deadline removal for that route only.
  const keptQuestions = useMemo(
    () => new Set<string>(),
    [sessionReads.queueClient.authorityEpoch],
  );
  /** In-flight 一直等 requests, settled by the deadline-free republish or an error. */
  const keepWaitingRef = useRef(
    new Map<string, { route: string; resolve: () => void; reject: (error: Error) => void }>(),
  );
  const pendingStop = useRef<{
    sessionId: string;
    expectedRunId: string;
    requestId: string;
    timer: ReturnType<typeof setTimeout>;
  } | undefined>(undefined);
  useEffect(() => () => clearTimeout(pendingStop.current?.timer), []);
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
  const [ccCatalog, setCcCatalog] =
    useState<Extract<MobileServerEvent, { type: "session-v2/rooms/cli/listSessions/ok" }>>();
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
  // One send function per socket generation: a repeated auth.ok on the same
  // socket keeps its Session handshake, a new socket gets a new one.
  const workSenderRef = useRef<{
    generation: number;
    send(event: import("@cjhyy/code-shell-core").MobileClientEvent): boolean;
  }>(undefined);
  const workSender = (generation: number) => {
    if (workSenderRef.current?.generation !== generation)
      workSenderRef.current = {
        generation,
        send: (request) => sendRef.current?.(request, generation) ?? false,
      };
    return workSenderRef.current.send;
  };
  const { settings: mobilePush, observe: observePush, cancel: cancelPush } = useRemotePush(sendRef);
  const [roomBrowserModel] = useState(
    () =>
      new RoomBrowserModel((event, generation) => sendRef.current?.(event, generation) ?? false),
  );
  const {
    observe: observeRoomReview,
    close: closeRoomReview,
    ...roomReview
  } = useRoomApprovalReview(sendRef);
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
  // A first send can use the Host's implicit session. Once an uncertain reply
  // identifies it, pin retries to that session even if the Host's selection moves.
  const uncertainMessageSessionsRef = useRef(new Map<string, string>());
  // Keep the exact prepared descriptors for an unconfirmed intent. Re-uploading
  // the same File creates a new uploadId and would change the Host fingerprint.
  const preparedMessagesRef = useRef(new Map<string, PreparedMessage>());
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
    bot?: BotStart;
    clientRequestId: string;
    /** Resent unchanged when a renewed relay socket replaced the one it went out on. */
    request: MobileSessionCreateEvent;
    permissionMode: PermissionMode;
    target: MobileSessionCreateTarget;
    replacesSessionId?: string;
    conversationRevision: number;
    connectionGeneration: number;
    timer?: ReturnType<typeof setTimeout>;
  } | null>(null);
  const {
    unsentCreatedSessionRef,
    replacementSourceRef,
    emptySessionReplacement,
    emptySessionReplacementRef,
    setEmptySessionReplacement,
  } = useUnusedSessionReplacement();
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
  const { notice, setNotice, clearLocalNotice, clearUncertain } = useRemoteNotice();
  const failSessionCreation = useCallback(
    (clientRequestId?: string, superseded = false): boolean => {
      const pending = pendingCreateRef.current;
      if (!pending || (clientRequestId && pending.clientRequestId !== clientRequestId))
        return false;
      clearTimeout(pending.timer);
      sessionReads.finishCreation(pending.clientRequestId);
      pendingCreateRef.current = null;
      if (
        pending.replacesSessionId &&
        emptySessionReplacementRef.current?.fromSessionId === pending.replacesSessionId
      )
        setEmptySessionReplacement({ fromSessionId: pending.replacesSessionId, status: "failed" });
      // An immediate replacement is created in the same React batch. Reporting the
      // old request as a failure here would mark the new project's draft as failed.
      if (!superseded) setSessionCreationFailures((value) => value + 1);
      return true;
    },
    [sessionReads],
  );
  const retireUnusedSession = useCallback(
    (id?: string) => {
      const source = replacementSourceRef.current;
      if (!id || source?.sessionId === id) {
        replacementSourceRef.current = null;
        const pending = pendingCreateRef.current;
        if (source && pending?.replacesSessionId === source.sessionId)
          failSessionCreation(pending.clientRequestId);
        setEmptySessionReplacement(undefined);
      }
      if (!id || unsentCreatedSessionRef.current?.sessionId === id)
        unsentCreatedSessionRef.current = null;
    },
    [
      failSessionCreation,
      setEmptySessionReplacement,
      replacementSourceRef,
      unsentCreatedSessionRef,
    ],
  );
  const beginMobileUpload = useCallback(
    (
      metadata: MobileAttachmentSummary,
      expectedGeneration: number,
      roomInput?: { roomId: string; sessionId?: string; inputId: string },
      resumable?: true,
    ): Promise<MobileUploadTicket> => {
      return new Promise((resolve, reject) => {
        if (!sendRef.current) {
          reject(new LocalInputError("mobile.notice.uploadOffline"));
          return;
        }
        const previous = uploadWaitersRef.current.get(metadata.clientId);
        if (previous) {
          clearTimeout(previous.timer);
          previous.reject(new LocalInputError("mobile.notice.uploadReplaced"));
        }
        const timer = setTimeout(() => {
          uploadWaitersRef.current.delete(metadata.clientId);
          reject(new LocalInputError("mobile.notice.uploadTimeout"));
        }, 10_000);
        uploadWaitersRef.current.set(metadata.clientId, {
          resolve,
          reject,
          timer,
          connectionGeneration: expectedGeneration,
        });
        if (
          !sendRef.current(
            {
              type: "attachment.upload.begin",
              ...metadata,
              ...(roomInput && { roomInput }),
              ...(resumable && { resumable }),
            },
            expectedGeneration,
          )
        ) {
          uploadWaitersRef.current.delete(metadata.clientId);
          clearTimeout(timer);
          reject(new LocalInputError("mobile.notice.uploadConnectionChanged"));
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
          reject(new Error(t("mobile.notice.ackTimeout")));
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

  const closedRef = useRef(false);
  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      clearTimeout(pendingCreateRef.current?.timer);
      pendingCreateRef.current = null;
      for (const upload of uploadAbortsRef.current)
        upload.abort(new LocalInputError("mobile.notice.remoteClosed"));
      uploadAbortsRef.current.clear();
      for (const waiter of uploadWaitersRef.current.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new LocalInputError("mobile.notice.remoteClosed"));
      }
      uploadWaitersRef.current.clear();
      for (const waiter of messageAckWaitersRef.current.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new LocalInputError("mobile.notice.remoteClosed"));
      }
      messageAckWaitersRef.current.clear();
      preparedMessagesRef.current.clear();
      roomRecovery.close();
    };
  }, [roomRecovery]);
  /** Which session id the chat view is bound to (for filtering live stream). */
  const boundSessionRef = useRef<string | undefined>(undefined);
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
  useCcModeRequestTimeout(ccModeRequest, {
    awaitingDecision: () => approvalsRef.current.some((a) => a.purpose === "room-permission-mode"),
    expire: () => {
      pendingCcOpenRef.current = null;
      setCcModeRequest(undefined);
      notifyLocal(setNotice, "mobile.notice.ccModeRequestTimeout");
    },
  });
  const ccHistoryKindRef = useRef<CcCliKind>("claude-code");
  const activeCwdRef = useRef<string | null | undefined>(undefined);
  const [loading, setLoading] = useState<RemoteApp["loading"]>({
    sessions: false,
    sessionHistory: false,
    rooms: false,
    projects: false,
    roomOpening: false,
    ccSessions: false,
  });

  const setLoadingKey = useCallback((key: keyof RemoteApp["loading"], value: boolean) => {
    setLoading((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
  }, []);

  const refreshSessions = useCallback(() => {
    void sessionReads.refreshCatalog();
  }, [sessionReads]);

  const updateApproval = useCallback((target: ApprovalRoute, change: Partial<PendingApproval>) => {
    const apply = (rows: PendingApproval[]) => rows.map((a) =>
      approvalMatchesRoute(a, target) ? { ...a, ...change } : a,
    );
    // Update the ref before sending. React may batch two presses in one tick.
    approvalsRef.current = apply(approvalsRef.current);
    setApprovals(apply);
  }, []);

  const clearApproval = useCallback(
    (requestId: string, route?: ApprovalRoute) => {
      const target = route ?? { requestId };
      relayDrafts.resolve(target);
      keptQuestions.delete(approvalRouteKey(target));
      if (approvalBadges.resolve(target)) void sessionReads.refreshCatalog();
      const matching = approvalsRef.current.filter((approval) =>
        approvalMatchesRoute(approval, target),
      );
      // Remember the complete worker route so a delayed replay cannot resurrect
      // a request already answered on desktop or in the originating IM chat.
      if (route?.sessionId) settledApprovalRoutesRef.current.add(approvalRouteKey(route));
      for (const approval of matching)
        settledApprovalRoutesRef.current.add(approvalRouteKey(approval));
      approvalsRef.current = approvalsRef.current.filter(
        (approval) => !approvalMatchesRoute(approval, target),
      );
      setApprovals((prev) => prev.filter((approval) => !approvalMatchesRoute(approval, target)));
    },
    [approvalBadges, sessionReads, relayDrafts, keptQuestions],
  );

  useEffect(() => {
    const deadlines = approvals.flatMap((approval) =>
      typeof approval.expiresAt === "number" ? [approval.expiresAt] : [],
    );
    if (!deadlines.length) return;
    const timer = setTimeout(
      () => {
        // Local expiry only hides a card. Another device may already have
        // removed the deadline, and the Host can replay that same request.
        const now = Date.now();
        approvalsRef.current = approvalsRef.current.filter(
          (approval) => approval.expiresAt === undefined || approval.expiresAt > now,
        );
        setApprovals(approvalsRef.current);
      },
      Math.max(0, Math.min(...deadlines) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [approvals]);

  const clearSessionUnread = useCallback((sessionId?: string) => {
    setUnreadSessionIds((prev) => clearUnreadSession(prev, sessionId));
  }, []);

  // Another Session's newer activity marks its row, from the directory alone.
  const workActivityRef = useRef<WorkActivity | undefined>(undefined);
  useEffect(() => {
    const open = activeRoomIdRef.current ? "room-" + activeRoomIdRef.current : boundSessionRef.current;
    const { activity, unread } = workActivityUnread(
      workActivityRef.current,
      workRead.status ? undefined : sessionReads.authorityKey(),
      workRead.sessions,
      open,
    );
    workActivityRef.current = activity;
    for (const row of workRead.sessions) {
      if (row.source.origin !== "cli-room" || !row.sessionId.startsWith("room-")) continue;
      const id = row.sessionId.slice(5);
      const changed = unread.includes(row.sessionId);
      roomBrowserModel.activity(id, row.lastActivityAt, changed);
      if (changed) markRoomUnread(id);
    }
    if (unread.length)
      setUnreadSessionIds((prev) => {
        let next = prev;
        for (const id of unread) next = markSessionUnread(next, id, open);
        return next;
      });
  }, [workRead.sessions, workRead.status, sessionReads]);

  const sessionCwdById = useMemo(() => {
    const out = new Map<string, string | null>();
    for (const s of sessions) out.set(s.id, s.cwd || null);
    return out;
  }, [sessions]);

  const addApproval = useCallback((a: PendingApproval) => {
    const key = approvalRouteKey(a);
    const waiting = keepWaitingRef.current.get(a.requestId);
    if (a.expiresAt === undefined && waiting?.route === key) waiting.resolve();
    if (settledApprovalRoutesRef.current.has(key)) return;
    if (a.sessionId && a.connectionId && a.generation !== undefined && a.skippable) {
      if (a.keepWaitable && keptQuestions.has(key)) return;
      if (!a.keepWaitable && a.expiresAt === undefined) {
        keptQuestions.add(key);
        if (keptQuestions.size > 64) keptQuestions.delete(keptQuestions.values().next().value!);
      }
    }
    approvalBadges.request(a); // any session's request badges its row; cards stay bound
    if (a.expiresAt !== undefined && a.expiresAt <= Date.now()) return;
    // Isolate to the bound session: an approval for some OTHER desktop session
    // must not pop on this phone's feed. If nothing is bound yet, auto-bind to
    // the approval's session (same first-coherent-conversation rule as streams)
    // so the request the user sees belongs to the conversation they're driving.
    if (activeRoomIdRef.current) return; // rooms don't surface chat approvals
    if (a.sessionId) {
      if (boundSessionRef.current && a.sessionId !== boundSessionRef.current) {
        if (relayChat.current?.row?.sessionId !== boundSessionRef.current ||
            !relayRequest(relayChat.current, a)) return;
        const lead = relayChat.current.row;
        if (!lead?.team) return;
        a = { ...a, relayedBy: {
          sessionId: lead.sessionId, teamId: lead.team.id, projectId: lead.projectId, hostId: lead.hostId,
        }};
      }
      // A pending creation owns the unbound view; only its acceptance binds it.
      if (!boundSessionRef.current && pendingCreateRef.current) return;
      if (!boundSessionRef.current) {
        boundSessionRef.current = a.sessionId;
        setActiveSessionId(a.sessionId);
      }
    }
    setApprovals((prev) => {
      // A relay must not replace another producer's decision with the same request id.
      if (prev.some((p) => (p.relayedBy || a.relayedBy) && p.requestId === a.requestId &&
          approvalRouteKey(p) !== approvalRouteKey(a))) return prev;
      const existing = prev.find((p) => approvalRouteKey(p) === approvalRouteKey(a));
      if (existing?.offline) return prev.map((p) => (p === existing ? a : p));
      if (!existing) return [...prev.filter((p) => p.requestId !== a.requestId), a];
      // The same request republished without a deadline (someone chose 一直等).
      if (existing.expiresAt === a.expiresAt && existing.keepWaitable === a.keepWaitable)
        return prev;
      return prev.map((p) =>
        p === existing ? { ...p, expiresAt: a.expiresAt, keepWaitable: a.keepWaitable } : p,
      );
    });
  }, [approvalBadges, keptQuestions]);

  // A lost acknowledgement must not strand a connected viewer. Re-select
  // once for a fresh list of authorized requests, never resend the decision.
  const submittedKey = JSON.stringify(approvals.filter(a => a.submitted && !a.offline).map(approvalRouteKey));
  useEffect(() => {
    if (submittedKey === "[]") return;
    const timer = setTimeout(() => {
      for (const a of approvalsRef.current) {
        if (!a.submitted || a.offline) continue;
        updateApproval(a, { offline: true });
        if (a.relayedBy) setRelayRefresh(n => n + 1);
      }
      requestActiveResyncRef.current();
    }, 12_000);
    return () => clearTimeout(timer);
  }, [submittedKey, updateApproval]);

  const beginSessionRead = useWorkSessionSelection({
    sessionReads,
    pendingCreateRef,
    boundSessionRef,
    unsentCreatedSessionRef,
    sendRef,
  });
  /** A new Session is usable on the connection that made it. A later one replaces it. */
  const leaveUnusedSession = useCallback(() => {
    const unused = unsentCreatedSessionRef.current;
    if (!unused || sendsRef.current || unused.generation === connectionGenerationRef.current)
      return;
    unsentCreatedSessionRef.current = null;
    if (boundSessionRef.current !== unused.sessionId || activeRoomIdRef.current) return;
    // This proves neither that its first message did not arrive nor authority on the
    // new socket. Keep the local content visible while both are settled.
    replacementSourceRef.current = unused;
    setEmptySessionReplacement({ fromSessionId: unused.sessionId, status: "pending" });
    setLoadingKey("sessionHistory", false);
  }, [replacementSourceRef, setEmptySessionReplacement, setLoadingKey, unsentCreatedSessionRef]);
  /** The Host has a message of this Session, so it is no longer an unused one. */
  const finishUnusedSession = useCallback(
    (id?: string) => {
      if (unsentCreatedSessionRef.current?.sessionId === id) unsentCreatedSessionRef.current = null;
    },
    [unsentCreatedSessionRef],
  );
  /** The Host registered this created Session: read it under the root it was created in. */
  const observeOriginalRegistration = useCallback(
    (id: string) => {
      const replacement = replacementSourceRef.current;
      const unsent = unsentCreatedSessionRef.current;
      const draft = sessionReads.getSnapshot().draftTarget;
      const source =
        replacement?.sessionId === id
          ? replacement
          : unsent?.sessionId === id
            ? unsent
            : draft?.sessionId === id
              ? {
                  target: { projectId: draft.projectId },
                  cwd: draft.cwd,
                  authority: sessionReads.authorityKey(),
                }
              : undefined;
      retireUnusedSession(id);
      if (!source?.authority) return;
      // A reconnect to the same Host and device resumes this read; navigation ends it.
      const revision = conversationRevisionRef.current;
      const current = () =>
        socketOnlineRef.current &&
        !activeRoomIdRef.current &&
        boundSessionRef.current === id &&
        !pendingCreateRef.current &&
        conversationRevisionRef.current === revision &&
        sessionReads.authorityKey() === source.authority;
      const root = workDraftRoot(source);
      if (root && current()) beginSessionRead(id, true, { ...root, current });
    },
    [
      beginSessionRead,
      retireUnusedSession,
      sessionReads,
      replacementSourceRef,
      unsentCreatedSessionRef,
    ],
  );
  // A fresh Session the authorized directory now lists was registered meanwhile.
  const candidate =
    replacementSourceRef.current?.sessionId ??
    (workRead.selection?.phase === "fresh" ? workRead.selection.sessionId : undefined);
  const freshListed =
    candidate && workRead.sessions.some((row) => row.sessionId === candidate)
      ? candidate
      : undefined;
  useEffect(() => {
    if (freshListed) observeOriginalRegistration(freshListed);
  }, [freshListed, observeOriginalRegistration]);
  const workReadPhase = workRead.selection?.phase;
  useEffect(() => {
    if (!workReadPhase || workReadPhase === "loading") return;
    setLoadingKey(activeRoomId ? "roomOpening" : "sessionHistory", false);
  }, [workReadPhase, activeRoomId, setLoadingKey]);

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
    beginSessionRead(sessionId, true);
  }, [beginSessionRead, setLoadingKey]);

  /** Leave the current conversation for a CLI room this tab opens or created. */
  const beginCcConversation = useCallback(() => {
    sessionReads.deselect();
    clearTimeout(pendingCreateRef.current?.timer);
    sessionReads.finishCreation();
    pendingCreateRef.current = null;
    retireUnusedSession();
    creationPermissionEchoRef.current = null;
    conversationRevisionRef.current += 1;
    setLoadingKey("sessionHistory", false);
    setLoadingKey("roomOpening", false);
  }, [sessionReads, retireUnusedSession, setLoadingKey]);

  const enterRoom = useCallback(
    (roomId: string, opened?: OpenedRoom, cc?: { sessionId: string; cwd: string }) => {
      activeRoomIdRef.current = roomId;
      setActiveRoomId(roomId);
      if (opened) setRooms((previous) => withOpenedRoom(previous, roomId, opened));
      // Refresh metadata even when this room was created after the last
      // room.list snapshot, so the mobile view can display read-only state.
      sendRef.current?.({ type: "session-v2/rooms/list" });
      ccHistorySessionRef.current = cc?.sessionId;
      ccHistoryCwdRef.current = cc?.cwd;
      boundSessionRef.current = undefined;
      setApprovals([]);
      setLoadingKey("sessionHistory", false);
      setLoadingKey("roomOpening", true);
      dispatchChat({ kind: "reset" });
      void sessionReads.select(
        "room-" + roomId,
        () => {},
        () => true,
      );
    },
    [sessionReads, setLoadingKey],
  );

  const {
    handle: handleGoalConsent,
    select: selectGoalConsent,

    consent: goalConsent,
    reply: replyGoalConsent,
  } = useRemoteGoalConsent({
    enabled: options.externalGoalConsent === true,
    selection: () => (activeRoomIdRef.current ? undefined : boundSessionRef.current),
    send: (event) => sendRef.current?.(event) ?? false,
    writable: () =>
      socketOnlineRef.current &&
      workRead.selection?.phase !== "denied" &&
      !loading.sessionHistory &&
      !!boundSessionRef.current,
  });

  const goalControls = useRemoteGoalControls({
    sessionId: activeRoomId ? undefined : activeSessionId,
    outputRevision:
      !activeRoomId &&
      workRead.selection?.phase === "ready" &&
      workRead.selection.sessionId === activeSessionId
        ? workRead.selection.session?.watermark
        : undefined,
    epoch: conversationRevisionRef.current,
    selection: () => ({
      sessionId: activeRoomIdRef.current ? undefined : boundSessionRef.current,
      epoch: conversationRevisionRef.current,
    }),
    loading: loading.sessionHistory,
    blocked: false,
    chat,
    running: workSelectionRunning(workRead.selection, activeRoomId ? undefined : activeSessionId),
    send: (event) => sendRef.current?.(event) ?? false,
    publish: (event, expected) => dispatchChat({ kind: "goalProjection", raw: event, expected }),
    notice: setNotice,
  });
  const ccRoomCreate = useRemoteCcRoomCreate({
    send: (event) => sendRef.current?.(event) ?? false,
    online: () => socketOnlineRef.current,
    revision: () => conversationRevisionRef.current,
    notice: setNotice,
    rooms: () => roomsRef.current,
    superseding: () => {
      pendingCcOpenRef.current = null;
      setCcModeRequest(undefined);
    },
  });

  const terminal = useMemo(() => new RemoteTerminalChannel(), []);
  const onServerEvent = useCallback(
    (event: MobileServerEvent, generation: number) => {
      if (event.type === "session-v2/rooms/checked" || event.type === "session-v2/rooms/error") {
        if (roomRecovery.receive(event, generation) || event.type === "session-v2/rooms/checked") return;
      }
      if (event.type === "composer.result") {
        receiveComposer.current?.(event, generation);
        return;
      }
      if (event.type === "auth.ok") {
        // Auth and confirmations may precede the render. Older effects must skip this connection.
        const newConnection = connectionGenerationRef.current !== generation;
        connectionGenerationRef.current = generation;
        const previousOwner = roomRecovery.authority;
        roomRecovery.connect(event, generation);
        setRoomDraftAuthority(roomRecovery.authority);
        if (previousOwner && previousOwner !== roomRecovery.authority) {
          turnQueuesRef.current = {};
          setTurnQueues({});
          queuedLocalMessagesRef.current = new QueuedLocalMessages();
        }
        setWriter(undefined);
        const pending = pendingCreateRef.current;
        if (
          pending &&
          pending.connectionGeneration !== generation &&
          failSessionCreation(pending.clientRequestId)
        )
          notifyLocal(setNotice, "mobile.notice.createInterrupted");
        if (
          newConnection ||
          sessionReads.hostId !== event.sessionReadHostId ||
          previousOwner !== roomRecovery.authority
        )
          resetModels();
        sessionReads.connect(event, workSender(generation));
        const unused = unsentCreatedSessionRef.current ?? replacementSourceRef.current;
        if (unused && unused.authority !== sessionReads.authorityKey()) retireUnusedSession();
      }
      const patchOpenedRoom = (roomId: string, opened: OpenedRoom) =>
        setRooms((previous) => withOpenedRoom(previous, roomId, opened));
      roomBrowserModel.observe(event, generation);
      if (optionsRef.current.externalCliSessions === false && isStandaloneRoomEvent(event)) {
        // Keep the lookup for a future interactive open warm while the phone
        // shows the read-only browser. Don't activate a room on a hidden tab.
        if (optionsRef.current.roomBrowser && event.type === "session-v2/rooms/list/ok") {
          setRooms(event.rooms);
          setLoadingKey("rooms", false);
        }
        if (optionsRef.current.externalRoomApprovals) {
          observeRoomAttention(event, activeRoomIdRef.current);
          observeRoomReview(event);
        }
        return;
      }
      streamBatcher.flush();
      if (sessionReads.observe(event)) return;
      if (observePush(event)) return;
      if (terminal.accept(event)) return;
      if (event.type === "auth.ok") leaveUnusedSession();
      if (handleGoalConsent(event) || goalControls.handle(event)) return;
      const created = ccRoomCreate.handle(event);
      if (created && created !== true) {
        beginCcConversation();
        ccHistoryKindRef.current = created.kind;
        enterRoom(created.roomId, created);
      }
      if (created && event.type !== "session-v2/rooms/list/ok") return;
      if (event.type === "auth.ok") {
        approvalBadges.connect(() => sessionReads.refreshCatalog());
        setComposerGeneration(event.capabilities?.composer === 1 ? generation : undefined);
        fileAttachmentsRef.current = event.capabilities?.fileAttachments === 1;
        largeUploadsRef.current = readLargeUploads(event.capabilities?.largeUploads);
        setLargeUploads(largeUploadsRef.current);
        nativeModelSelectionRef.current = event.capabilities?.nativeModelSelection === 1;
        setNativeModelSelection(nativeModelSelectionRef.current);
        ccRoomModelSelectionRef.current = event.capabilities?.ccRoomModelSelection === 1;
        setCcRoomModelSelection(ccRoomModelSelectionRef.current);
        sessionReplacementRef.current = event.capabilities?.sessionReplacement === 1;
        turnQueueSupportedRef.current = event.capabilities?.turnQueue === 1;
        setTurnQueueSupported(turnQueueSupportedRef.current);
      }
      observeRoomAttention(event, activeRoomIdRef.current);
      observeRoomReview(event);
      observeSubagents(event);
      switch (event.type) {
        case "auth.ok":
          socketOnlineRef.current = true;
          // Pull the world on connect.
          break;
        case "chat.accepted": {
          if (
            event.clientMessageId &&
            preparedMessagesRef.current.get(event.clientMessageId)?.roomId
          )
            break;
          const waiter = event.clientMessageId
            ? messageAckWaitersRef.current.get(event.clientMessageId)
            : undefined;
          const creation = pendingCreateRef.current;
          const currentCreation =
            creation &&
            creation.conversationRevision === conversationRevisionRef.current &&
            creation.connectionGeneration === connectionGenerationRef.current;
          const mayBind = event.clientRequestId
            ? currentCreation && creation.clientRequestId === event.clientRequestId
            : !creation &&
              (!emptySessionReplacementRef.current ||
                emptySessionReplacementRef.current.status === "complete") &&
              (event.clientMessageId
                ? Boolean(
                    waiter &&
                    waiter.conversationRevision === conversationRevisionRef.current &&
                    waiter.connectionGeneration === connectionGenerationRef.current,
                  )
                : false);
          const created =
            currentCreation &&
            mayBind &&
            (event.clientRequestId || !event.clientMessageId) &&
            event.sessionId;
          if (created) {
            const authority = sessionReads.authorityKey();
            if (!confirmsWorkCreation(event, creation, replacementSourceRef.current, authority)) {
              failSessionCreation(creation.clientRequestId);
              notifyLocal(setNotice, "mobile.notice.workspaceUnconfirmed");
              break;
            }
            clearTimeout(creation.timer);
            pendingCreateRef.current = null;
            if (event.clientRequestId) {
              const target = acceptedSessionTarget(event, creation.target);
              unsentCreatedSessionRef.current = {
                sessionId: created,
                bot: creation.bot,
                ...(creation.bot && { botTitle: creation.request.name }),
                generation: creation.connectionGeneration,
                inheritDesktopPermission: creation.request.inheritDesktopPermission,
                target,
                authority,
                cwd: event.cwd,
              };
              const root = workDraftRoot({ target, cwd: event.cwd });
              if (root) sessionReads.pinDraftTarget(created, root);
              if (creation.replacesSessionId) {
                replacementSourceRef.current = null;
                for (const { inputId } of sessionReads.forgetSession(creation.replacesSessionId)) {
                  uncertainMessageSessionsRef.current.delete(inputId);
                  clearUncertain(inputId);
                }
                setEmptySessionReplacement({
                  fromSessionId: creation.replacesSessionId,
                  toSessionId: created,
                  status: "complete",
                });
              }
            }
            if (creation.permissionMode !== permissionModeRef.current) {
              // The user can change the draft while creation is in flight. Apply
              // that choice to the new id, never to the previous selection.
              creationPermissionEchoRef.current = {
                sessionId: created,
                mode: permissionModeRef.current,
              };
              sendRef.current?.({
                type: "permission.setMode",
                sessionId: created,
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
                ? new Error(t("mobile.notice.ackConnectionChanged"))
                : undefined,
            );
          }
          if (mayBind && event.sessionId) {
            setActiveSessionId(event.sessionId);
            boundSessionRef.current = event.sessionId;
            clearSessionUnread(event.sessionId);
            if (sessionReads.getSnapshot().selection?.sessionId !== event.sessionId)
              beginSessionRead(event.sessionId);
            if (created) sessionReads.finishCreation(creation.clientRequestId, event.sessionId);
          }
          if (mayBind && "cwd" in event) setActiveSessionCwd(event.cwd ?? null);
          // session.create only assigned a draft id. The first V3 receipt
          // will request its registered directory row, even after navigation.
          if (event.clientMessageId) void sessionReads.refreshCatalog();
          break;
        }
        case "attachment.upload.ready": {
          const waiter = uploadWaitersRef.current.get(event.clientId);
          if (!waiter) break;
          uploadWaitersRef.current.delete(event.clientId);
          clearTimeout(waiter.timer);
          if (waiter.connectionGeneration !== connectionGenerationRef.current) {
            waiter.reject(new LocalInputError("mobile.notice.uploadReplyChanged"));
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
          waiter.reject(Object.assign(new Error(event.message), { code: event.code }));
          break;
        }
        case "session-v2/rooms/accepted": {
          const waiter = messageAckWaitersRef.current.get(event.clientMessageId);
          const prepared = preparedMessagesRef.current.get(event.clientMessageId);
          if (
            !prepared ||
            prepared.roomId !== event.roomId ||
            prepared.authority !== roomRecovery.authority ||
            generation !== connectionGenerationRef.current
          )
            break;
          setWriter((previous) =>
            previous?.roomId === event.roomId && previous.writer === "clear" ? undefined : previous,
          );
          if (!waiter) {
            preparedMessagesRef.current.delete(event.clientMessageId);
            clearUncertain(event.clientMessageId);
            prepared.late?.(event.clientMessageId, true);
          }
          settleMessageAck(
            event.clientMessageId,
            waiter && waiter.connectionGeneration !== connectionGenerationRef.current
              ? new Error(t("mobile.notice.ackConnectionChanged"))
              : undefined,
          );
          break;
        }
        case "chat.queued": {
          const waiter = messageAckWaitersRef.current.get(event.clientMessageId);
          const prepared = preparedMessagesRef.current.get(event.clientMessageId);
          if (event.target.kind === "room") {
            if (
              !prepared ||
              prepared.roomId !== event.target.roomId ||
              prepared.authority !== roomRecovery.authority ||
              generation !== connectionGenerationRef.current
            )
              break;
            if (!waiter) {
              preparedMessagesRef.current.delete(event.clientMessageId);
              clearUncertain(event.clientMessageId);
              prepared.late?.(event.clientMessageId, true);
            }
          } else if (
            prepared?.roomId ||
            (prepared?.sessionId && prepared.sessionId !== event.target.sessionId)
          )
            break;
          settleMessageAck(
            event.clientMessageId,
            waiter && waiter.connectionGeneration !== connectionGenerationRef.current
              ? new Error(t("mobile.notice.ackConnectionChanged"))
              : undefined,
            "queued",
          );
          break;
        }
        case "queue.state": {
          const { type: _type, ...state } = event;
          const applied = applyTurnQueueState(turnQueuesRef.current, state);
          if (applied.states !== turnQueuesRef.current) {
            // Older Hosts can reject the v3 read while verifying session.select.
            // Their queue.state is only a wake-up signal, never a v3 grant.
            if (state.target.kind === "session" && sessionReads.isBound(state.target.sessionId))
              workQueueRef.current.selected(state.target.sessionId);
            for (const entry of state.entries) {
              if (entry.ownDevice && entry.status !== "uncertain")
                clearUncertain(entry.clientMessageId);
            }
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
            notifyLocal(setNotice, "mobile.queue.lostUnconfirmed", {
              count: applied.lostUnconfirmed,
            });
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
            if (event.sessionId === boundSessionRef.current) setComposerSync((n) => n + 1);
            if (changingComposer.current ||
                sessionPermission(sessionReads.getSnapshot(), boundSessionRef.current)) break;
            permissionModeRef.current = event.mode;
            setPermissionModeState(event.mode);
          }
          break;
        case "run.stopResult": {
          const stop = pendingStop.current;
          if (!stop || event.requestId !== stop.requestId || event.sessionId !== stop.sessionId ||
              event.expectedRunId !== stop.expectedRunId) break;
          clearTimeout(stop.timer);
          pendingStop.current = undefined;
          if (boundSessionRef.current !== stop.sessionId) break;
          const turn = sessionReads.getSnapshot().selection?.session?.turns.at(-1);
          if (turn && (turn.turnId !== stop.expectedRunId || turn.status !== "inProgress")) break;
          if (event.status !== "accepted") {
            notifyLocal(setNotice, event.status === "stale" ? "mobile.notice.stopStale"
              : event.status === "rejected" ? "mobile.notice.stopRejected" : "mobile.notice.stopUnconfirmed");
            void sessionReads.refresh(true);
          }
          break;
        }
        case "approval.resolved":
          clearApproval(event.approvalId, { ...event, requestId: event.approvalId });
          break;
        case "session-v2/rooms/list/ok":
          setRooms(event.rooms);
          setLoadingKey("rooms", false);
          break;
        case "session-v2/rooms/projects/ok":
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
        case "session-v2/rooms/opened":
          // The room is internal CC-session transport; surface it as a 会话 to the
          // user (no room concept in the UI).
          if (event.status === "missing") {
            notifyLocal(setNotice, "mobile.notice.roomMissing");
            setActiveRoomId(undefined);
            setLoadingKey("roomOpening", false);
          }
          break;
        case "session-v2/rooms/closed":
          // Keep the internal room snapshot in sync (resolves activeRoom metadata).
          setRooms((prev) => prev.map((r) => (r.id === event.roomId ? { ...r, open: false } : r)));
          break;
        case "session-v2/rooms/error": {
          const card =
            event.approvalRequestId &&
            sentCcApprovalsRef.current.take(event.approvalRequestId, event.roomId);
          if (card) {
            // The CLI still waits for this answer: give the card back with the reason.
            if (card.roomId === activeRoomIdRef.current && event.roomId === card.roomId)
              setApprovals((prev) =>
                prev.some((p) => p.requestId === card.requestId)
                  ? prev
                  : [...prev, { ...card, error: event.message }],
              );
            else notifyFailure(setNotice, event.message, "mobile.notice.roomError");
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
              notifyFailure(setNotice, event.message, "mobile.notice.ccRoomOpenFailed");
            break;
          }
          if (event.clientMessageId) {
            const id = event.clientMessageId;
            const prepared = preparedMessagesRef.current.get(id);
            if (
              !event.roomId ||
              prepared?.roomId !== event.roomId ||
              (event.sessionId && event.sessionId !== prepared.thread) ||
              prepared.authority !== roomRecovery.authority ||
              generation !== connectionGenerationRef.current
            )
              break;
            const uncertain = event.uncertain || event.delivery === "unknown";
            const conflict = event.reason === "writer_occupied";
            if (conflict && event.roomId === activeRoomIdRef.current)
              setWriter({
                roomId: event.roomId,
                sessionId: prepared.thread,
                writer: "occupied",
                diagnostic: event.diagnostic,
              });
            if (!messageAckWaitersRef.current.has(id) && !uncertain) {
              preparedMessagesRef.current.delete(id);
              prepared.late?.(id, false);
              if (!conflict && event.roomId === activeRoomIdRef.current) setNotice(event.message);
            }
            settleMessageAck(
              id,
              uncertain
                ? new Error(event.message)
                : new MessageRejectedError(event.message, conflict),
            );
            break;
          }
          if (event.requestId) break;
          notifyFailure(setNotice, event.message, "mobile.notice.roomError");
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
            const route = event.approvalRoute;
            const current = approvalsRef.current.find((a) =>
              !a.roomId && a.submitted && a.requestId === event.approvalId &&
              (!route || approvalMatchesRoute(a, { ...route, requestId: event.approvalId! })),
            );
            if (!current) break;
            if (route?.status === "stale") clearApproval(current.requestId, current);
            else if (!route && current.asynchronous && !current.connectionId && current.generation === undefined)
              updateApproval(current, { submitted: undefined, error: event.message });
            else {
              // Only the Host replay can make an uncertain card answerable again.
              updateApproval(current, { offline: true, error: event.message });
              if (current.relayedBy) setRelayRefresh(n => n + 1);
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
            roomOpening: false,
            ccSessions: false,
          });
          break;
        case "goal.extended":
          // Surface a real failure; success is silent (the run simply continues).
          if (!event.ok) notifyFailure(setNotice, event.message, "mobile.notice.goalExtendFailed");
          break;
        case "model.current":
          // The worker confirmed the model actually applied. (No model display in
          // the phone UI yet; handled explicitly so it isn't a silent default.)
          break;
        case "runtime.models.ok":
          acceptModelCatalog(event, activeRoomIdRef.current ? undefined : boundSessionRef.current);
          break;
        case "approval.request": {
          // Legacy server-shaped approval (kept for back-compat).
          const details = summarizeApproval(undefined, event.risk, event.title, event.body);
          addApproval({
            requestId: event.approvalId,
            toolName: approvalToolName({ toolName: event.title }),
            description: "",
            summary: details.description,
            risk: details.risk,
            tooLong: details.tooLong,
            pathScoped: false,
          });
          break;
        }
        case "session-v2/rooms/cli/probe/ok":
          // kind guard: ignore a probe reply for a CLI we've since switched away
          // from (else a slow claude probe could overwrite a codex result).
          if (event.kind === ccCliKindRef.current) {
            setCcProbe({ available: event.available, reason: event.reason });
          }
          break;
        case "session-v2/rooms/cli/listSessions/ok":
          // cwd + kind echo guard: ignore a reply for a project/CLI we've left.
          if (
            event.cwd === activeProjectCwdRef.current &&
            event.kind === ccCliKindRef.current &&
            Boolean(event.all) === ccShowAllRef.current
          ) {
            setCcCatalog(event);
            setLoadingKey("ccSessions", false);
          }
          break;
        case "session-v2/rooms/cli/opened": {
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
            notifyLocal(setNotice, "mobile.notice.ccModelUnconfirmed");
            sendRef.current?.({ type: "session-v2/rooms/list" });
            break;
          }
          if (event.status === "missing") {
            notifyLocal(setNotice, "mobile.notice.ccRoomOpenFailed");
            break;
          }
          if (request.switching && event.roomId === activeRoomIdRef.current) {
            // Same conversation, restarted under a new mode: keep the feed and
            // subscription, only adopt the mode the Host actually applied.
            patchOpenedRoom(event.roomId, event);
            sendRef.current?.({ type: "session-v2/rooms/list" });
            break;
          }
          const cc = { sessionId: event.sessionId, cwd: request.cwd };
          enterRoom(event.roomId, event, cc);
          break;
        }
        case "session-v2/rooms/cli/approvalRequest": {
          // Only surface for the room this phone is viewing (rooms are shared, but
          // an approval card for some other room would be confusing here) — or
          // the Host mode card of this tab's own pending open, whose room may
          // not exist (or be bound here) yet.
          const forPendingOpen =
            event.req.purpose === "room-permission-mode" &&
            !!event.req.modeChange?.openRequestId &&
            event.req.modeChange.openRequestId === pendingCcOpenRef.current?.requestId;
          if (event.roomId !== activeRoomIdRef.current && !forPendingOpen) break;
          setApprovals((prev) =>
            prev.some((p) => p.roomId === event.roomId && p.requestId === event.req.requestId)
              ? prev
              : [...prev, roomApprovalCard(event.roomId, event.req)],
          );
          break;
        }
        case "session-v2/rooms/cli/approvalResolved":
          sentCcApprovalsRef.current.take(event.requestId, event.roomId);
          clearApproval(event.requestId, { requestId: event.requestId, roomId: event.roomId });
          break;
        default:
          break;
      }
    },
    [
      addApproval,
      approvalBadges,
      failSessionCreation,
      leaveUnusedSession,
      observeOriginalRegistration,
      retireUnusedSession,
      beginSessionRead,
      sessionReads,
      clearApproval,
      updateApproval,
      enterRoom,
      clearLocalNotice,
      clearUncertain,
      clearSessionUnread,
      handleGoalConsent,
      observeRoomAttention,
      observeRoomReview,
      observePush,
      observeSubagents,
      sessionCwdById,
      setLoadingKey,
      settleMessageAck,
      setNotice,
      streamBatcher,
      terminal,
    ],
  );

  const onRawLine = useCallback(
    (raw: unknown) => {
      const obj = raw as Record<string, unknown>;
      streamBatcher.flush();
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
              mcp?: { server: string; tool: string };
              description?: string;
              args?: Record<string, unknown>;
              riskLevel?: string;
            }
          | undefined;
        // Older hosts mirror internal worker requests on the mobile connection.
        if (
          typeof rq?.toolName === "string" &&
          rq.toolName.startsWith("__") &&
          rq.toolName !== "__ask_user__"
        )
          return;
        if (rq) {
          const details = summarizeApproval(rq.args, rq.riskLevel, rq.toolName, rq.description);
          const question = rq.toolName === "__ask_user__" || rq.toolName === "AskUserQuestion";
          const askOptions = question ? extractAskUserOptions(rq.args) : undefined;
          addApproval({
            requestId: String(params.requestId),
            sessionId: typeof params.sessionId === "string" ? params.sessionId : undefined,
            connectionId: typeof params.connectionId === "string" ? params.connectionId : undefined,
            generation: typeof params.generation === "number" ? params.generation : undefined,
            assignment: params.assignment as PendingApproval["assignment"],
            item: requestItem(params.item),
            expiresAt:
              typeof params.expiresAt === "number"
                ? localDeadline(params.expiresAt, obj.serverTime)
                : undefined,
            toolName: approvalToolName({
              ...rq,
              toolName: rq.toolName ?? t("mobile.tool.fallbackName"),
            }),
            ...(question
              ? { description: rq.description ?? "", summary: rq.description ?? details.summary, risk: details.risk }
              : details),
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
    },
    [
      acceptModelCatalog,
      resetModels,
      addApproval,
      clearApproval,
      observeOriginalRegistration,
      sessionCwdById,
      sessionReads,
      streamBatcher,
    ],
  );

  const requestActiveResync = useCallback(() => {
    const roomId = activeRoomIdRef.current;
    if (roomId) {
      void sessionReads.refresh();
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
    // The shared client restores an open Session itself after a reconnect.
    const selection = sessionReads.getSnapshot().selection;
    if (selection?.sessionId !== sessionId) {
      beginSessionRead(sessionId);
      return;
    }
    // Only a Session open in its authorized scope may be bound; its open binds it.
    if (!sessionReads.isBound(sessionId)) return;
    // Rebinding the viewer makes the Host replay the Session's pending
    // approvals, so a request whose decision never arrived regains its card.
    sendRef.current?.({ type: "session.select", sessionId });
  }, [beginSessionRead, sessionReads, setLoadingKey]);
  requestActiveResyncRef.current = requestActiveResync;

  const socket = useRemoteSocket({
    onServerEvent,
    onRawLine,
    onResyncNeeded: requestActiveResync,
  });
  useEffect(() => cancelPush, [socket.connectionGeneration, cancelPush]);
  // Decides which cards kept through a disconnect still wait. `pending` is
  // dropped with each connection, so a present one was read on the current one.
  // Only the open Session is read; a card of any other cannot be confirmed.
  const storedMode = sessionPermission(workRead, activeSessionId);
  useLayoutEffect(() => {
    if (!storedMode || activeRoomIdRef.current || activeSessionId !== boundSessionRef.current) return;
    permissionModeRef.current = storedMode;
    setPermissionModeState(storedMode);
  }, [activeSessionId, storedMode]);
  const readSelection = workRead.selection;
  const readSession = readSelection?.phase === "ready" ? readSelection.session : undefined;
  const waiting = readSession?.syncing ? undefined : readSession?.pending;
  const openSession =
    readSelection?.phase === "ready" || readSelection?.phase === "loading"
      ? readSelection.sessionId
      : undefined;
  useEffect(() => {
    if (socket.status !== "online") return;
    const ids =
      waiting && new Set([...waiting.approvals, ...waiting.questions].map((p) => p.requestId));
    const client = sessionReads.queueClient;
    if (ids && openSession)
      for (const a of approvalsRef.current)
        if (a.offline && a.sessionId === openSession && !a.relayedBy && !ids.has(a.requestId))
          noticeMissedDecision(
            setNotice,
            client.decision(openSession, a),
            () => sessionReads.isBound(openSession),
          );
    setApprovals((prev) =>
      prev.some((a) => a.offline)
        ? prev.flatMap((a) => {
            if (!a.offline) return [a];
            if (!openSession || (a.sessionId && a.sessionId !== openSession)) return [];
            if (!ids) return [a];
            if (!ids.has(a.requestId)) return [];
            // A summary has only the request id. Wait for the producer's
            // full route before enabling a generation-bound or submitted card.
            return a.submitted || a.connectionId || a.generation !== undefined
              ? [a] : [{ ...a, offline: undefined }];
          })
        : prev,
    );
  }, [socket.status, socket.connectionGeneration, waiting, openSession]);
  useEffect(() => {
    if (socket.connectionGeneration !== connectionGenerationRef.current) return;
    if (socket.status !== "online") {
      const revoked = socket.status === "unpaired" || socket.accountAccessRequired === true;
      if (revoked) retireUnusedSession();
      sessionReads.disconnect(revoked);
    }
  }, [
    sessionReads,
    socket.status,
    socket.connectionGeneration,
    socket.accountAccessRequired,
    retireUnusedSession,
  ]);
  useEffect(() => {
    // Without push the shared client polls the open Session, in the foreground only.
    const platform = remotePlatform();
    sessionReads.setForeground(!platform.isHidden());
    const ignore = () => {};
    return platform.subscribeLifecycle({
      online: ignore,
      focus: ignore,
      pageshow: ignore,
      visible: () => sessionReads.setForeground(true),
      hidden: () => sessionReads.setForeground(false),
    });
  }, [sessionReads]);
  useEffect(() => () => sessionReads.disconnect(), [sessionReads]);
  sendRef.current = (event, generation) =>
    socket.send(event.type === "session.select" ? selectGoalConsent(event) : event, generation);
  useEffect(() => {
    if (socket.status !== "online") closeRoomReview();
  }, [socket.status, closeRoomReview]);
  useEffect(
    () => terminal.bind(socket.send, socket.status === "online", socket.connectionGeneration),
    [terminal, socket.send, socket.status, socket.connectionGeneration],
  );

  const retryEmptySessionReplacement = useCallback(async () => {
    const source = replacementSourceRef.current;
    const warned = emptySessionReplacementRef.current?.unconfirmed;
    if (
      !source ||
      !socketOnlineRef.current ||
      activeRoomIdRef.current ||
      boundSessionRef.current !== source.sessionId ||
      pendingCreateRef.current ||
      emptySessionReplacementRef.current?.status === "complete"
    )
      return;
    const generation = connectionGenerationRef.current;
    const revision = conversationRevisionRef.current;
    // null: the reader's socket has not finished its handshake; its directory read retries.
    const found = await sessionReads
      .unusedSession(source.sessionId, source.authority)
      .catch((error: unknown) => (error instanceof MobileInputNotSent ? null : undefined));
    if (
      replacementSourceRef.current !== source ||
      generation !== connectionGenerationRef.current ||
      revision !== conversationRevisionRef.current ||
      pendingCreateRef.current ||
      !socketOnlineRef.current ||
      found === null
    )
      return;
    if (found === "registered") return observeOriginalRegistration(source.sessionId);
    if (!found) {
      setEmptySessionReplacement({ fromSessionId: source.sessionId, status: "failed" });
      notifyLocal(setNotice, "mobile.notice.replaceConnectionChanged");
      return;
    }
    // A message without a record can still come in over the old connection. Only the
    // Host can shut that out. Otherwise creating the Session again is for the person.
    const settled = !found.unknown && (!found.lost.length || sessionReplacementRef.current);
    if (!settled && !warned) {
      setEmptySessionReplacement({
        fromSessionId: source.sessionId,
        status: "failed",
        unconfirmed: true,
      });
      notifyLocal(setNotice, "mobile.notice.firstMessageUnconfirmed");
      return;
    }
    const clientRequestId = newRequestId();
    const permissionMode = permissionModeRef.current;
    const request: MobileSessionCreateEvent = {
      ...sessionCreateEvent(
        clientRequestId,
        source.target,
        permissionMode,
        source.inheritDesktopPermission,
      ),
      ...(settled && found.lost.length > 0 && { unanswered: found.lost }),
    };
    pendingCreateRef.current = {
      clientRequestId,
      request,
      permissionMode,
      target: source.target,
      bot: source.bot,
      replacesSessionId: source.sessionId,
      conversationRevision: conversationRevisionRef.current,
      connectionGeneration: generation,
      timer: setTimeout(() => {
        if (failSessionCreation(clientRequestId))
          notifyLocal(setNotice, "mobile.notice.replaceTimeout");
      }, 30_000),
    };
    setEmptySessionReplacement({ fromSessionId: source.sessionId, status: "pending" });
    setLoadingKey("sessionHistory", false);
    if (!sendRef.current?.(request, generation)) {
      failSessionCreation(clientRequestId);
      notifyLocal(setNotice, "mobile.notice.replaceConnectionChanged");
    } else sessionReads.suspendSelection();
  }, [
    failSessionCreation,
    setEmptySessionReplacement,
    setLoadingKey,
    setNotice,
    sessionReads,
    observeOriginalRegistration,
  ]);

  useEffect(() => {
    if (
      socket.status === "online" &&
      emptySessionReplacement?.status === "pending" &&
      !pendingCreateRef.current
    )
      retryEmptySessionReplacement();
  }, [
    socket.status,
    socket.connectionGeneration,
    workRead.sessions,
    emptySessionReplacement,
    retryEmptySessionReplacement,
  ]);

  useEffect(() => {
    if (socket.connectionGeneration !== connectionGenerationRef.current) return;
    socketOnlineRef.current = socket.status === "online";
    if (socketOnlineRef.current) return;
    setComposerGeneration(undefined);
    fileAttachmentsRef.current = false;
    largeUploadsRef.current = undefined;
    setLargeUploads(undefined);
    nativeModelSelectionRef.current = false;
    setNativeModelSelection(false);
    creationPermissionEchoRef.current = null;
    // The Host cancels a disconnected tab's pending CLI mode request; its reply
    // can never reach this socket, so stop showing it as pending.
    if (pendingCcOpenRef.current) {
      pendingCcOpenRef.current = null;
      setCcModeRequest(undefined);
    }
    if (failSessionCreation()) notifyLocal(setNotice, "mobile.notice.createInterrupted");
    clearTimeout(pendingStop.current?.timer);
    pendingStop.current = undefined;
    approvalBadges.disconnect(); // offline, nothing proves what still waits
    setLoadingKey("sessionHistory", false);
    setLoadingKey("roomOpening", false);
    // An offline tab may miss another device's resolution. Keep the open
    // Session's cards on screen, but without authority: only the Host's replay
    // or its list of waiting requests on the next connection restores that.
    // A room replays its own cards when it is attached again.
    const kept = approvalsRef.current
      .filter((approval) => !approval.roomId)
      .map((approval) => (approval.offline ? approval : { ...approval, offline: true }));
    approvalsRef.current = kept;
    setApprovals(kept);
    const error = new LocalInputError("mobile.notice.connectionLost");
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
  }, [socket.status, socket.connectionGeneration, failSessionCreation, setNotice, approvalBadges]);

  // ── actions ────────────────────────────────────────────────────────────
  const probeRoom = useCallback(
    async (roomId: string, inputId?: string) => {
      const original = inputId ? preparedMessagesRef.current.get(inputId) : undefined;
      const generation = connectionGenerationRef.current;
      const revision = conversationRevisionRef.current;
      const room = roomsRef.current.find((r) => r.id === roomId);
      if (
        !room ||
        (inputId &&
          (!original ||
            original.roomId !== roomId ||
            original.authority !== roomRecovery.authority ||
            (original.thread && original.thread !== room.sessionId)))
      )
        return;
      const sessionId = room.sessionId;
      const current = () =>
        socketOnlineRef.current &&
        activeRoomIdRef.current === roomId &&
        generation === connectionGenerationRef.current &&
        revision === conversationRevisionRef.current &&
        roomsRef.current.find((r) => r.id === roomId)?.sessionId === sessionId;
      const reply = await roomRecovery.read(
        {
          roomId,
          sessionId,
          ...(inputId &&
            original && {
              input: {
                clientMessageId: inputId,
                text: original.text,
                attachments: original.attachments,
              },
            }),
        },
        generation,
        (event, g) => sendRef.current?.(event, g) ?? false,
        current,
      );
      if (!current()) return;
      if (!inputId) setWriter(reply ?? { roomId, sessionId, writer: "unknown" });
      if (
        inputId &&
        reply?.delivery === "accepted" &&
        preparedMessagesRef.current.get(inputId) === original
      ) {
        preparedMessagesRef.current.delete(inputId);
        return "accepted" as const;
      }
    },
    [roomRecovery],
  );

  const checkDelivery = useCallback<NonNullable<RemoteApp["checkDelivery"]>>(
    async (kind, id, inputId) => {
      try {
        if (kind === "room") {
          const result = (await probeRoom(id, inputId)) ?? "unknown";
          if (result === "accepted") clearUncertain(inputId);
          return result;
        }
        if (activeRoomIdRef.current || boundSessionRef.current !== id) return "unknown";
        const generation = connectionGenerationRef.current;
        const revision = conversationRevisionRef.current;
        const authority = sessionReads.authorityKey();
        const receipt = await sessionReads.checkInput(id, inputId);
        if (
          !receipt ||
          // Listed in the queue, whose row now shows it. No runtime has taken it yet.
          receipt === "queued" ||
          !authority ||
          authority !== sessionReads.authorityKey() ||
          generation !== connectionGenerationRef.current ||
          revision !== conversationRevisionRef.current ||
          activeRoomIdRef.current ||
          boundSessionRef.current !== id ||
          receipt.status === "unknown"
        )
          return "unknown";
        sessionReads.forgetInput(inputId);
        uncertainMessageSessionsRef.current.delete(inputId);
        if (receipt.status === "accepted") {
          if (replacementSourceRef.current?.sessionId === id) observeOriginalRegistration(id);
          else finishUnusedSession(id);
          clearUncertain(inputId);
          void sessionReads.refresh();
        }
        if (receipt.status === "rejected") setNotice(receipt.message);
        if (receipt.status === "missing") notifyLocal(setNotice, "mobile.notice.inputMissing");
        return receipt.status;
      } catch {
        return "unknown";
      }
    },
    [
      probeRoom,
      sessionReads,
      setNotice,
      clearUncertain,
      finishUnusedSession,
      observeOriginalRegistration,
    ],
  );

  const workId = !activeRoomId && workRead.selection?.phase === "ready" &&
    workRead.selection.sessionId === activeSessionId ? activeSessionId : undefined;
  const occupied = sessionReads.queueClient.occupiedSession(workId);
  const workQueue = useSessionQueue(
    sessionReads.queueClient,
    workId,
    !!occupied ||
      !workRead.selection?.session ||
      workRead.selection.session.status?.runState === "unknown" ||
      socket.status !== "online" ||
      // A claim made before this socket shows the Session could not be delivered.
      (!!workId && !sessionReads.isBound(workId)),
    workSelectionRunning(workRead.selection, workId),
    async (entry) => {
      if (!workId || !entry.payload || boundSessionRef.current !== workId) return "unconfirmed";
      const scope = await sessionReads.inputScope(workId);
      const receipt = await sessionReads.submitInput(scope, entry.inputId, entry.payload);
      if (receipt.status === "accepted" || receipt.status === "rejected") {
        sessionReads.forgetInput(entry.inputId);
        void sessionReads.refresh();
      }
      if (receipt.status === "rejected") setNotice(receipt.message);
      return receipt.status === "accepted" ? "delivered" : "unconfirmed";
    },
    () => notifyLocal(setNotice, "mobile.notice.checkSession"),
  );
  const workQueueRef = useRef(workQueue);
  workQueueRef.current = workQueue;
  const unusedBot = unsentCreatedSessionRef.current;
  const bots = useBotChats({
    client: sessionReads.queueClient,
    online: socket.status === "online" && !workRead.status,
    activeId: activeRoomId ? undefined : activeSessionId,
    activeProject: activeProjectId,
    projects: workRead.projects, rows: workRead.sessions,
    draft: unusedBot?.bot && unusedBot.authority === sessionReads.authorityKey() &&
      unusedBot.target && typeof unusedBot.target === "object" && unusedBot.target.projectId
      ? { start: unusedBot.bot, sessionId: unusedBot.sessionId, projectId: unusedBot.target.projectId, title: unusedBot.botTitle }
      : undefined,
  });
  const leadChat = bots.current?.leadOnly && bots.current.row?.sessionId === activeSessionId &&
    workRead.selection?.sessionId === activeSessionId && workRead.selection?.phase === "ready" &&
    workRead.selection.bound && socket.status === "online" && !activeRoomId ? bots.current : undefined;
  const waitingMembers = leadChat ? botWaiting(leadChat) : [];
  const relayKey = JSON.stringify(waitingMembers.map(({row}) =>
    [row.sessionId, row.pendingApprovals, row.pendingQuestions]));
  useLayoutEffect(() => { relayChat.current = leadChat; });
  useEffect(() => {
    const lead = leadChat?.row;
    setApprovals(prev => {
      const next = prev.filter(a => !a.relayedBy ||
        (a.relayedBy.sessionId === lead?.sessionId && !!relayRequest(leadChat, a)));
      return next.length === prev.length ? prev : next;
    });
    // A request may have arrived before the first membership snapshot or
    // while this viewer was away. Do not select the member or change drafts.
    if (lead) for (const {row} of waitingMembers) {
      if (relayMember(leadChat, row.sessionId))
        void sessionReads.queueClient.botGroup(lead, row).catch(() => {});
    }
  }, [sessionReads, socket.connectionGeneration, bots.epoch, leadChat?.key, relayKey, relayRefresh]);
  const shownSelection = useBotMessages(sessionReads.queueClient, workRead.selection, bots.current);
  const sendChat = useCallback<RemoteApp["sendChat"]>(
    (input) => {
      // Ordinary drafts can wait inside sendMobileInput. A Bot draft needs
      // the new selection and its verified catalog before we can attach the
      // recipient. A stale submit handler must never skip that binding.
      if (!input.checkOnly && pendingCreateRef.current?.bot) {
        input.onRejected?.(t("mobile.notice.sessionCreating"));
        return Promise.resolve(false);
      }
      const bound = boundSessionRef.current;
      const work = !activeRoomIdRef.current;
      const chatting = work && !!(bots.input || bots.current);
      const ordinary = !input.command && !input.goalInput;
      const boundChat = chatting && bound && bound === activeSessionId &&
        (input.expectedSessionId === undefined || input.expectedSessionId === bound);
      if (!input.checkOnly && work && (
          (bots.blocked && ordinary) ||
          (chatting && !boundChat) ||
          (unsentCreatedSessionRef.current?.bot && (!bots.input || !ordinary)))) {
        input.onRejected?.(t("mobile.notice.selectionChanged"));
        return Promise.resolve(false);
      }
      sendsRef.current += 1;
      return sendMobileInput(
        {
          current: () => ({
            roomId: activeRoomIdRef.current,
            sessionId: boundSessionRef.current,
            generation: connectionGenerationRef.current,
            revision: conversationRevisionRef.current,
            rooms: roomsRef.current,
            replacement: emptySessionReplacementRef.current,
            roomChange: pendingCcOpenRef.current,
            turnQueue: turnQueueSupportedRef.current,
            creation: pendingCreateRef.current,
            changing: changingComposer.current,
            files: fileAttachmentsRef.current,
            nativeModels: nativeModelSelectionRef.current,
            online: socketOnlineRef.current,
            closed: closedRef.current,
            largeUploads: largeUploadsRef.current,
            mode: permissionModeRef.current,
          }),
          modelLabel: (key) =>
            modelCatalogRef.current.runtimeModels?.find((model) => model.key === key)?.label ??
            modelCatalogRef.current.nativeModelCatalog?.connections.find((c) => c.id === key)
              ?.label ??
            key,
          finishCreation: finishUnusedSession,
          clearUncertain,
          sessionPins: uncertainMessageSessionsRef.current,
          preparing: preparingRoomInputsRef.current,
          messages: preparedMessagesRef.current,
          queuedMessages: queuedLocalMessagesRef.current,
          uploads: uploadAbortsRef.current,
          checkDelivery,
          roomRecovery,
          composerGeneration,
          sessionReads,
          queueWork: async (id, key, text, payload, resend) => {
            const queue = workQueueRef.current;
            const snapshot = queue.state;
            if (input.guideRunId)
              return queue.prepare(id, key, text, payload, resend, input.guideRunId);
            if (!workSelectionRunning(sessionReads.getSnapshot().selection, id) &&
                !(snapshot?.sessionId === id && (snapshot.paused || snapshot.items.some(i => i.status !== "rejected")))) return;
            return queue.prepare(id, key, text, payload, resend);
          },
          socket,
          setNotice,
          beginMobileUpload,
          selectSession: (sessionId, generation) =>
            void sendRef.current?.({ type: "session.select", sessionId }, generation),
          waitForMessageAck,
          settleMessageAck,
        },
        // A Session model staged on this device does not become a Bot
        // override. This also applies to an already registered private chat,
        // which has no first-message identity field on later turns.
        boundChat && ordinary && !input.checkOnly ? {
          ...input,
          ...(bots.input && { bot: bots.input }),
          expectedSessionId: bound,
          turnModel: undefined,
          modelKey: undefined,
          nativeConnectionId: undefined,
          expectedModel: undefined,
          modelTraceSource: undefined,
        } : input,
      ).finally(() => {
        sendsRef.current -= 1;
        leaveUnusedSession();
        if (
          input.goalInput &&
          input.expectedSessionId === boundSessionRef.current &&
          !activeRoomIdRef.current
        ) {
          goalControls.refresh();
          setComposerSync((n) => n + 1);
        }
      });
    },
    [
      goalControls.refresh,
      bots.blocked, bots.input, bots.current, activeSessionId, unsentCreatedSessionRef,
      beginMobileUpload,
      checkDelivery,
      clearUncertain,
      composerGeneration,
      dispatchChat,
      finishUnusedSession,
      leaveUnusedSession,
      roomRecovery,
      sessionReads,
      setNotice,
      settleMessageAck,
      socket,
      waitForMessageAck,
    ],
  );

  const stopRun = useCallback(() => {
    const roomId = activeRoomIdRef.current;
    if (roomId) {
      // A CLI room runs in its own resident process, not a native session.
      // Closing it stops the process; the next message resumes the same CLI
      // conversation.
      socket.send({ type: "session-v2/rooms/close", roomId });
      return;
    }
    // Name the turn on screen, so a late Stop cannot end the one after it.
    const { selection } = sessionReads.getSnapshot();
    const target = sessionStopTarget(
      boundSessionRef.current, selection?.sessionId,
      selection?.phase === "ready" ? selection.session?.turns.at(-1) : undefined,
    );
    const refresh = () => {
      notifyLocal(setNotice, "mobile.notice.stopUnconfirmed");
      void sessionReads.refresh(true);
    };
    if (!target) return refresh();
    const prior = pendingStop.current;
    if (prior?.sessionId === target.sessionId && prior.expectedRunId === target.expectedRunId) return;
    clearTimeout(prior?.timer);
    const requestId = newRequestId();
    pendingStop.current = {
      ...target, requestId,
      timer: setTimeout(() => {
        if (pendingStop.current?.requestId !== requestId) return;
        pendingStop.current = undefined;
        const last = sessionReads.getSnapshot().selection?.session?.turns.at(-1);
        if (boundSessionRef.current === target.sessionId && last?.turnId === target.expectedRunId &&
            last.status === "inProgress") refresh();
      }, 12_000),
    };
    if (!socket.send({ type: "run.stop", ...target, requestId })) {
      clearTimeout(pendingStop.current.timer);
      pendingStop.current = undefined;
      refresh();
    }
  }, [socket, sessionReads]);

  // The shared directory already walks every authorized page.
  const loadMoreSessions = refreshSessions;
  const selectSession = useCallback(
    (id: string) => {
      if (!socketOnlineRef.current) {
        notifyLocal(setNotice, "mobile.connection.offlineTitle");
        return false;
      }
      const listed = sessions.find((session) => session.id === id);
      if (listed?.cliRoomId) {
        const room = roomsRef.current.find((item) => item.id === listed.cliRoomId);
        beginCcConversation();
        pendingCcOpenRef.current = null;
        setCcModeRequest(undefined);
        ccHistoryKindRef.current = listed.runtime === "codex" ? "codex" : "claude-code";
        clearSessionUnread(id);
        enterRoom(
          listed.cliRoomId,
          undefined,
          room?.sessionId ? { sessionId: room.sessionId, cwd: room.cwd } : undefined,
        );
        return true;
      }
      conversationRevisionRef.current += 1;
      clearTimeout(pendingCreateRef.current?.timer);
      sessionReads.finishCreation();
      sessionReads.deselect();
      pendingCreateRef.current = null;
      retireUnusedSession();
      creationPermissionEchoRef.current = null;
      setActiveSessionId(id);
      clearSessionUnread(id);
      const cwd = sessionCwdById.get(id);
      setActiveSessionCwd(cwd);
      if (cwd === null) {
        setActiveProjectCwd(null);
        setActiveProjectId(null);
      }
      boundSessionRef.current = id;
      ccHistorySessionRef.current = undefined;
      ccHistoryCwdRef.current = undefined;
      setActiveRoomId(undefined);
      setApprovals([]);
      setLoadingKey("roomOpening", false);
      setLoadingKey("sessionHistory", true);
      dispatchChat({ kind: "reset" });
      activeRoomIdRef.current = undefined;
      beginSessionRead(id, true);
      return true;
    },
    [
      clearSessionUnread,
      sessions,
      beginCcConversation,
      enterRoom,
      beginSessionRead,
      socket,
      sessionCwdById,
      setLoadingKey,
      retireUnusedSession,
      setNotice,
      sessionReads,
    ],
  );

  /** Select a project (like the desktop sidebar): set the one-true-source cwd and
   *  pull that project's chat sessions + external cc sessions. */
  const selectProject = useCallback(
    (projectIdOrCwd: string, options?: { replacingDraft?: boolean }) => {
      conversationRevisionRef.current += 1;
      sessionReads.suspendSelection();
      failSessionCreation(undefined, options?.replacingDraft);
      retireUnusedSession();
      setLoadingKey("sessionHistory", false);
      setLoadingKey("roomOpening", false);
      const project = projectsRef.current.find(
        (candidate) => candidate.id === projectIdOrCwd || candidate.path === projectIdOrCwd,
      );
      const cwd = project?.path ?? projectIdOrCwd;
      setActiveProjectId(project?.id ?? null);
      setActiveProjectCwd(cwd);
      socket.send({ type: "session-v2/rooms/projects" });
      // CC discovery (probe + listSessions) is driven by the auto-discover effect
      // keyed on the effective cwd — setting activeProjectCwd above triggers it.
      // Doing it here too would double-fetch.
    },
    [socket, setLoadingKey, sessionReads, failSessionCreation, retireUnusedSession],
  );

  const openCcSession = useCallback(
    (sessionId: string, cwd: string, mode?: PermissionMode, kind = ccCliKindRef.current) => {
      if (optionsRef.current.externalCliSessions === false) return;
      if (!socketOnlineRef.current) {
        notifyLocal(setNotice, "mobile.connection.offlineTitle");
        return;
      }
      beginCcConversation();
      ccHistoryKindRef.current = kind;
      const requestId = `cc-open-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      pendingCcOpenRef.current = {
        requestId,
        sessionId,
        cwd,
        ...(mode ? { mode } : {}),
        revision: conversationRevisionRef.current,
        switching: false,
      };
      setCcModeRequest({ ...(mode ? { mode } : {}), switching: false });
      const sent = socket.send({
        type: "session-v2/rooms/cli/openSession",
        sessionId,
        cwd,
        ...(mode ? { mode } : {}),
        kind,
        requestId,
        // The CLI starts on the first send. History belongs to the room Session.
        view: true,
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
        if (prepared.notice) notifyLocal(setNotice, prepared.notice);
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
        notifyLocal(setNotice, "mobile.connection.offlineTitle");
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
      const matches = (p: PendingApproval) => p.roomId === roomId && p.requestId === requestId;
      const a = approvalsRef.current.find(matches);
      if (!a) return; // approve-once: already resolved
      // An unsent response never reaches the CLI, which is still waiting.
      // Keep the card so the user can retry once the connection recovers.
      if (!socket.send({ type: "session-v2/rooms/cli/respondApproval", roomId, requestId, decision })) {
        notifyLocal(setNotice, "mobile.notice.approvalSendFailed");
        return;
      }
      sentCcApprovalsRef.current.remember(a);
      approvalsRef.current = approvalsRef.current.filter((p) => !matches(p));
      setApprovals((prev) => prev.filter((p) => !matches(p)));
    },
    [setNotice, socket],
  );

  const newSession = useCallback(
    (
      target?: MobileSessionCreateTarget,
      name?: string,
      defaultMode?: PermissionMode | "desktop",
      bot?: BotStart,
    ) => {
      const clientRequestId = newRequestId();
      const stableTarget = target === null ? { projectId: null } : target;
      if (!stableTarget || typeof stableTarget === "string") {
        notifyLocal(setNotice, "mobile.notice.chooseWorkspace");
        return false;
      }
      if (
        pendingCreateRef.current &&
        JSON.stringify(pendingCreateRef.current.target) === JSON.stringify(stableTarget)
      )
        return false;
      const permissionMode =
        defaultMode === "desktop" ? "default" : (defaultMode ?? permissionModeRef.current);
      const request = sessionCreateEvent(
        clientRequestId,
        stableTarget,
        permissionMode,
        defaultMode === "desktop",
        name,
      );
      if (!socket.send(request)) {
        if (!pendingCreateRef.current) setSessionCreationFailures((value) => value + 1);
        notifyLocal(setNotice, "mobile.notice.createOffline");
        return false;
      }
      // session.create supersedes this tab's pending CLI open on the Host.
      pendingCcOpenRef.current = null;
      setCcModeRequest(undefined);
      permissionModeRef.current = permissionMode;
      setPermissionModeState(permissionMode);
      conversationRevisionRef.current += 1;
      unsentCreatedSessionRef.current = null;
      replacementSourceRef.current = null;
      setEmptySessionReplacement(undefined);
      creationPermissionEchoRef.current = null;
      clearTimeout(pendingCreateRef.current?.timer);
      pendingCreateRef.current = {
        clientRequestId,
        request,
        permissionMode,
        target: stableTarget ?? null,
        bot,
        conversationRevision: conversationRevisionRef.current,
        connectionGeneration: connectionGenerationRef.current,
        timer: setTimeout(() => {
          if (failSessionCreation(clientRequestId))
            notifyLocal(setNotice, "mobile.notice.createTimeout");
        }, 30_000),
      };
      sessionReads.creating(clientRequestId);
      const { project: selectedProject, cwd: nextCwd } = sessionCreateCwd(
        stableTarget,
        projectsRef.current,
        activeCwdRef.current,
      );
      if (stableTarget && typeof stableTarget === "object") {
        setActiveProjectId(stableTarget.projectId);
        setActiveProjectCwd(
          stableTarget.projectId === null ? null : (selectedProject?.path ?? null),
        );
      }
      boundSessionRef.current = undefined;
      ccHistorySessionRef.current = undefined;
      ccHistoryCwdRef.current = undefined;
      // Only the matching Host acknowledgement can bind this draft.
      setActiveSessionId(undefined);
      setActiveRoomId(undefined);
      setActiveSessionCwd(nextCwd === undefined ? undefined : (nextCwd ?? null));
      setApprovals([]);
      setLoadingKey("sessionHistory", false);
      setLoadingKey("roomOpening", false);
      dispatchChat({ kind: "reset" });
      return true;
    },
    [socket, setLoadingKey, setNotice, failSessionCreation, sessionReads],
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
      if (!a || a.roomId || a.offline || a.submitted) return;
      if (a.expiresAt !== undefined && a.expiresAt <= Date.now()) {
        clearApproval(requestId, a);
        return;
      }
      updateApproval(a, { submitted: true, error: undefined });
      const sent = socket.send({ relay: a.relayedBy, ...sessionApproval(a, {
        ...opts, approved: decision === "approve",
      }).paired() });
      if (!sent) updateApproval(a, { submitted: undefined });
    },
    [socket, clearApproval, updateApproval],
  );
  const keepWaitingApproval = useCallback(
    (requestId: string): Promise<void> => {
      const a = approvalsRef.current.find((p) => p.requestId === requestId);
      if (!a?.keepWaitable || a.submitted || a.offline || a.expiresAt === undefined || a.expiresAt <= Date.now())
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
          () => settle(new Error(t("mobile.notice.waitUnconfirmed"))),
          KEEP_WAITING_ACK_MS,
        );
        pending.set(requestId, { route: approvalRouteKey(a), resolve: done, reject: settle });
        // Core republishes the request without a deadline; addApproval settles it.
        const sent = socket.send({ relay: a.relayedBy, ...sessionApproval(a, "keepWaiting").paired() });
        if (!sent) settle(new Error(t("mobile.notice.waitOffline")));
      });
    },
    [socket],
  );
  const setPermissionMode = useCallback(
    (mode: PermissionMode) => {
      // A CLI room's mode is a spawn-time argument of its process; the native
      // session mode does not govern it. Never pretend to change it here.
      if (activeRoomIdRef.current) return;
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
    conversationRevisionRef.current += 1;
    sessionReads.deselect();
    activeRoomIdRef.current = undefined;
    pendingCcOpenRef.current = null;
    setCcModeRequest(undefined);
    setActiveRoomId(undefined);
    ccHistorySessionRef.current = undefined;
    ccHistoryCwdRef.current = undefined;
    // The room's cards belong to the conversation being left and must not
    // block other conversations. The host keeps the requests pending and
    // replays them when the room is opened again.
    approvalsRef.current = approvalsRef.current.filter((approval) => !approval.roomId);
    setApprovals((prev) => prev.filter((approval) => !approval.roomId));
    setLoadingKey("roomOpening", false);
    setLoadingKey("sessionHistory", false);
    dispatchChat({ kind: "reset" });
  }, [setLoadingKey, sessionReads]);

  // activeRoom resolves the bound room's metadata (name/cwd) from the room.list
  // snapshot — used for the CC session's title/subtitle and the cc-history cwd.
  // There is no rendered room list; this lookup is internal.
  const selectedRoom = activeRoomId && workRead.selection?.sessionId === "room-" + activeRoomId
    ? workRead.selection.session : undefined;
  const link = selectedRoom?.status?.link ?? selectedRoom?.session?.link;
  const activeRoom = useMemo(() => {
    const room = rooms.find((r) => r.id === activeRoomId);
    return room && link ? { ...room, observing: link === "observing" } : room;
  }, [rooms, activeRoomId, link]);
  useEffect(() => viewing(activeRoomId), [viewing, activeRoomId]);
  useSubagentNavigation(subagents, socket, activeSessionId, activeRoomId);
  const workCwd =
    workRead.selection?.sessionId === activeSessionId ? workRead.selection?.cwd : undefined;
  const activeCwd = activeRoom?.cwd || workCwd || activeSessionCwd;
  const nativeRow = workRead.selection?.session?.session;
  const nativeScope =
    !activeRoomId &&
    workRead.selection?.phase === "ready" &&
    workRead.selection.bound &&
    nativeRow &&
    nativeRow.sessionId === activeSessionId
      ? JSON.stringify([
          nativeRow.hostId,
          activeSessionId,
          nativeRow.createdAt,
          nativeRow.projectId,
          workCwd,
        ])
      : undefined;
  const modelAccessLost =
    socket.accountAccessRequired ||
    (!activeRoomId && (workRead.status === "denied" || workRead.selection?.phase === "denied"));
  // Clear the old target before a newly mounted settings page requests its catalog.
  useLayoutEffect(() => {
    if (modelAccessLost) resetModels();
    else forgetNativeModels();
  }, [nativeScope, modelAccessLost, resetModels, forgetNativeModels]);
  const refreshRuntimeModels = useRuntimeModelRefresh(
    modelCatalog,
    socket,
    () => (activeRoomIdRef.current ? undefined : boundSessionRef.current),
    nativeScope,
  );
  const activeContextCwd = projectForCwd(activeCwd, projects)?.path ?? activeCwd;
  activeCwdRef.current = activeContextCwd;

  const roomBrowser = useRoomBrowser(
    roomBrowserModel,
    options.roomBrowser === true,
    socket.status,
    socket.connectionGeneration,
    projects,
    sessionReads,
    workRead,
  );
  // Connect-time catalog reads: one room.list (with approval snapshots) and the project list.
  useRoomListRequest(
    socket,
    requestRoomList,
    externalCliSessions || options.roomBrowser === true,
    roomBrowserModel,
    options.roomBrowser === true,
    setLoadingKey,
  );

  const ccDiscoverCwd = activeProjectCwd ?? activeContextCwd ?? null;
  const loadAllCcSessions = useCallback(() => {
    if (!discoverCliSessions || socket.status !== "online" || !ccDiscoverCwd) return;
    ccShowAllRef.current = true;
    setLoadingKey("ccSessions", true);
    if (
      !socket.send({ type: "session-v2/rooms/cli/listSessions", cwd: ccDiscoverCwd, kind: ccCliKind, all: true })
    )
      setLoadingKey("ccSessions", false);
  }, [socket, ccDiscoverCwd, ccCliKind, discoverCliSessions, setLoadingKey]);
  useEffect(() => {
    if (socket.status !== "online" || !ccDiscoverCwd) return;
    // Adopt this cwd as the project context so the listSessions echo guard
    // (event.cwd === activeProjectCwdRef.current) matches the reply.
    setActiveProjectCwd(ccDiscoverCwd);
    const project = projectForCwd(ccDiscoverCwd, projectsRef.current);
    if (project?.id) setActiveProjectId(project.id);
    if (!discoverCliSessions) return;
    setCcProbe(null);
    ccShowAllRef.current = false;
    setCcCatalog(undefined);
    setLoadingKey("ccSessions", true);
    socket.send({ type: "session-v2/rooms/cli/probe", kind: ccCliKind });
    socket.send({ type: "session-v2/rooms/cli/listSessions", cwd: ccDiscoverCwd, kind: ccCliKind });
  }, [socket.status, socket.send, ccDiscoverCwd, ccCliKind, discoverCliSessions, setLoadingKey]);

  const selectedWork = workRead.selection;
  const turnQueueTarget = activeTurnQueueTarget(activeRoomId, activeSessionId);
  const turnQueueTargetId = turnQueueTarget ? turnQueueKey(turnQueueTarget) : "";
  const turnQueueTargetRef = useRef(turnQueueTarget);
  turnQueueTargetRef.current = turnQueueTarget;
  // Session selection pushes queue.state once the Host has authorized this viewer.
  // Rooms need an explicit snapshot when opened or reconnected.
  useEffect(() => {
    if (socket.status === "online" && turnQueueSupported && activeRoomId)
      socket.send({ type: "queue.sync", target: { kind: "room", roomId: activeRoomId } });
  }, [socket.status, socket.connectionGeneration, socket.send, turnQueueSupported, activeRoomId]);
  const controlTurnQueue = useCallback(
    (action: "queue.cancel" | "queue.retry" | "queue.resume" | "queue.clear", entryId?: string) => {
      const target = turnQueueTargetRef.current;
      if (!target) return;
      const queue = workQueueRef.current;
      if (target.kind === "session" && queue.state?.sessionId === target.sessionId) {
        if (action === "queue.clear") return queue.clear();
        queue.edit(async q => {
          if (action === "queue.resume") await q.resume();
          else if (action === "queue.cancel" && entryId) await q.cancel(entryId);
          else if (entryId) await q.retry(entryId);
        });
        return;
      }
      if (!turnQueueSupportedRef.current) return;
      const sent =
        action === "queue.cancel" || action === "queue.retry"
          ? !!entryId && socket.send({ type: action, target, entryId })
          : socket.send({ type: action, target });
      if (!sent) notifyLocal(setNotice, "mobile.connection.offlineTitle");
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
  const shared = workQueue.state;
  const turnQueue = workQueue.display ?? (turnQueueTarget ? turnQueues[turnQueueTargetId] : undefined);
  const composer = useComposerCatalog({
    generation:
      socket.status === "online" &&
      !socket.accountAccessRequired &&
      composerGeneration === socket.connectionGeneration
        ? composerGeneration
        : undefined,
    target: activeRoomId
      ? activeRoom?.sessionId && !activeRoom.observing
        ? { kind: activeRoom.kind, id: activeRoomId, sessionId: activeRoom.sessionId }
        : undefined
      : activeSessionId &&
          selectedWork?.sessionId === activeSessionId &&
          selectedWork.phase === "ready"
        ? { kind: "work", id: activeSessionId }
        : undefined,
    selection: JSON.stringify([
      conversationRevisionRef.current,
      activeRoom?.cwd ?? selectedWork?.cwd,
    ]),
    state: JSON.stringify([
      composerSync,
      chat.goalId,
      chat.goalRevision,
      selectedWork?.session?.turns.at(-1)?.turnId,
      activeRoom?.permissionMode ?? permissionMode,
      activeRoom?.modelKey,
      activeRoom?.open,
      !!turnQueue?.entries.length,
      approvals.length,
      chat.run,
      selectedWork?.session?.status?.runState,
    ]),
    send: socket.send,
    receive: receiveComposer,
    pending: changingComposer,
    notice: setNotice,
    commit: (target, mode) => {
      if (target.kind === "work") {
        if (boundSessionRef.current !== target.id || activeRoomIdRef.current) return;
        permissionModeRef.current = mode;
        setPermissionModeState(mode);
        void sessionReads.refreshCatalog();
      } else if (activeRoomIdRef.current === target.id) {
        setRooms((prev) =>
          prev.map((room) =>
            room.id === target.id &&
            room.kind === target.kind &&
            room.sessionId === target.sessionId
              ? { ...room, permissionMode: mode }
              : room,
          ),
        );
      }
    },
  });
  const currentCcCatalog =
    ccCatalog?.cwd === ccDiscoverCwd && ccCatalog?.kind === ccCliKind ? ccCatalog : undefined;

  return {
    ...composer,
    turnQueueSupported: !!shared || turnQueueSupported,
    turnQueue: shared || turnQueueSupported ? turnQueue : undefined,
    copyQueuedText: shared ? workQueue.copyText : undefined,
    moveQueuedTurn: shared ? (id, to) => workQueue.edit((q) => q.move(id, to)) : undefined,
    cancelQueuedTurn,
    retryQueuedTurn,
    resumeTurnQueue,
    clearTurnQueue,
    guideRunId: !occupied && workId && sessionReads.isBound(workId) ? workQueue.guideRunId : undefined,
    guideQueued: !occupied && workId && sessionReads.isBound(workId) ? workQueue.guideQueued : undefined,
    status: socket.status,
    reauthenticate: socket.reauthenticate,
    mobilePush: socket.status === "online" ? mobilePush : undefined,
    emptySessionReplacement,
    retryEmptySessionReplacement,
    accessRequired: socket.accessRequired,
    accountAccessRequired: socket.accountAccessRequired,
    gatewayReason: socket.gatewayReason,
    accountEntryUrl: socket.accountEntryUrl,
    logoutError: socket.logoutError,
    deviceName: socket.deviceName,
    hostIdentity: socket.hostIdentity,
    bots,
    openQuickChat: sessionReads.openQuickChat,
    workSessionRead: {
      ...workRead,
      selection: shownSelection,
      writer: occupied && {
        sessionId: occupied.sessionId,
        async resolve(action) {
          const { sessionId } = occupied;
          const revision = conversationRevisionRef.current;
          const current = () => sessionReads.isBound(sessionId) &&
            revision === conversationRevisionRef.current && boundSessionRef.current === sessionId;
          if (!current()) throw Error("Session unavailable");
          const result = await sessionReads.queueClient.resolveWriter(occupied, action);
          if (result.kind === "forked") await sessionReads.refreshCatalog();
          if (!current()) throw Error("Session changed");
          return result;
        },
      },
      hostId: sessionReads.hostId,
      readRange: sessionReads.readRange,
      readMessage: sessionReads.readMessage,
      readItem: sessionReads.readItem,
      readFile: sessionReads.readFile,
      retry: sessionReads.retry,
      expand: sessionReads.expand,
      collapse: sessionReads.collapse,
      loadEarlier: sessionReads.loadEarlier,
      loadLatest: sessionReads.loadLatest,
    },
    chat,
    sessions,
    sessionsHasMore: false,
    loadMoreSessions,
    unreadSessionIds,
    activeSessionId,
    conversationRevision: conversationRevisionRef.current,
    sessionCreationFailures,
    cancelPendingCreation: () => {
      conversationRevisionRef.current++;
      sessionReads.suspendSelection();
      failSessionCreation();
      retireUnusedSession();
    },
    activeCwd,
    projects,
    activeRoom,
    activeRoomId,
    relayDrafts,
    approvals: approvals.filter((a) => !a.relayedBy ||
      (a.relayedBy.sessionId === activeSessionId && !!relayRequest(leadChat, a))),
    roomAttention,
    roomApprovalReview: { ...roomReview, close: closeRoomReview },
    subagents,
    permissionMode,
    runtimeModels,
    nativeModelSelection,
    largeUploads,
    runtimeModelsLoading,
    runtimeModelsError,
    refreshRuntimeModels,
    nativeModelCatalog,
    loading: workRead.catalogLoading ? { ...loading, sessions: true } : loading,
    notice,
    reloadHistory,
    logout: socket.logout,
    reconnectNow: socket.reconnectNow,
    sendChat,
    checkDelivery,
    roomDraftAuthority,
    roomWriter:
      writer && writer.roomId === activeRoom?.id && writer.sessionId === activeRoom.sessionId
        ? writer
        : undefined,
    checkRoomWriter:
      activeRoom && roomRecovery.enabled(socket.connectionGeneration)
        ? async () => {
            await probeRoom(activeRoom.id);
          }
        : undefined,
    stopRun,
    selectSession,
    newSession,
    refreshSessions,
    respondApproval,
    keepWaitingApproval,
    setPermissionMode,
    goalControlBusy: goalControls.busy,
    goalConsent:
      socket.status === "online" &&
      !activeRoomId &&
      workRead.selection?.phase !== "denied" &&
      goalConsent?.sessionId === activeSessionId
        ? (goalConsent ?? undefined)
        : undefined,
    replyGoalConsent,
    extendGoal,
    clearGoal,
    leaveRoom,
    activeProjectCwd,
    activeProjectId,
    selectProject,
    ccSessions: currentCcCatalog?.sessions ?? [],
    ccSessionsTotal: currentCcCatalog?.total ?? currentCcCatalog?.sessions.length ?? 0,
    loadAllCcSessions,
    ccProbe,
    ccCliKind,
    setCcCliKind,
    openCcSession,
    createCcRoom: externalCliSessions ? ccRoomCreate.create : undefined,
    ccRoomCreateSupported: externalCliSessions && ccRoomCreate.supported,
    ccRoomCreating: ccRoomCreate.creating,
    setCcRoomPermissionMode,
    setCcRoomModel,
    takeOverCcRoom,
    ccTakeOverError: ccTakeOver?.roomId === activeRoomId ? ccTakeOver?.error : undefined,
    ccRoomModelSelection,
    ccModeRequest,
    respondCcApproval,
    terminal,
    roomBrowser,
  };
}
