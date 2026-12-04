import React from "react";
import {
  defaultWsUrl,
  ProtocolClient,
  ProtocolRequestError,
  type ApprovalRequestPayload,
  type ConnectionState,
  type SessionSummary,
  type StreamEventPayload,
  type HubStreamCursor,
} from "./protocol.js";
import {
  appendUserMessage,
  initialChatState,
  reduceStream,
  type ChatState,
} from "../src/lib/streamReducer.js";
import {
  chatFromSnapshot,
  chatFromOutputJournal,
  isNewStreamEvent,
  sessionIdFromSearch,
  sessionTitle,
} from "./chat.js";
import { compareOutputCursors } from "../src/lib/outputJournalRecovery.js";
import {
  ApiError,
  browserId,
  discardUpload,
  uploadFile,
  type AuthSession,
  type UploadedFile,
} from "./auth.js";
import { reduceApprovals, type ApprovalState } from "./approvals.js";
import { readConfiguration, type HubConfiguration } from "./configuration.js";
import { useSessionCompaction } from "./useSessionCompaction.js";
import { SessionDrafts, type SubmittedDraft } from "./drafts.js";
import { readManagedSessions } from "./HubSessions.js";
import { HubApprovalCard } from "./HubApprovalCard.js";
import { captureApiScope, type ApiScope } from "./api-context.js";
import type { WorkbenchController } from "./workbench-types.js";
function newSessionId(): string {
  return browserId();
}

const noop = () => {};
const checkNoop = async () => {};
function isDeferredQuestion(payload: ApprovalRequestPayload): boolean {
  return payload.request.toolName === "__ask_user__" && payload.request.args.asynchronous === true;
}

