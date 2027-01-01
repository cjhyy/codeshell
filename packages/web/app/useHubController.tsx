import {
  hubSummary,
  optimisticInput,
  type InputSubmission,
  currentInputScope,
  persistedUserInput,
  showsInput,
  showSubmission,
} from "./hub-session/submission.js";
import React from "react";
import type { SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";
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
import { initialChatState, reduceStream, type ChatState } from "../src/lib/streamReducer.js";
import {
  chatFromSnapshot,
  chatFromOutputJournal,
  isNewStreamEvent,
  isIdentitylessLiveFragment,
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
import { HubSessionContext, unreadHistoryNote } from "./hub-session-context.js";
import { SessionDrafts } from "./drafts.js";
import { HubApprovalCard } from "./HubApprovalCard.js";
import { captureApiScope, type ApiScope } from "./api-context.js";
import { HubQuickChat } from "./HubQuickChat.js";
import { useBotChats } from "../src/hooks/useBotChats.js";
import { useBotDraftList } from "../src/hooks/useBotDraftList.js";
import type { BotDraft } from "../src/lib/botChats.js";
import { hubInput, useHubQueue } from "./hub-session/queue.js";
import { HubSessionLink } from "./hub-session/link.js";
import { hubAccessRefused, hubNotSent } from "./hub-session/transport.js";
import type { HubOptimisticInput } from "./hub-session/types.js";
import type { WorkbenchController } from "./workbench-types.js";
import { HubRunAuthority } from "./hub-run-authority.js";
function newSessionId(): string {
  return browserId();
}

const noop = () => {};
const checkNoop = async () => {};
const runEvents = ["stream_request_start", "text_delta", "thinking_delta", "tool_use_start"];
const outputGap = "部分运行记录无法验证，已保留当前可见内容。请修复会话记录后重试。";
const hubUpgradeNote = "当前 Hub 仅供查看，请升级后再发送。";
const hubDeniedNote = "此会话不在当前 Hub 工作区中，无法继续发送；草稿已保留。";
// A legacy serve answers a running Session only from durable records; text
// streamed before this page opened is absent until the run ends.
const liveTailNote =
  "已显示已保存的记录；本页打开前正在生成、尚未保存的内容暂不可见，运行结束后重新打开可查看完整记录。";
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
  // The Hub's only Session reader; a legacy serve keeps its own queries.
  const [link] = React.useState(() => (hub ? new HubSessionLink() : undefined));
  const [, setLinkVersion] = React.useState(0);
  /** Connection generation on which each Session was read (or took input) here. */
  const writableOn = React.useRef(new Map<string, number>());
  const [connection, setConnection] = React.useState<ConnectionState>("connecting");
  const [sessions, setSessions] = React.useState<SessionSummary[]>([]);
  const sessionsRef = React.useRef<SessionSummary[]>([]);
  const [confirmedSessionIds, setConfirmedSessionIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [initial] = React.useState(() => {
    const linked = sessionIdFromSearch(window.location.search);
    return { id: linked ?? newSessionId(), local: !linked };
  });
  const [activeId, setActiveId] = React.useState<string>(initial.id);
  const botDrafts = React.useRef(new Map<string, BotDraft & { epoch: symbol }>());
  /** Whether a Session's Host context is on screen before it takes new input. */
  const [context] = React.useState(
    () => new HubSessionContext(initial.local ? initial.id : undefined),
  );
  const knownToHost = (id: string) =>
    liveRuns.current.has(id) || sessionsRef.current.some((item) => item.sessionId === id);
  const needsHistory = (id: string) => hub && context.needsHistory(id, knownToHost(id));
  const confirmSession = React.useCallback(
    (id: string) => {
      context.confirm(id);
      botDrafts.current.delete(id);
      setConfirmedSessionIds((current) => (current.has(id) ? current : new Set([...current, id])));
    },
    [context],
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
  const submissions = React.useRef(new Map<string, InputSubmission>());
  const loadTranscriptRef = React.useRef<(id: string, background?: boolean) => Promise<boolean>>(
    async () => false,
  );
  const uncertainSubmissions = React.useRef(new Map<string, InputSubmission>());
  const verifiedInputs = React.useRef(new Map<string, Map<string, InputSubmission>>());
  const receiptChecks = React.useRef(
    new Map<InputSubmission, { client: ProtocolClient; generation: number }>(),
  );
  const runPending = React.useRef(new Set<string>());
  const cancelPending = React.useRef(new Set<string>());
  const liveRuns = React.useRef(new Set<string>());
  /** Latest Host run status per Session on the current connection. */
  const [runAuthority] = React.useState(() => new HubRunAuthority());
  const reconcileRuns = React.useRef<(sessionIds: Iterable<string>) => void>(noop);
  const decisionPending = React.useRef(new Set<string>());
  const approvalRevision = React.useRef(0);
  const mounted = React.useRef(false);
  const uploadController = React.useRef<AbortController | null>(null);
  /** The project/workspace each draft upload was spooled in, to release it there. */
  const uploadScopes = React.useRef(new Map<string, ApiScope>());
  const loadingTranscript = React.useRef<{
    sessionId: string;
    generation: number;
    background: boolean;
    events: StreamEventPayload[];
    bytes: number;
    overflow?: boolean;
    latestOutputCursor?: string;
    running?: boolean;
    refreshOutput?: boolean;
    reloadAfterRun?: boolean;
  } | null>(null);
  /** Legacy view showing only durable data while its run's live tail is missing. */
  const liveTailSession = React.useRef<string | null>(null);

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
    (submission: InputSubmission, reason?: string) => {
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
          run: submission.sessionStreamed ? previous.run : "error",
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

  const catalogFailure = React.useRef<{ sessionId: string; message: string } | undefined>(
    undefined,
  );
  const refreshSessions = React.useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const request = ++sessionsRequest.current;
    try {
      if (link) {
        // Rows follow the directory as it changes; this only reads it again.
        await link.refreshCatalog();
        // A later successful read withdraws the failure an earlier one showed.
        const failed = catalogFailure.current;
        catalogFailure.current = undefined;
        if (failed && request === sessionsRequest.current)
          setSessionErrors((current) => {
            if (current.get(failed.sessionId) !== failed.message) return current;
            const next = new Map(current);
            next.delete(failed.sessionId);
            return next;
          });
        return;
      }
      const data = (await client.listSessions()).data;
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
      ) {
        if (link && cause instanceof Error)
          catalogFailure.current = { sessionId: activeIdRef.current, message: cause.message };
        reportError(cause);
      }
    }
  }, [reportError, link]);

  const displayOutput = React.useCallback(
    (chat: ChatState, sessionId: string) => {
      const verified = verifiedInputs.current.get(sessionId);
      if (verified) {
        for (const [id, submission] of verified) {
          if (!currentInputScope(submission.scope) || showsInput(chat, id)) verified.delete(id);
          else chat = showSubmission(chat, submission);
        }
        if (!verified.size) verifiedInputs.current.delete(sessionId);
      }
      const pending =
        uncertainSubmissions.current.get(sessionId) ?? submissions.current.get(sessionId);
      if (pending && currentInputScope(pending.scope)) chat = showSubmission(chat, pending);
      if (liveRuns.current.has(sessionId) || runPending.current.has(sessionId))
        chat = { ...chat, run: "running" };
      else if ((chat.run === "running" || chat.run === "waiting") && !pending) {
        // History without a terminal frame (e.g. the Hub stopped mid-reply) keeps
        // its fragments; the Host's confirmed idle state decides input, not replay.
        if (runAuthority.idle(sessionId, clientRef.current?.connectionGeneration))
          chat = { ...chat, run: "idle" };
      }
      setChat((current) => ({ ...chat, title: chat.title ?? current.title }));
    },
    [runAuthority],
  );

  /** Input this page sent, or just saw accepted, may start a run: an idle state
   * known or requested before it no longer applies to the Session. */
  const forgetIdle = React.useCallback(
    (sessionId: string) => runAuthority.forgetIdle(sessionId),
    [runAuthority],
  );

  const acceptSubmission = React.useCallback(
    (submission: InputSubmission) => {
      const id = submission.draft.sessionId;
      const uncertain = uncertainSubmissions.current.delete(id);
      // A verified input can arrive before the snapshot currently being loaded.
      // Keep its local row until history actually includes the same input ID.
      const verified = verifiedInputs.current.get(id) ?? new Map<string, InputSubmission>();
      verified.set(submission.clientMessageId, submission);
      verifiedInputs.current.set(id, verified);
      confirmSession(id);
      if (uncertain) setError("", id);
      // While unverified the input kept its replayed run visible. Only a state
      // requested after this confirmation, or a newer notification, may end it:
      // an idle state shown before it is withdrawn and the history shown again.
      if (uncertain) {
        forgetIdle(id);
        if (
          link &&
          activeIdRef.current === id &&
          link.client.current?.state.turns.at(-1)?.status === "inProgress"
        )
          setChat((prev) => ({ ...prev, run: "running" }));
      }
      if (link) {
        // The Host took this Session: read it from here on, on this connection.
        const generation = clientRef.current?.connectionGeneration;
        if (generation !== undefined) writableOn.current.set(id, generation);
        if (activeIdRef.current === id) void loadTranscriptRef.current(id, true);
      } else if (activeIdRef.current === id)
        setChat((current) => showSubmission(current, submission));
      if (uncertain) reconcileRuns.current([id]);
      setDraftsRevision((value) => value + 1);
    },
    [confirmSession, setError, forgetIdle, link],
  );

  const settleReceipt = React.useCallback(
    (submission: InputSubmission, receipt: SessionInputReceipt) => {
      const id = submission.draft.sessionId;
      if (receipt.status !== "accepted" && receipt.status !== "rejected") {
        uncertainSubmissions.current.set(id, submission);
        setDraftsRevision((value) => value + 1);
        return;
      }
      if (receipt.status === "rejected") {
        uncertainSubmissions.current.delete(id);
        restoreSubmission(
          submission,
          receipt.message === "upload not found or expired"
            ? "附件已失效，请移除后重新上传。"
            : receipt.message,
        );
        return;
      }
      acceptSubmission(submission);
    },
    [acceptSubmission, restoreSubmission],
  );

  const recoverUncertainSubmissions = React.useCallback(
    async (resumed = false, onlySession?: string) => {
      const client = clientRef.current;
      if (!client) return;
      const generation = client.connectionGeneration;
      for (const [sessionId, submission] of uncertainSubmissions.current) {
        if (onlySession !== undefined && sessionId !== onlySession) continue;
        const current = () =>
          mounted.current &&
          client === clientRef.current &&
          client.connectionGeneration === generation &&
          currentInputScope(submission.scope) &&
          uncertainSubmissions.current.get(sessionId) === submission;
        if (!current()) continue;
        const previous = receiptChecks.current.get(submission);
        if (previous?.client === client && previous.generation === generation) continue;
        const check = { client, generation };
        receiptChecks.current.set(submission, check);
        try {
          if (link) {
            if (!submission.key || link.readyOn !== generation) continue;
            // Reuse the reconnect lookup. A later run ending or retry can
            // prompt a fresh read, but never proves delivery by itself.
            const receipt = resumed
              ? link.client.knownInputReceipt(submission.key)
              : await link.receipt(submission.key);
            if (!receipt) continue;
            if (current() && (receipt.status === "accepted" || receipt.status === "rejected"))
              settleReceipt(submission, receipt);
          } else {
            const { data } = await client.sessionDetail(sessionId);
            if (
              current() &&
              data.state.sessionId === sessionId &&
              persistedUserInput(data.transcript, submission.clientMessageId)
            )
              acceptSubmission(submission);
          }
        } catch {
          // Keep the original intent when its Host or receipt cannot be verified.
        } finally {
          if (receiptChecks.current.get(submission) === check)
            receiptChecks.current.delete(submission);
        }
      }
    },
    [link, acceptSubmission, settleReceipt],
  );

  const loadTranscript = React.useCallback(
    async (sessionId: string, background = false, followUp = false): Promise<boolean> => {
      const client = clientRef.current;
      if (!client) return false;
      const generation = client.connectionGeneration;
      if (
        background &&
        loadingTranscript.current?.sessionId === sessionId &&
        loadingTranscript.current.generation === generation
      ) {
        loadingTranscript.current.refreshOutput = true;
        return false;
      }
      const scope = captureApiScope();
      const load: {
        sessionId: string;
        generation: number;
        background: boolean;
        events: StreamEventPayload[];
        bytes: number;
        overflow?: boolean;
        latestOutputCursor?: string;
        running?: boolean;
        refreshOutput?: boolean;
        reloadAfterRun?: boolean;
      } = {
        sessionId,
        generation,
        background,
        events: [],
        bytes: 0,
      };
      loadingTranscript.current = load;
      if (!background) setLoadingSession(sessionId);
      const current = () =>
        mounted.current &&
        clientRef.current === client &&
        client.connectionGeneration === generation &&
        currentInputScope(scope) &&
        loadingTranscript.current === load &&
        activeIdRef.current === sessionId;
      // A successful read for this selection lets its context take new input.
      const read = (ok: boolean) => {
        if (ok && current()) context.show(sessionId);
        return ok;
      };
      try {
        if (link) {
          // The shared client reads, subscribes and reconciles this Session.
          // Nothing else is read: no refusal or failure falls back to old records.
          const ok = await link.open(sessionId);
          if (!current()) return false;
          if (ok) {
            writableOn.current.set(sessionId, generation);
            confirmSession(sessionId);
            const turn = link.client.current?.state.turns.at(-1);
            const busy = liveRuns.current.has(sessionId) || runPending.current.has(sessionId);
            const protectedRun =
              turn?.status === "inProgress" &&
              (uncertainSubmissions.current.has(sessionId) ||
                !runAuthority.idle(sessionId, generation));
            setChat((prev) => ({
              ...prev,
              run:
                busy || protectedRun
                  ? "running"
                  : turn?.status === "completed"
                    ? "completed"
                    : "idle",
            }));
          } else writableOn.current.delete(sessionId);
          return read(ok);
        }
        const detail = await client.sessionDetail(sessionId, true);
        const responseId = detail.data.state.sessionId;
        if (!current() || (typeof responseId === "string" && responseId !== sessionId))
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
            current,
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
        if (!current()) return false;
        // Live notifications keep arriving while the durable query is pending.
        // Fold the final buffer only after that asynchronous recovery completes.
        const snapshot = chatFromSnapshot(detail.data, load.events);
        const restored = durableChat ?? snapshot.chat;
        activeOutputCursor.current = durableOutputCursor;
        latestRunning = load.running ?? detail.data.running;
        outputRecoveryBlocked.current = durableFailed;
        if (!durableFailed) activeStreamCursor.current = snapshot.cursor ?? null;
        const note = durableFailed
          ? outputGap
          : !durableRecovered && snapshot.truncated
            ? liveTailNote
            : !durableRecovered && load.overflow
              ? "这次运行的实时记录较长，已恢复已保存的内容；结束后重新打开可查看完整记录。"
              : null;
        setReplayNote(note);
        // Only durable data is shown while the run's live tail is missing. Once
        // the run ends that tail is durable: read it back (at most one follow-up
        // per load chain unless a new status event asks again).
        const tailMissing = !durableFailed && !durableRecovered && snapshot.truncated;
        liveTailSession.current = tailMissing ? sessionId : null;
        if (!tailMissing) load.reloadAfterRun = false;
        else if (latestRunning === false && !followUp) load.reloadAfterRun = true;
        const pending = submissions.current.get(sessionId);
        if (pending && latestRunning === false) pending.sessionStreamed = false;
        if (pending && responseId === sessionId)
          pending.accepted ||= persistedUserInput(detail.data.transcript, pending.clientMessageId);
        if (latestRunning || runPending.current.has(sessionId)) restored.run = "running";
        else if (
          latestRunning === false &&
          (restored.run === "running" || restored.run === "waiting")
        )
          restored.run = "idle";
        if (!durableFailed) {
          displayOutput(restored, sessionId);
        }
        if (!durableFailed) confirmSession(sessionId);
        return read(!durableFailed);
      } catch (cause) {
        const pendingInput =
          uncertainSubmissions.current.has(sessionId) || submissions.current.has(sessionId);
        if (
          current() &&
          !(pendingInput && cause instanceof ProtocolRequestError && cause.code === -32001)
        )
          reportError(cause);
        return false;
      } finally {
        if (loadingTranscript.current === load) {
          const afterRun = current() && load.reloadAfterRun && !link;
          loadingTranscript.current = null;
          if (mounted.current) setLoadingSession(null);
          if (afterRun)
            queueMicrotask(() => {
              if (
                mounted.current &&
                activeIdRef.current === sessionId &&
                currentInputScope(scope) &&
                client === clientRef.current &&
                client.connectionGeneration === generation
              )
                void loadTranscript(sessionId, true, true);
            });
        }
      }
    },
    [link, displayOutput, reportError, confirmSession],
  );
  loadTranscriptRef.current = loadTranscript;

  React.useEffect(() => {
    mounted.current = true;
    const client = new ProtocolClient(defaultWsUrl());
    clientRef.current = client;
    const offAuth = client.onAuthLost(() => {
      link?.revoke();
      writableOn.current.clear();
      context.forget();
      setChat(initialChatState());
      onAuthLost();
    });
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
    const applyRunStatus = (sessionId: string, running: boolean) => {
      if (loadingTranscript.current?.sessionId === sessionId)
        loadingTranscript.current.running = running;
      if (running) liveRuns.current.add(sessionId);
      else liveRuns.current.delete(sessionId);
      if (!link && !running && uncertainSubmissions.current.has(sessionId))
        void recoverUncertainSubmissions(false, sessionId);
      if (sessionId === activeIdRef.current) {
        setChat((prev) =>
          running
            ? { ...prev, run: "running" }
            : prev.run === "running" || prev.run === "waiting"
              ? { ...prev, run: "idle" }
              : prev,
        );
        // A Hub Session's items arrive through its own subscription.
        if (!link && !running && liveTailSession.current === sessionId) {
          const load = loadingTranscript.current;
          if (load?.sessionId === sessionId) load.reloadAfterRun = true;
          else void loadTranscript(sessionId, true);
        }
      }
    };
    // Notifications missed while disconnected (or for a Session selected later)
    // are replaced by one authoritative snapshot from this connection. A status
    // notification with a newer revision wins over a snapshot that crossed it.
    reconcileRuns.current = (ids) => {
      if (!hub) return;
      const sessionIds = [...new Set(ids)].filter(Boolean).slice(0, 64);
      if (!sessionIds.length) return;
      const generation = client.connectionGeneration;
      const marks = runAuthority.mark(sessionIds);
      client
        .sessionRunStatus(sessionIds)
        .then((snapshot) => {
          if (
            !mounted.current ||
            clientRef.current !== client ||
            client.connectionGeneration !== generation
          )
            return;
          if (
            !snapshot ||
            !Number.isSafeInteger(snapshot.revision) ||
            !Array.isArray(snapshot.sessions)
          )
            return;
          let changed = false;
          for (const entry of snapshot.sessions) {
            const sessionId = entry?.sessionId;
            if (
              typeof sessionId !== "string" ||
              typeof entry.running !== "boolean" ||
              !sessionIds.includes(sessionId)
            )
              continue;
            // Older than known, or idle from before input this page sent after the request.
            if (
              !runAuthority.snapshot(
                sessionId,
                generation,
                entry.running,
                snapshot.revision,
                marks[sessionIds.indexOf(sessionId)],
              )
            )
              continue;
            const same = liveRuns.current.has(sessionId) === entry.running;
            // The selected view is re-asserted even when the set agrees: closing
            // the socket reset its displayed run state.
            if (same && sessionId !== activeIdRef.current) continue;
            changed ||= !same;
            applyRunStatus(sessionId, entry.running);
          }
          if (changed) setSessionsVersion((value) => value + 1);
        })
        .catch(() => {
          // An older Hub lacks the snapshot; its notifications remain authoritative.
        });
    };
    const recoverConnection = (resumed = false) => {
      setWorkerNote(null);
      setError("");
      reconcileRuns.current([activeIdRef.current, ...liveRuns.current]);
      const catalog = refreshSessions();
      void catalog.then(() => {
        const id = activeIdRef.current;
        if (
          mounted.current &&
          clientRef.current === client &&
          (sessionsRef.current.some((item) => item.sessionId === id) ||
            !context.isPureDraft(id, knownToHost(id)) ||
            liveRuns.current.has(id) ||
            writableOn.current.has(id) ||
            // A Hub draft is read only after its receipt says the Hub took it.
            (!link && (runPending.current.has(id) || uncertainSubmissions.current.has(id))))
        )
          void loadTranscript(
            id,
            loadingTranscript.current?.sessionId === id || writableOn.current.has(id),
          );
      });
      void refreshConfiguration();
      void recoverUncertainSubmissions(resumed);
      return catalog;
    };
    const offResync = client.onResync(() => {
      recoverConnection();
      refreshApprovals();
    });
    const offState = client.onStateChange((state) => {
      // The socket opens before Session negotiation and the project lookup.
      // A fresh draft cannot be submitted until this connection has both.
      setConnection(state === "open" && link ? "connecting" : state);
      if (state === "open") {
        // Revisions restart with each Hub process; this connection starts fresh.
        // The close showed idle: a shown run without an end waits for this one.
        runAuthority.clear();
        if (!link) recoverConnection();
        else {
          // Negotiate again on this connection; open views reconcile from their watermark.
          const generation = client.connectionGeneration;
          const current = () =>
            mounted.current &&
            clientRef.current === client &&
            client.connectionGeneration === generation;
          void link
            .connect(client, JSON.stringify([projectId, session?.username ?? null]))
            .then(async () => {
              if (!current()) return;
              await recoverConnection(true);
              if (current()) setConnection("open");
            });
        }
      } else if (state === "closed") {
        link?.disconnect();
        if (hub) void onCheckAuth();
        if (!link) setChat((prev) => ({ ...prev, run: "idle" }));
      }
    });
    const offNotify = client.onNotification((method, params) => {
      if (method === "serve/sessionsChanged") {
        void refreshSessions();
        setSessionsVersion((value) => value + 1);
        return;
      }
      if (method === "agent/runAccepted" && typeof params.sessionId === "string") {
        // Direct hosts broadcast a worker request ID shared by all observers.
        if (!hub) confirmSession(params.sessionId);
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
        if (!hub && submission) {
          const streaming = runEvents.includes(String(event.type));
          const started = event.type === "session_started" || event.type === "session_user_message";
          if (streaming && event.agentId === undefined) submission.sessionStreamed = true;
          const ownInput =
            (streaming || started) &&
            event.clientMessageId === submission.clientMessageId &&
            event.agentId === undefined &&
            !event.injected &&
            (event.authority === undefined || event.authority === "user");
          if (ownInput) submission.accepted = true;
          if (streaming || ownInput) confirmSession(sessionId);
        }
        if (link) {
          // A Hub conversation shows only its v3 items; live events update run notes.
          if (event.type === "stream_request_start") setWorkerNote(null);
          return;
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
          if (liveTailSession.current === sessionId) {
            // Only durable data is shown: an identity-less fragment may repeat a
            // step already in that record. Hold it, and re-read authority when a
            // step or turn is persisted instead of guessing by text.
            if (isIdentitylessLiveFragment(event)) return;
            if (event.type === "assistant_message" || event.type === "turn_complete")
              void loadTranscript(sessionId, true);
          }
          setChat((prev) => reduceStream(prev, event));
        }
        if (event.type === "stream_request_start") setWorkerNote(null);
        if (event.type === "turn_complete") void refreshSessions();
        return;
      }
      if (method === "serve/sessionStatus") {
        setSessionsVersion((value) => value + 1);
        const { sessionId, running, revision } = params;
        if (typeof sessionId !== "string" || typeof running !== "boolean") return;
        const numbered = typeof revision === "number" && Number.isSafeInteger(revision);
        const ended = !running && runAuthority.running(sessionId, client.connectionGeneration);
        // An older numbered broadcast must not undo a newer state.
        if (
          !runAuthority.notice(
            sessionId,
            client.connectionGeneration,
            running,
            numbered ? (revision as number) : undefined,
          )
        )
          return;
        applyRunStatus(sessionId, running);
        // Only a live transition on this connection prompts another lookup.
        // Neither an idle snapshot on reconnect nor a notice proves acceptance.
        if (link && ended && uncertainSubmissions.current.has(sessionId))
          void recoverUncertainSubmissions(false, sessionId);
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
      link?.disconnect();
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
    link,
    projectId,
    session?.username,
    reportError,
    runAuthority,
    displayOutput,
  ]);

  /** Inputs of this page not yet shown as Hub items, newest state each. */
  const localInputs = (sessionId: string): HubOptimisticInput[] => {
    const rows = new Map<string, HubOptimisticInput>();
    for (const submission of verifiedInputs.current.get(sessionId)?.values() ?? [])
      rows.set(submission.clientMessageId, optimisticInput(submission, "accepted"));
    const uncertain = uncertainSubmissions.current.get(sessionId);
    if (uncertain) rows.set(uncertain.clientMessageId, optimisticInput(uncertain, "unknown"));
    const sending = submissions.current.get(sessionId);
    if (sending && !rows.has(sending.clientMessageId))
      rows.set(sending.clientMessageId, optimisticInput(sending, "sending"));
    return [...rows.values()].filter((row) => {
      const submission = [
        sending,
        uncertain,
        ...(verifiedInputs.current.get(sessionId)?.values() ?? []),
      ].find((item) => item?.clientMessageId === row.clientMessageId);
      return !!submission && currentInputScope(submission.scope);
    });
  };

  React.useEffect(() => {
    if (!link) return;
    // The directory and the shown Session change as the Host pushes them.
    const changed = () => {
      setLinkVersion((value) => value + 1);
      const rows = link.rows().map(hubSummary);
      sessionsRef.current = rows;
      setSessions(rows);
    };
    return link.subscribe(changed);
  }, [link]);

  const hasUncertain = uncertainSubmissions.current.size > 0;
  React.useEffect(() => {
    if (!hub || connection !== "open" || !hasUncertain) return;
    const timer = setInterval(() => void recoverUncertainSubmissions(), 2500);
    return () => clearInterval(timer);
  }, [hub, connection, hasUncertain, recoverUncertainSubmissions]);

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
    const previousId = activeIdRef.current;
    activeIdRef.current = sessionId;
    activeStreamCursor.current = null;
    activeOutputCursor.current = null;
    outputRecoveryBlocked.current = false;
    liveTailSession.current = null;
    setActiveId(sessionId);
    syncDraft(sessionId);
    const pending = uncertainSubmissions.current.get(sessionId);
    // A Session that ended (or started) while not selected may have no later
    // status notification; read its run state from the Hub, not this tab.
    reconcileRuns.current([sessionId]);
    if (previousId !== sessionId) {
      context.forget();
      setChat(
        pending && currentInputScope(pending.scope)
          ? showSubmission(initialChatState(), pending)
          : initialChatState(),
      );
    }
    setReplayNote(null);
    // Only a draft started on this page and never taken by the Host skips the
    // Host. Any other Session (a later catalog page, a link, a failed or late
    // first read, this page's own conversation once accepted) is read again,
    // with its ownership, before it takes input.
    if (
      context.isPureDraft(sessionId, knownToHost(sessionId)) &&
      !link?.refused(sessionId) &&
      (pending || draftStore.current.unsent().some((item) => item.sessionId === sessionId))
    ) {
      link?.draft(sessionId);
      return false;
    }
    const read = loadTranscript(sessionId);
    if (pending && link) void read.then(() => recoverUncertainSubmissions());
    return read;
  };

  const activeDraft = botDrafts.current.get(activeId);
  const directoryBots = useBotChats({
    client: link?.client, online: link?.phase === "ready" && connection === "open",
    activeId, activeProject: link?.projectOf(activeId),
    projects: link?.projects.map(projectId => ({projectId, name:configuration?.workspace.path.split(/[\\/]/).filter(Boolean).pop() ?? projectId})) ?? [],
    rows: link?.rows() ?? [],
    draft: activeDraft?.epoch === link?.client.authorityEpoch ? activeDraft : undefined,
  });
  const bots = useBotDraftList(directoryBots, activeId, id => {
    const local = botDrafts.current.get(id);
    const {text, files} = draftStore.current.get(id);
    return !!local && !!link && local.epoch === link.client.authorityEpoch &&
      !submissions.current.has(id) && !uncertainSubmissions.current.has(id) &&
      context.isPureDraft(id, knownToHost(id)) && !!(text.trim() || files.length) && { text };
  }, ({ sessionId }) => {
    const { text, files } = draftStore.current.get(sessionId);
    return !submissions.current.has(sessionId) && !uncertainSubmissions.current.has(sessionId) &&
      !!(text.trim() || files.length) && { text };
  });
  const createNewSession = (bot?: Pick<BotDraft,"projectId"|"start"|"title">): void => {
    const id = newSessionId();
    if (bot && link) botDrafts.current.set(id, {...bot, sessionId:id, epoch:link.client.authorityEpoch});
    context.start(id);
    activeIdRef.current = id;
    activeStreamCursor.current = null;
    activeOutputCursor.current = null;
    outputRecoveryBlocked.current = false;
    liveTailSession.current = null;
    link?.draft(id);
    loadingTranscript.current = null;
    setLoadingSession(null);
    setActiveId(id);
    syncDraft(id);
    setChat(initialChatState());
    setError("");
    setReplayNote(null);
  };

  const blocked = (id: string) => runPending.current.has(id) || liveRuns.current.has(id) ||
    chat.run === "running" || chat.run === "waiting" || uncertainSubmissions.current.has(id) ||
    Object.values(approvalState).some(({ payload }) =>
      (!payload.sessionId || payload.sessionId === id) && !isDeferredQuestion(payload));
  const workQueue = useHubQueue({
    link, sessionId: activeId, online: connection === "open", drafts: draftStore.current,
    mounted: () => mounted.current, active: () => mounted.current && activeIdRef.current === activeId,
    sync: syncDraft, confirm: confirmSession, error: setError,
    busy: blocked(activeId) || compaction.pending.has(activeId),
  });
  const send = (options?: { modelTraceSource?: string; queue?: boolean }): boolean => {
    const currentDraft = draftStore.current.get(activeIdRef.current);
    const text = currentDraft.text.trim();
    const client = clientRef.current;
    if ((!text && !currentDraft.files.length) || !client || connection !== "open" || uploading)
      return false;
    const sessionId = activeIdRef.current;
    if (link && (link.phase === "upgrade" || link.selection(sessionId) === "denied")) {
      // Known before sending: keep the draft and attachments in the composer.
      setError(link.phase === "upgrade" ? hubUpgradeNote : hubDeniedNote, sessionId);
      return false;
    }
    // A newly selected/reconnected session may still be running on the Host.
    // Its pending snapshot would also replace any optimistic user message.
    const loadingTarget = loadingTranscript.current;
    if (
      compaction.pending.has(sessionId) ||
      (loadingTarget?.sessionId === sessionId && !loadingTarget.background)
    )
      return false;
    if (needsHistory(sessionId)) {
      // Existing context that is not on screen is never continued blind.
      setError(unreadHistoryNote, sessionId);
      if (loadingTarget?.sessionId !== sessionId) void loadTranscript(sessionId);
      return false;
    }
    if (link && (bots.blocked || sessionId !== activeId || (activeDraft &&
      (!bots.input || activeDraft.epoch !== link.client.authorityEpoch ||
       activeDraft.projectId !== link.projectOf(sessionId))))) {
      setError("请确认当前群聊和项目后重试。", sessionId);
      return false;
    }
    if (options?.queue) return !uncertainSubmissions.current.has(sessionId) &&
      workQueue.enqueue(browserId(), text, options.modelTraceSource, bots.input);
    if (workQueue.pending || blocked(sessionId)) return false;
    // Input sent from this selection is on screen: the next turn continues it.
    context.show(sessionId);
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
    compaction.clear(sessionId);
    runPending.current.add(sessionId);
    forgetIdle(sessionId);
    const submission: InputSubmission = {
      clientMessageId: workQueue.retryId(currentDraft) ?? browserId(),
      draft: draftStore.current.take(sessionId),
      scope: captureApiScope(),
      accepted: false,
    };
    submissions.current.set(sessionId, submission);
    const attachments = submission.draft.draft.files;
    syncDraft(sessionId);
    setError("");
    setChat((prev) => ({ ...showSubmission(prev, submission), run: "running" }));
    const intent = hubInput(text, attachments, options?.modelTraceSource, bots.input);
    const isCurrent = () =>
      mounted.current && clientRef.current === client && currentInputScope(submission.scope);
    const sendInput = async () => {
      if (!hub) {
        await client.run({ sessionId, clientMessageId: submission.clientMessageId, ...intent });
        if (isCurrent()) confirmSession(sessionId);
        return;
      }
      const generation = client.connectionGeneration;
      if (!link || link.readyOn !== generation)
        throw new Error(link?.phase === "upgrade" ? hubUpgradeNote : "连接尚未就绪，请稍后重试。");
      if (!isCurrent() || activeIdRef.current !== sessionId)
        throw new Error("发送前会话、工作区或连接已改变，请核对后重试。");
      // A run started while this input was prepared (this page's own is not one yet).
      if (liveRuns.current.has(sessionId)) throw new Error("此对话正在运行，请等待完成后再发送。");
      // The project comes from this connection's projects/list: a new draft
      // needs no registration before its first input.
      const projectId = link.projectOf(sessionId);
      if (!projectId) throw new Error("无法确定此会话所属的项目，请刷新后重试。");
      submission.key = {
        hostId: link.hostId!,
        projectId,
        sessionId,
        inputId: submission.clientMessageId,
        operationId: browserId(),
      };
      const { receipt } = await link.submit(submission.key, intent);
      if (!isCurrent()) return;
      settleReceipt(submission, receipt);
      // A short run can also finish before the unknown reply is delivered.
      if (receipt.status === "unknown" && runAuthority.idle(sessionId, generation))
        void recoverUncertainSubmissions(false, sessionId);
    };
    let preserveRun = false;
    void sendInput()
      .catch((cause) => {
        if (!isCurrent()) return;
        const rpc = cause instanceof ProtocolRequestError ? cause : undefined;
        // Anything but a proven refusal after the key was made may have arrived.
        const definite = hubAccessRefused(cause) || hubNotSent(cause);
        if (
          (submission.key && !definite) ||
          (!hub && (rpc?.kind === "transport" || rpc?.kind === "timeout"))
        ) {
          uncertainSubmissions.current.set(sessionId, submission);
          setDraftsRevision((value) => value + 1);
          setError("送达结果待核对，已保留这条消息和附件。", sessionId);
          void recoverUncertainSubmissions();
        } else if (!submission.accepted || (rpc?.kind === "response" && rpc.code === -32009)) {
          // A pre-dispatch rejection leaves any visible stream to its own terminal event.
          preserveRun = !!submission.sessionStreamed && !liveRuns.current.has(sessionId);
          restoreSubmission(
            submission,
            cause instanceof Error
              ? cause.message === "upload not found or expired"
                ? "附件已失效，请移除后重新上传。"
                : cause.message
              : undefined,
          );
        }
        if (preserveRun || activeIdRef.current !== sessionId) return;
        const run = liveRuns.current.has(sessionId) ? "running" : "error";
        setChat((prev) => ({ ...prev, run }));
      })
      .finally(() => {
        runPending.current.delete(sessionId);
        if (submissions.current.get(sessionId) === submission)
          submissions.current.delete(sessionId);
        if (!isCurrent() || activeIdRef.current !== sessionId) return;
        if (!preserveRun && !liveRuns.current.has(sessionId))
          setChat((prev) => (prev.run === "running" ? { ...prev, run: "idle" } : prev));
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
    void (link ? link.cancel(sessionId) : client.cancel(sessionId))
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
  const localDrafts = React.useMemo(() => {
    const local = new Map(
      draftStore.current.unsent().map(({ sessionId, draft }) => [sessionId, draft]),
    );
    for (const [id, submission] of uncertainSubmissions.current)
      if (!local.has(id)) local.set(id, submission.draft.draft);
    return [...local].flatMap(([sessionId, draft]) =>
      sessions.some((session) => session.sessionId === sessionId) ? [] : [{ sessionId, draft }],
    );
  }, [draftsRevision, sessions]);
  const workspaceCwd =
    configuration?.workspace.path ??
    sessions.find((item) => item.sessionId === activeId)?.cwd ??
    sessions[0]?.cwd ??
    null;
  const workspaceName = workspaceCwd?.split(/[\\/]/).filter(Boolean).pop() ?? "服务端工作区";
  const sessionFeed = link?.feed(activeId, localInputs(activeId));
  const empty =
    (sessionFeed
      ? sessionFeed.phase === "empty" &&
        !sessionFeed.items.length &&
        !sessionFeed.optimistic?.length
      : chat.items.length === 0) && approvals.length === 0;
  const loading = loadingSession === activeId;
  const activeSession = sessions.find((item) => item.sessionId === activeId);
  // An existing conversation whose history is not read is not a new one.
  const unread = needsHistory(activeId);
  const title =
    empty && !loading && !unread
      ? "新对话"
      : activeSession?.customTitle ||
        chat.title ||
        activeSession?.title ||
        activeSession?.preview?.trim() ||
        sessionTitle(
          chat,
          loading ? "正在加载会话…" : unread ? "记录未读取的会话" : (activeId ?? "新对话"),
        );
  const established = confirmedSessionIds.has(activeId) || !!activeSession;
  // Commands follow the selected Session's ownership as read on this connection.
  const ownership = (id: string) => {
    const generation = writableOn.current.get(id);
    if (generation !== undefined && generation === link?.readyOn && !needsHistory(id))
      return "writable";
    return link?.phase === "upgrade" || link?.selection(id) === "denied" ? "readOnly" : "unknown";
  };
  return {
    compaction: hub
      ? {
          available: established && ownership(activeId) === "writable",
          pending: compaction.pending.has(activeId),
          message: compaction.message,
          submit: () => {
            const id = activeIdRef.current;
            if (id !== activeId || compaction.pending.has(id)) return;
            const current = draftStore.current.get(id);
            const client = clientRef.current;
            const owner = ownership(id);
            if (owner !== "writable") {
              // Read-only here, or not yet known: the draft stays in the composer.
              compaction.report(id, owner === "readOnly" ? "compactReadOnly" : "compactNeedsReady");
            } else if (current.text.trim() !== "/compact" || current.files.length || uploading) {
              compaction.report(id, "compactStandalone");
            } else if (!established) {
              compaction.report(id, "compactNeedsConversation");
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
              compaction.report(id, "compactNeedsReady");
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
    composerControls: link && established ? (
      <HubQuickChat
        key={activeId}
        link={link}
        parent={activeId}
        available={ownership(activeId) === "writable" && link.selection(activeId) === "open"}
      />
    ) : undefined,
    loading,
    ...(sessionFeed && { sessionFeed }),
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
    hasUnsent:
      draftStore.current.unsent().length > 0 ||
      submissions.current.size > 0 ||
      hasUncertain ||
      workQueue.hasUnconfirmed,
    localDrafts: localDrafts.map((item) => ({ ...item, cwd: workspaceCwd })),
    uncertain: uncertainSubmissions.current.has(activeId),
    turnQueue: workQueue.panel,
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
    error: error || (workQueue.checking ? "正在核对上一条消息的排队结果，请勿重复发送。" : ""),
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
    bots: link ? bots : undefined,
    startBot: link ? (projectId, start, title, resumeKey) => {
      if (!resumeKey) return createNewSession({ projectId, start, title });
      const saved = botDrafts.current.get(resumeKey);
      if (saved && saved.projectId === projectId && saved.epoch === link.client.authorityEpoch &&
          saved.start === start && context.isPureDraft(resumeKey, knownToHost(resumeKey)))
        void loadSelectedSession(resumeKey);
    } : undefined,
    newSession: () => createNewSession(),
    send,
    stop,
    addFiles,
    refreshSessions,
    refreshConfiguration,
    onAuthLost,
  };
}