export function useHubController({
  session,
  hub = false,
  onAuthLost = noop,
  onCheckAuth = checkNoop,
}: {
  session?: AuthSession;
  hub?: boolean;
  onAuthLost?: () => void;
  onCheckAuth?: () => Promise<void>;
}): WorkbenchController {
  // ProjectsGate remounts this controller for a different project/generation.
  // Late display metadata must not look like a new authority and retire Panels.
  const [projectId] = React.useState(() => (hub ? captureApiScope().projectId : null));
  const clientRef = React.useRef<ProtocolClient | null>(null);
  const [connection, setConnection] = React.useState<ConnectionState>("connecting");
  const [sessions, setSessions] = React.useState<SessionSummary[]>([]);
  const sessionsRef = React.useRef<SessionSummary[]>([]);
  const [confirmedSessionIds, setConfirmedSessionIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const confirmSession = React.useCallback((id: string) => {
    setConfirmedSessionIds((current) => (current.has(id) ? current : new Set([...current, id])));
  }, []);
  const [activeId, setActiveId] = React.useState<string>(
    () => sessionIdFromSearch(window.location.search) ?? newSessionId(),
  );
  const compaction = useSessionCompaction(activeId);
  const [chat, setChat] = React.useState<ChatState>(initialChatState());
  const [loadingSession, setLoadingSession] = React.useState<string | null>(null);
  const [approvalState, dispatchApprovals] = React.useReducer(reduceApprovals, {} as ApprovalState);
  const [pendingDecisions, setPendingDecisions] = React.useState<Record<string, boolean>>({});
  const [draft, setDraft] = React.useState("");
  const [files, setFiles] = React.useState<UploadedFile[]>([]);
  const draftStore = React.useRef(new SessionDrafts());
  const [draftsRevision, setDraftsRevision] = React.useState(0);
  const [uploadingFor, setUploadingFor] = React.useState<string | null>(null);
  const uploading = uploadingFor === activeId;
  const [workerNote, setWorkerNote] = React.useState<string | null>(null);
  const [replayNote, setReplayNote] = React.useState<string | null>(null);
  const [sessionErrors, setSessionErrors] = React.useState(() => new Map<string, string>());
  const [now, setNow] = React.useState(Date.now());
  const [sessionsVersion, setSessionsVersion] = React.useState(0);
  const [configuration, setConfiguration] = React.useState<HubConfiguration | null>(null);
  const [configurationVersion, setConfigurationVersion] = React.useState(0);
  const configurationRequest = React.useRef(0);
  const sessionsRequest = React.useRef(0);
  const activeIdRef = React.useRef<string>(activeId);
  const setError = React.useCallback((message: string, sessionId = activeIdRef.current) => {
    setSessionErrors((current) => {
      if ((current.get(sessionId) ?? "") === message) return current;
      const next = new Map(current);
      if (message) next.set(sessionId, message);
      else next.delete(sessionId);
      return next;
    });
  }, []);
  const error = sessionErrors.get(activeId) ?? "";
  const activeStreamCursor = React.useRef<HubStreamCursor | null>(null);
  const activeOutputCursor = React.useRef<string | null>(null);
  const outputRecoveryBlocked = React.useRef(false);
  const submissions = React.useRef(
    new Map<
      string,
      {
        clientMessageId: string;
        draft: SubmittedDraft;
        accepted: boolean;
      }
    >(),
  );
  const uncertainSubmissions = React.useRef(
    new Map<
      string,
      {
        clientMessageId: string;
        draft: SubmittedDraft;
      }
    >(),
  );
  const runPending = React.useRef(new Set<string>());
  const cancelPending = React.useRef(new Set<string>());
  const liveRuns = React.useRef(new Set<string>());
  const decisionPending = React.useRef(new Set<string>());
  const approvalRevision = React.useRef(0);
  const mounted = React.useRef(false);
  const uploadController = React.useRef<AbortController | null>(null);
  /** The project/workspace each draft upload was spooled in, to release it there. */
  const uploadScopes = React.useRef(new Map<string, ApiScope>());
  const loadingTranscript = React.useRef<{
    sessionId: string;
    events: StreamEventPayload[];
    bytes: number;
    overflow?: boolean;
    latestOutputCursor?: string;
    running?: boolean;
  } | null>(null);

  const syncDraft = React.useCallback((sessionId: string) => {
    setDraftsRevision((value) => value + 1);
    if (activeIdRef.current !== sessionId) return;
    const current = draftStore.current.get(sessionId);
    setDraft(current.text);
    setFiles(current.files);
  }, []);

  React.useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("session", activeId);
    window.history.replaceState(window.history.state, "", url);
  }, [activeId]);

  const restoreSubmission = React.useCallback(
    (submission: { clientMessageId: string; draft: SubmittedDraft }, reason?: string) => {
      const restored = draftStore.current.restore(submission.draft);
      syncDraft(submission.draft.sessionId);
      if (restored)
        setError(
          `${reason ? `${reason} ` : "消息未送达。"}${
            restored === "merged"
              ? "原内容和附件已放回输入框，之后输入的内容也已保留。"
              : "内容和附件已恢复，可以重试。"
          }`,
          submission.draft.sessionId,
        );
      if (activeIdRef.current === submission.draft.sessionId) {
        setChat((previous) => ({
          ...previous,
          run: "error",
          items: previous.items.filter(
            (item) => item.kind !== "user" || item.clientMessageId !== submission.clientMessageId,
          ),
        }));
      }
    },
    [syncDraft, setError],
  );

  const reportError = React.useCallback(
    (cause: unknown, sessionId = activeIdRef.current) => {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 401) onAuthLost();
      else setError(cause instanceof Error ? cause.message : "操作失败，请重试。", sessionId);
    },
    [onAuthLost, setError],
  );

  const refreshConfiguration = React.useCallback(async () => {
    if (!hub || !mounted.current) return;
    const request = ++configurationRequest.current;
    try {
      const next = await readConfiguration();
      if (mounted.current && request === configurationRequest.current) setConfiguration(next);
    } catch (cause) {
      if (mounted.current && cause instanceof ApiError && cause.status === 401) onAuthLost();
      // Configuration has its own error state in Settings. Keep chat usable
      // while a server is upgrading or temporarily cannot read its settings.
    }
  }, [hub, onAuthLost]);

  const refreshSessions = React.useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const request = ++sessionsRequest.current;
    try {
      const data = hub
        ? (await readManagedSessions()).sessions
        : (await client.listSessions()).data;
      if (clientRef.current === client && mounted.current && request === sessionsRequest.current) {
        const sorted = [...data].sort(
          (a, b) => (b.lastActiveAt ?? b.startedAt) - (a.lastActiveAt ?? a.startedAt),
        );
        sessionsRef.current = sorted;
        setSessions(sorted);
      }
    } catch (cause) {
      if (
        clientRef.current === client &&
        mounted.current &&
        (request === sessionsRequest.current || (cause instanceof ApiError && cause.status === 401))
      )
        reportError(cause);
    }
  }, [reportError, hub]);

  const recoverUncertainSubmissions = React.useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    for (const [sessionId, submission] of uncertainSubmissions.current) {
      try {
        const detail = await client.sessionDetail(sessionId);
        if (
          !mounted.current ||
          client !== clientRef.current ||
          uncertainSubmissions.current.get(sessionId) !== submission
        )
          continue;
        const restored = chatFromSnapshot(detail.data).chat;
        const consumed = restored.items.some(
          (item) => item.kind === "user" && item.clientMessageId === submission.clientMessageId,
        );
        if (consumed) {
          uncertainSubmissions.current.delete(sessionId);
          setDraftsRevision((value) => value + 1);
        } else if (!detail.data.running) {
          uncertainSubmissions.current.delete(sessionId);
          restoreSubmission(submission);
        }
      } catch (cause) {
        if (
          !mounted.current ||
          client !== clientRef.current ||
          uncertainSubmissions.current.get(sessionId) !== submission
        )
          continue;
        if (
          cause instanceof ProtocolRequestError &&
          cause.kind === "response" &&
          cause.code === -32001 &&
          cause.message === `Session not found: ${sessionId}`
        ) {
          uncertainSubmissions.current.delete(sessionId);
          restoreSubmission(submission);
        }
      }
    }
  }, [restoreSubmission]);

  const loadTranscript = React.useCallback(
    async (sessionId: string) => {
      const client = clientRef.current;
      if (!client) return false;
      const load: {
        sessionId: string;
        events: StreamEventPayload[];
        bytes: number;
        overflow?: boolean;
        latestOutputCursor?: string;
        running?: boolean;
      } = {
        sessionId,
        events: [],
        bytes: 0,
      };
      loadingTranscript.current = load;
      setLoadingSession(sessionId);
      try {
        const detail = await client.sessionDetail(sessionId, true);
        if (
          !mounted.current ||
          loadingTranscript.current !== load ||
          activeIdRef.current !== sessionId
        )
          return false;
        let latestRunning = load.running ?? detail.data.running;
        if (latestRunning) liveRuns.current.add(sessionId);
        else if (latestRunning === false) liveRuns.current.delete(sessionId);
        let durableChat: ChatState | undefined;
        let durableOutputCursor: string | null = null;
        let durableRecovered = false;
        let durableFailed = false;
        try {
          const durable = await chatFromOutputJournal(
            detail.data,
            async (options) => (await client.outputJournal(sessionId, options)).data,
            load.events,
            () => load.latestOutputCursor,
            detail.data.outputCoverage
              ? async () => (await client.outputCoverage(sessionId)).data
              : undefined,
            () =>
              mounted.current &&
              loadingTranscript.current === load &&
              activeIdRef.current === sessionId,
          );
          if (durable) {
            durableChat = durable.chat;
            durableOutputCursor = durable.outputCursor;
            durableRecovered = true;
          }
        } catch (cause) {
          // Older peers do not implement the v2 query; their existing snapshot
          // contract remains in force. Known v2 failures retain the notice.
          durableFailed = !(
            !detail.data.outputJournal &&
            cause instanceof ProtocolRequestError &&
            cause.kind === "response" &&
            cause.code === -32602 &&
            cause.message === "Unknown query type: output_journal"
          );
        }
        if (
          !mounted.current ||
          loadingTranscript.current !== load ||
          activeIdRef.current !== sessionId
        )
          return false;
        // Live notifications keep arriving while the durable query is pending.
        // Fold the final buffer only after that asynchronous recovery completes.
        const snapshot = chatFromSnapshot(detail.data, load.events);
        const restored = durableChat ?? snapshot.chat;
        activeOutputCursor.current = durableOutputCursor;
        latestRunning = load.running ?? detail.data.running;
        outputRecoveryBlocked.current = durableFailed;
        if (!durableFailed) activeStreamCursor.current = snapshot.cursor ?? null;
        setReplayNote(
          durableFailed
            ? "部分运行记录无法验证，已保留当前可见内容。请修复会话记录后重试。"
            : !durableRecovered && (snapshot.truncated || load.overflow)
              ? "这次运行的实时记录较长，已恢复已保存的内容；结束后重新打开可查看完整记录。"
              : null,
        );
        if (latestRunning || runPending.current.has(sessionId)) restored.run = "running";
        else if (
          latestRunning === false &&
          (restored.run === "running" || restored.run === "waiting")
        )
          restored.run = "idle";
        setChat((current) => (durableFailed ? current : restored));
        if (!durableFailed) confirmSession(sessionId);
        return !durableFailed;
      } catch (cause) {
        if (loadingTranscript.current === load && activeIdRef.current === sessionId)
          reportError(cause);
        return false;
      } finally {
        if (loadingTranscript.current === load) {
          loadingTranscript.current = null;
          if (mounted.current) setLoadingSession(null);
        }
      }
    },
    [reportError, confirmSession],
  );

  React.useEffect(() => {
    mounted.current = true;
    const client = new ProtocolClient(defaultWsUrl());
    clientRef.current = client;
    const offAuth = client.onAuthLost(onAuthLost);
    let approvalRefresh: Promise<void> | undefined;
    const refreshApprovals = () => {
      if (!hub || approvalRefresh) return;
      const generation = client.connectionGeneration;
      const revision = approvalRevision.current;
      const current = () =>
        mounted.current &&
        clientRef.current === client &&
        client.connectionGeneration === generation;
      const pending = client
        .approvalSnapshot()
        .then((snapshot) => {
          if (!current() || approvalRevision.current !== revision) return;
          if (
            !snapshot ||
            !Array.isArray(snapshot.approvals) ||
            snapshot.approvals.length > 256 ||
            !Array.isArray(snapshot.leases) ||
            snapshot.leases.length > 256
          )
            throw new Error("审批恢复快照无效，请重试。");
          approvalRevision.current++;
          dispatchApprovals({
            method: "serve/approvalSnapshot",
            params: { approvals: snapshot.approvals },
          });
          for (const lease of snapshot.leases)
            dispatchApprovals({ method: "serve/approvalLease", params: { ...lease } });
        })
        .catch((cause) => {
          if (!current()) return;
          // Old serve rejects this exact namespace with JSON-RPC MethodNotFound.
          // Only that explicit unsupported response may fall back to the existing
          // authenticated upgrade snapshot; permission/transport failures cannot.
          if (
            cause instanceof ProtocolRequestError &&
            cause.kind === "response" &&
            cause.code === -32601
          )
            client.reconnect();
          else reportError(cause);
        })
        .finally(() => {
          if (approvalRefresh === pending) approvalRefresh = undefined;
        });
      approvalRefresh = pending;
    };
    const recoverConnection = () => {
      setWorkerNote(null);
      setError("");
      void refreshSessions().then(() => {
        const id = activeIdRef.current;
        if (
          mounted.current &&
          clientRef.current === client &&
          (sessionsRef.current.some((item) => item.sessionId === id) ||
            liveRuns.current.has(id) ||
            runPending.current.has(id) ||
            uncertainSubmissions.current.has(id))
        )
          void loadTranscript(id);
      });
      void refreshConfiguration();
      void recoverUncertainSubmissions();
    };
    const offResync = client.onResync(() => {
      recoverConnection();
      refreshApprovals();
    });
    const offState = client.onStateChange((state) => {
      setConnection(state);
      if (state === "open") recoverConnection();
      else if (state === "closed") {
        if (hub) void onCheckAuth();
        setChat((prev) => ({ ...prev, run: "idle" }));
      }
    });
    const offNotify = client.onNotification((method, params) => {
      if (method === "serve/sessionsChanged") {
        void refreshSessions();
        setSessionsVersion((value) => value + 1);
        return;
      }
      if (method === "agent/runAccepted" && typeof params.sessionId === "string") {
        const submission = submissions.current.get(params.sessionId);
        if (submission) submission.accepted = true;
        confirmSession(params.sessionId);
        return;
      }
      if (method === "serve/configurationChanged") {
        void refreshConfiguration();
        setConfigurationVersion((value) => value + 1);
        return;
      }
      if (method === "agent/streamEvent") {
        const payload = params as unknown as StreamEventPayload;
        const { sessionId, event } = payload;
        if (event.type === "session_title") {
          // Title generation can finish after its turn and after another
          // conversation is selected. Refresh the shared sidebar/history too.
          void refreshSessions();
          setSessionsVersion((value) => value + 1);
        }
        const submission = submissions.current.get(sessionId);
        if (
          submission &&
          ["stream_request_start", "text_delta", "thinking_delta", "tool_use_start"].includes(
            String(event.type),
          )
        ) {
          submission.accepted = true;
          confirmSession(sessionId);
        }
        if (sessionId === activeIdRef.current) {
          if (loadingTranscript.current?.sessionId === sessionId) {
            const load = loadingTranscript.current;
            if (typeof event.outputCursor === "string")
              load.latestOutputCursor = event.outputCursor;
            const bytes = new TextEncoder().encode(JSON.stringify(payload)).length;
            load.events.push(payload);
            load.bytes += bytes;
            while (load.events.length > 2048 || load.bytes > 8 * 1024 * 1024) {
              const removed = load.events.shift();
              if (removed) load.bytes -= new TextEncoder().encode(JSON.stringify(removed)).length;
              load.overflow = true;
            }
          }
          if (outputRecoveryBlocked.current && event.type !== "session_title") return;
          if (typeof event.outputCursor === "string" && activeOutputCursor.current) {
            const order = compareOutputCursors(event.outputCursor, activeOutputCursor.current);
            if (order === undefined) {
              void loadTranscript(sessionId);
              return;
            }
            if (order <= 0) return;
            activeOutputCursor.current = event.outputCursor;
          }
          if (!isNewStreamEvent(payload, activeStreamCursor.current)) return;
          if (payload.hubEpoch && payload.hubSequence !== undefined)
            activeStreamCursor.current = { epoch: payload.hubEpoch, sequence: payload.hubSequence };
          setChat((prev) => reduceStream(prev, event));
        }
        if (event.type === "stream_request_start") setWorkerNote(null);
        if (event.type === "turn_complete") void refreshSessions();
        return;
      }
      if (method === "serve/sessionStatus") {
        setSessionsVersion((value) => value + 1);
        const { sessionId, running } = params;
        if (typeof sessionId !== "string" || typeof running !== "boolean") return;
        if (loadingTranscript.current?.sessionId === sessionId)
          loadingTranscript.current.running = running;
        if (running) liveRuns.current.add(sessionId);
        else liveRuns.current.delete(sessionId);
        if (!running && uncertainSubmissions.current.has(sessionId))
          void recoverUncertainSubmissions();
        if (sessionId === activeIdRef.current) {
          setChat((prev) =>
            running
              ? { ...prev, run: "running" }
              : prev.run === "running" || prev.run === "waiting"
                ? { ...prev, run: "idle" }
                : prev,
          );
        }
        void refreshSessions();
        return;
      }
      if (
        method === "agent/approvalRequest" ||
        method === "agent/approvalResolved" ||
        method === "serve/approvalSnapshot" ||
        method === "serve/approvalLease"
      ) {
        approvalRevision.current++;
        dispatchApprovals({ method, params });
        return;
      }
      if (method === "serve/workerExit") {
        liveRuns.current.clear();
        const clean = (params as { clean?: boolean }).clean;
        setWorkerNote(
          clean ? "服务进程已退出，发送消息会自动重启" : "服务进程异常退出，发送消息会自动重启",
        );
        setChat((prev) => ({ ...prev, run: "idle" }));
      }
    });
    client.connect();
    return () => {
      mounted.current = false;
      uploadController.current?.abort();
      offState();
      offResync();
      offNotify();
      offAuth();
      client.close();
      clientRef.current = null;
    };
  }, [
    refreshSessions,
    loadTranscript,
    confirmSession,
    refreshConfiguration,
    recoverUncertainSubmissions,
    onAuthLost,
    onCheckAuth,
    hub,
    reportError,
  ]);

  const hasLease = Object.values(approvalState).some(
    (a) => a.lease?.holderId && (a.lease.expiresAt ?? 0) > now,
  );
  React.useEffect(() => {
    if (!hasLease) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [hasLease]);

  const loadSelectedSession = async (sessionId: string): Promise<boolean> => {
    activeIdRef.current = sessionId;
    activeStreamCursor.current = null;
    activeOutputCursor.current = null;
    outputRecoveryBlocked.current = false;
    setActiveId(sessionId);
    syncDraft(sessionId);
    setChat(initialChatState());
    setReplayNote(null);
    if (
      !sessions.some((item) => item.sessionId === sessionId) &&
      !liveRuns.current.has(sessionId) &&
      draftStore.current.unsent().some((item) => item.sessionId === sessionId)
    )
      return false;
    return loadTranscript(sessionId);
  };

  const createNewSession = (): void => {
    const id = newSessionId();
    activeIdRef.current = id;
    activeStreamCursor.current = null;
    activeOutputCursor.current = null;
    outputRecoveryBlocked.current = false;
    loadingTranscript.current = null;
    setLoadingSession(null);
    setActiveId(id);
    syncDraft(id);
    setChat(initialChatState());
    setError("");
    setReplayNote(null);
  };

  const send = (options?: { modelTraceSource?: string }): boolean => {
    const currentDraft = draftStore.current.get(activeIdRef.current);
    const text = currentDraft.text.trim();
    const client = clientRef.current;
    if ((!text && !currentDraft.files.length) || !client || connection !== "open" || uploading)
      return false;
    const sessionId = activeIdRef.current;
    // A newly selected/reconnected session may still be running on the Host.
    // Its pending snapshot would also replace any optimistic user message.
    if (compaction.pending.has(sessionId) || loadingTranscript.current?.sessionId === sessionId)
      return false;
    if (
      runPending.current.has(sessionId) ||
      liveRuns.current.has(sessionId) ||
      chat.run === "running" ||
      chat.run === "waiting" ||
      Object.values(approvalState).some(
        (a) =>
          (!a.payload.sessionId || a.payload.sessionId === sessionId) &&
          !isDeferredQuestion(a.payload),
      ) ||
      uncertainSubmissions.current.has(sessionId)
    )
      return false;
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
    compaction.clear(sessionId);
    runPending.current.add(sessionId);
    const submission = {
      clientMessageId: browserId(),
      draft: draftStore.current.take(sessionId),
      accepted: false,
    };
    submissions.current.set(sessionId, submission);
    const attachments = submission.draft.draft.files;
    syncDraft(sessionId);
    setError("");
    setChat((prev) => ({
      ...appendUserMessage(
        prev,
        text,
        attachments.map((file) => ({
          name: file.name,
          mime: file.mimeType,
          size: file.size,
        })),
        submission.clientMessageId,
      ),
      run: "running",
    }));
    void client
      .run({
        sessionId,
        task: text,
        ...(options?.modelTraceSource ? { modelTraceSource: options.modelTraceSource } : {}),
        clientMessageId: submission.clientMessageId,
        displayText: text,
        ...(attachments.length ? { uploadIds: attachments.map((file) => file.id) } : {}),
      })
      .then(() => {
        if (mounted.current && clientRef.current === client) confirmSession(sessionId);
      })
      .catch((cause) => {
        if (!mounted.current) return;
        reportError(cause, sessionId);
        if (
          cause instanceof ProtocolRequestError &&
          (cause.kind === "transport" || cause.kind === "timeout")
        ) {
          uncertainSubmissions.current.set(sessionId, submission);
          setError("连接中断，重新连接后会核对这条消息是否已经送达。", sessionId);
        } else if (!submission.accepted)
          restoreSubmission(
            submission,
            cause instanceof Error
              ? cause.message === "upload not found or expired"
                ? "附件已失效，请移除后重新上传。"
                : cause.message
              : undefined,
          );
        if (activeIdRef.current === sessionId) setChat((prev) => ({ ...prev, run: "error" }));
      })
      .finally(() => {
        runPending.current.delete(sessionId);
        if (submissions.current.get(sessionId) === submission)
          submissions.current.delete(sessionId);
        if (
          mounted.current &&
          activeIdRef.current === sessionId &&
          !liveRuns.current.has(sessionId)
        ) {
          setChat((prev) => (prev.run === "running" ? { ...prev, run: "idle" } : prev));
        }
      });
    return true;
  };

  const decide = (payload: ApprovalRequestPayload, approved: boolean, answer?: string): void => {
    const client = clientRef.current;
    if (!client || connection !== "open" || decisionPending.current.has(payload.requestId)) return;
    const sessionId = payload.sessionId ?? activeIdRef.current;
    approvalRevision.current++;
    decisionPending.current.add(payload.requestId);
    setPendingDecisions((prev) => ({ ...prev, [payload.requestId]: true }));
    setError("");
    void client
      .approve(
        { ...payload, sessionId: payload.sessionId ?? activeIdRef.current ?? "" },
        approved,
        answer,
      )
      .then(() =>
        dispatchApprovals({
          method: "agent/approvalResolved",
          params: { requestId: payload.requestId },
        }),
      )
      .catch((cause) => reportError(cause, sessionId))
      .finally(() => {
        decisionPending.current.delete(payload.requestId);
        setPendingDecisions((prev) => {
          const next = { ...prev };
          delete next[payload.requestId];
          return next;
        });
      });
  };

  const keepWaiting = async (payload: ApprovalRequestPayload): Promise<void> => {
    const client = clientRef.current;
    if (!client || connection !== "open") throw new Error("not connected");
    const sessionId = payload.sessionId ?? activeIdRef.current;
    try {
      await client.keepWaiting({ ...payload, sessionId: sessionId ?? "" });
    } catch (cause) {
      reportError(cause, sessionId);
      throw cause;
    }
  };

  const stop = (): void => {
    const sessionId = activeIdRef.current;
    const client = clientRef.current;
    if (!client || connection !== "open" || cancelPending.current.has(sessionId)) return;
    cancelPending.current.add(sessionId);
    setError("", sessionId);
    void client
      .cancel(sessionId)
      .catch((cause) => reportError(cause, sessionId))
      .finally(() => cancelPending.current.delete(sessionId));
  };

  const addFiles = async (selected: FileList | null): Promise<void> => {
    if (!selected?.length || uploadController.current) return;
    const controller = new AbortController();
    const scope = captureApiScope();
    uploadController.current = controller;
    setUploadingFor(activeIdRef.current);
    setError("");
    const sessionId = activeIdRef.current;
    try {
      for (const file of Array.from(selected)) {
        if (!mounted.current || controller.signal.aborted) break;
        const uploaded = await uploadFile(file, { signal: controller.signal, scope });
        if (mounted.current && !controller.signal.aborted) {
          uploadScopes.current.set(uploaded.id, scope);
          draftStore.current.addFile(sessionId, uploaded);
          syncDraft(sessionId);
        }
      }
    } catch (cause) {
      reportError(cause, sessionId);
    } finally {
      if (uploadController.current === controller) uploadController.current = null;
      if (mounted.current) setUploadingFor(null);
    }
  };

  const approvals = Object.values(approvalState).filter(
    (a) => !a.payload.sessionId || a.payload.sessionId === activeId,
  );
  const approvalCount = (sessionId: string) =>
    Object.values(approvalState).filter((a) => a.payload.sessionId === sessionId).length;

  const running =
    chat.run === "running" ||
    chat.run === "waiting" ||
    approvals.some((a) => !isDeferredQuestion(a.payload));
  const localDrafts = React.useMemo(
    () =>
      draftStore.current
        .unsent()
        .filter((item) => !sessions.some((session) => session.sessionId === item.sessionId)),
    [draftsRevision, sessions],
  );
  const workspaceCwd =
    configuration?.workspace.path ??
    sessions.find((item) => item.sessionId === activeId)?.cwd ??
    sessions[0]?.cwd ??
    null;
  const workspaceName = workspaceCwd?.split(/[\\/]/).filter(Boolean).pop() ?? "服务端工作区";
  const empty = chat.items.length === 0 && approvals.length === 0;
  const loading = loadingSession === activeId;
  const activeSession = sessions.find((item) => item.sessionId === activeId);
  const title =
    empty && !loading
      ? "新对话"
      : activeSession?.customTitle ||
        chat.title ||
        activeSession?.title ||
        activeSession?.preview?.trim() ||
        sessionTitle(chat, loading ? "正在加载会话…" : (activeId ?? "新对话"));
  const established = confirmedSessionIds.has(activeId) || !!activeSession;
  return {
    compaction: hub
      ? {
          available: established,
          pending: compaction.pending.has(activeId),
          message: compaction.message,
          submit: () => {
            const id = activeIdRef.current;
            if (id !== activeId || compaction.pending.has(id)) return;
            const current = draftStore.current.get(id);
            const client = clientRef.current;
            if (current.text.trim() !== "/compact" || current.files.length || uploading) {
              compaction.report(id, "请单独输入 /compact，并保留附件供下一条消息使用。");
            } else if (!established) {
              compaction.report(id, "发送第一条消息后才能压缩此会话。");
            } else if (
              !client ||
              connection !== "open" ||
              loading ||
              running ||
              approvals.length > 0 ||
              runPending.current.has(id) ||
              liveRuns.current.has(id) ||
              uncertainSubmissions.current.has(id)
            ) {
              compaction.report(id, "请等待连接和当前会话就绪后再压缩。");
            } else {
              draftStore.current.setText(id, "");
              syncDraft(id);
              void compaction.run(id, client);
            }
          },
        }
      : undefined,
    host: hub ? "hub" : "legacy",
    workspaceApi: hub,
    connection,
    retryConnection: () => clientRef.current?.retryNow(),
    session,
    activeId,
    // A paged catalog can omit older sessions. Successful history recovery or
    // Host run acceptance also proves the ID; a local unsent draft never does.
    panelSessionId: established ? activeId : undefined,
    loading,
    chat,
    sessions,
    workspaceCwd,
    workspaceName,
    title,
    workspaceKey: projectId ? `project:${projectId}` : (workspaceCwd ?? "hub"),
    configuration,
    configurationVersion,
    sessionsVersion,
    draft,
    files,
    uploading,
    uploadBusy: uploadingFor !== null,
    // A submission awaiting delivery confirmation (in any session) exists only
    // in this page's memory until the Hub confirms it, like an unsent draft.
    hasUnsent: draftStore.current.unsent().length > 0 || uncertainSubmissions.current.size > 0,
    localDrafts: localDrafts.map((item) => ({ ...item, cwd: workspaceCwd })),
    uncertain: uncertainSubmissions.current.has(activeId),
    running,
    approvals: Object.values(approvalState).map((a) => ({
      id: a.payload.requestId,
      sessionId: a.payload.sessionId,
      ...(isDeferredQuestion(a.payload) ? { asynchronous: true } : {}),
    })),
    approvalCount,
    // Keep unanswered form state for each request while other sessions are open.
    // A resolution removes its card; changing the selected session only hides it.
    approvalContent: Object.values(approvalState).map((a) => (
      <HubApprovalCard
        key={a.payload.requestId}
        payload={a.payload}
        hidden={!!a.payload.sessionId && a.payload.sessionId !== activeId}
        onDecide={decide}
        onKeepWaiting={keepWaiting}
        busy={
          !!pendingDecisions[a.payload.requestId] ||
          !!(a.lease?.holderId && (a.lease.expiresAt ?? 0) > now)
        }
        connected={connection === "open"}
      />
    )),
    workerNote,
    replayNote,
    error,
    clearError: () => setError(""),
    setDraft: (text) => {
      draftStore.current.setText(activeIdRef.current, text);
      syncDraft(activeIdRef.current);
    },
    removeFile: (id) => {
      draftStore.current.removeFile(activeIdRef.current, id);
      syncDraft(activeIdRef.current);
      // Each spooled upload holds server quota until sent or expired; release it
      // now so an emptied composer can attach again. Best effort: expiry remains.
      const scope = uploadScopes.current.get(id);
      uploadScopes.current.delete(id);
      void discardUpload(id, scope).catch(() => {});
    },
    selectSession: async (id) => {
      await loadSelectedSession(id);
    },
    selectPanelSession: async (id) => {
      const client = clientRef.current;
      if (connection !== "open" || !client) throw new Error("连接已断开，重新连接后才能关联对话。");
      if (!sessionsRef.current.some((item) => item.sessionId === id))
        throw new Error("此对话不在当前项目中，请刷新后重新选择。");
      const generation = client.connectionGeneration;
      if (
        !(await loadSelectedSession(id)) ||
        !mounted.current ||
        clientRef.current !== client ||
        client.connectionGeneration !== generation ||
        activeIdRef.current !== id
      )
        throw new Error("对话未能就绪，请重试关联。");
      return id;
    },
    newSession: createNewSession,
    send,
    stop,
    addFiles,
    refreshSessions,
    refreshConfiguration,
    onAuthLost,
  };
}
