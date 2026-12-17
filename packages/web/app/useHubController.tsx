import React from "react";
import type { SessionInputKey, SessionInputReceipt } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Reader, type FramedOutputPage, type RecoveredHubInput } from "../src/session-v2.js";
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
import { SessionDrafts, type SubmittedDraft } from "./drafts.js";
import { readManagedSessions } from "./HubSessions.js";
import { HubApprovalCard } from "./HubApprovalCard.js";
import { captureApiScope, type ApiScope } from "./api-context.js";
import {
  applyHubOutput, hubHistoryNote, withHubHistoryPrefix, withRecoveredHubInputs,
  type HubOutputScope, type HubOutputView,
} from "./hub-output.js";
import type { WorkbenchController } from "./workbench-types.js";
import { HubRunAuthority } from "./hub-run-authority.js";
function newSessionId(): string {
  return browserId();
}

const noop = () => {};
const checkNoop = async () => {};
const runEvents = ["stream_request_start", "text_delta", "thinking_delta", "tool_use_start"];
const readOutput = "session-v2/sessions/readOutput";
const framedOutput = "serve/sessionOutputPage";
const outputGap = "部分运行记录无法验证，已保留当前可见内容。请修复会话记录后重试。";
// The Hub answers a running Session only from durable records; it keeps no
// copy of the live stream, so text streamed before this page opened is absent.
// Sessions created through agent/run (Desktop cloud projects, older Hubs) have
// no Session input registration; this workbench can only read them.
const legacyInputNote =
  "此会话由桌面云项目或旧版本创建，网页仅供查看。请在 CodeShell 桌面端对应的云项目中继续，或新建会话；草稿已保留。";
const liveTailNote =
  "已显示已保存的记录；本页打开前正在生成、尚未保存的内容暂不可见，运行结束后重新打开可查看完整记录。";
type HubOutputSelection = {
  sessionId: string;
  mode: "checking" | "shared" | "legacy";
  /** The Hub resolved this Session as unregistered: read-only here. */
  legacyInput?: boolean;
  /** Connection generation on which this Session was confirmed to take Web
   * input. Until then (checking, failed, another connection) commands wait. */
  writableOn?: number;
  view?: HubOutputView;
  recovered?: { scope: HubOutputScope; items: RecoveredHubInput[] };
};
type InputSubmission = {
  clientMessageId: string;
  draft: SubmittedDraft;
  scope: ApiScope;
  accepted: boolean;
  sessionStreamed?: boolean;
  key?: SessionInputKey;
};

function currentInputScope(scope: ApiScope): boolean {
  const current = captureApiScope();
  return current.projectId === scope.projectId && current.workspace === scope.workspace;
}

function persistedUserInput(
  transcript: readonly Record<string, unknown>[],
  clientMessageId: string,
): boolean {
  return transcript.filter((row) => {
    if (row.type !== "message" || typeof row.id !== "string" || !row.id ||
        !row.data || typeof row.data !== "object") return false;
    const data = row.data as Record<string, unknown>;
    return data.role === "user" && data.clientMessageId === clientMessageId && !data.injected &&
      data.authority !== "agent" && data.authority !== "system" && data.authority !== "policy" &&
      (typeof data.content === "string" || Array.isArray(data.content));
  }).length === 1;
}

function showsInput(chat: ChatState, inputId: string): boolean {
  return chat.items.some((item) => item.kind === "user" && item.clientMessageId === inputId);
}

function showSubmission(chat: ChatState, submission: InputSubmission): ChatState {
  if (showsInput(chat, submission.clientMessageId)) return chat;
  const { text, files } = submission.draft.draft;
  return appendUserMessage(
    chat, text.trim(), files.map(({ name, mimeType, size }) => ({ name, mime: mimeType, size })),
    submission.clientMessageId,
  );
}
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
  const [inputReader] = React.useState(() => new SessionV2Reader(true, true));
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
  /** Whether a Session's Host context is on screen before it takes new input. */
  const [context] = React.useState(() => new HubSessionContext(initial.local ? initial.id : undefined));
  const knownToHost = (id: string) =>
    liveRuns.current.has(id) || sessionsRef.current.some((item) => item.sessionId === id);
  const needsHistory = (id: string) => hub && context.needsHistory(id, knownToHost(id));
  const confirmSession = React.useCallback((id: string) => {
    context.confirm(id);
    setConfirmedSessionIds((current) => (current.has(id) ? current : new Set([...current, id])));
  }, [context]);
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
  const sharedOutput = React.useRef<HubOutputSelection | null>(null);
  const [historyEarlier, setHistoryEarlier] = React.useState(false);
  const [historyLoading, setHistoryLoading] = React.useState(false);
  const [historyError, setHistoryError] = React.useState<string>();
  const submissions = React.useRef(new Map<string, InputSubmission>());
  const uncertainSubmissions = React.useRef(new Map<string, InputSubmission>());
  const verifiedInputs = React.useRef(new Map<string, Map<string, InputSubmission>>());
  const receiptChecks = React.useRef(new Map<InputSubmission, { client: ProtocolClient; generation: number }>());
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

  const displayOutput = React.useCallback((chat: ChatState, sessionId: string) => {
    const recovered = sharedOutput.current;
    if (recovered?.sessionId === sessionId) {
      if (recovered.recovered) chat = withRecoveredHubInputs(chat, recovered.recovered.items);
      if (recovered.view?.historyPrefix) chat = withHubHistoryPrefix(chat, recovered.view.historyPrefix);
    }
    const verified = verifiedInputs.current.get(sessionId);
    if (verified) {
      for (const [id, submission] of verified) {
        if (!currentInputScope(submission.scope) || showsInput(chat, id)) verified.delete(id);
        else chat = showSubmission(chat, submission);
      }
      if (!verified.size) verifiedInputs.current.delete(sessionId);
    }
    const pending = uncertainSubmissions.current.get(sessionId) ?? submissions.current.get(sessionId);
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
  }, [runAuthority]);

  /** Input this page sent, or just saw accepted, may start a run: an idle state
   * known or requested before it no longer applies to the Session. */
  const forgetIdle = React.useCallback((sessionId: string) => runAuthority.forgetIdle(sessionId),
    [runAuthority]);

  const acceptSubmission = React.useCallback((submission: InputSubmission) => {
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
    if (uncertain) forgetIdle(id);
    const shown = sharedOutput.current?.sessionId === id ? sharedOutput.current.view?.chat : undefined;
    if (activeIdRef.current === id && uncertain && shown) displayOutput(shown, id);
    else if (activeIdRef.current === id) setChat((current) => showSubmission(current, submission));
    if (uncertain) reconcileRuns.current([id]);
    setDraftsRevision((value) => value + 1);
  }, [confirmSession, setError, forgetIdle, displayOutput]);

  const settleReceipt = React.useCallback((submission: InputSubmission, receipt: SessionInputReceipt) => {
    const id = submission.draft.sessionId;
    if (receipt.status !== "accepted" && receipt.status !== "rejected") {
      uncertainSubmissions.current.set(id, submission);
      setDraftsRevision((value) => value + 1);
      return;
    }
    if (receipt.status === "rejected") {
      uncertainSubmissions.current.delete(id);
      restoreSubmission(submission, receipt.message === "upload not found or expired"
        ? "附件已失效，请移除后重新上传。"
        : receipt.message);
      return;
    }
    acceptSubmission(submission);
  }, [acceptSubmission, restoreSubmission]);

  const recoverUncertainSubmissions = React.useCallback(async () => {
    const client = clientRef.current;
    if (!client) return;
    const generation = client.connectionGeneration;
    for (const [sessionId, submission] of uncertainSubmissions.current) {
      const current = () => mounted.current && client === clientRef.current &&
        client.connectionGeneration === generation && currentInputScope(submission.scope) &&
        uncertainSubmissions.current.get(sessionId) === submission;
      if (!current()) continue;
      const previous = receiptChecks.current.get(submission);
      if (previous?.client === client && previous.generation === generation) continue;
      const check = { client, generation };
      receiptChecks.current.set(submission, check);
      try {
        if (hub) {
          if (!submission.key) continue;
          const receipt = await inputReader.getInputReceipt(submission.key);
          if (current() && (receipt.status === "accepted" || receipt.status === "rejected"))
            settleReceipt(submission, receipt);
        } else {
          const { data } = await client.sessionDetail(sessionId);
          if (current() && data.state.sessionId === sessionId &&
              persistedUserInput(data.transcript, submission.clientMessageId))
            acceptSubmission(submission);
        }
      } catch {
        // Keep the original intent when its Host or receipt cannot be verified.
      } finally {
        if (receiptChecks.current.get(submission) === check) receiptChecks.current.delete(submission);
      }
    }
  }, [hub, inputReader, acceptSubmission, settleReceipt]);

  const loadTranscript = React.useCallback(
    async (sessionId: string, background = false, followUp = false): Promise<boolean> => {
      const client = clientRef.current;
      if (!client) return false;
      const generation = client.connectionGeneration;
      if (background && loadingTranscript.current?.sessionId === sessionId &&
          loadingTranscript.current.generation === generation) {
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
      const current = () => mounted.current && clientRef.current === client &&
        client.connectionGeneration === generation && currentInputScope(scope) &&
        loadingTranscript.current === load && activeIdRef.current === sessionId;
      // A successful read for this selection lets its context take new input.
      const read = (ok: boolean) => {
        if (ok && current()) context.show(sessionId);
        return ok;
      };
      try {
        if (hub) {
          let output = sharedOutput.current;
          if (output?.sessionId !== sessionId)
            sharedOutput.current = output = { sessionId, mode: "checking" };
          // Older Hub releases explicitly lack the shared output method.
          const hello = await inputReader.initialize().catch((cause: unknown) => {
            if (output.mode !== "shared" && cause instanceof ProtocolRequestError &&
                (cause.code === -32601 || cause.code === -32602)) return undefined;
            throw cause;
          });
          if (!current()) return false;
          const retained = output.view?.scope ?? output.recovered?.scope;
          if (hello && retained && retained.hostId !== hello.hostId) {
            output.view = undefined;
            output.recovered = undefined;
            context.forget();
            setChat(initialChatState());
            setHistoryEarlier(false);
          }
          if (hello?.capabilities.methods.includes(readOutput)) {
            const target = await (async () => {
              const result = await inputReader.resolveSession(hello.hostId, sessionId);
              return result.kind === "legacy" && current()
                ? inputReader.resolveSession(hello.hostId, sessionId, true)
                : result;
            })().catch((cause: unknown) => {
              if (cause instanceof ProtocolRequestError && cause.code === -32009) return undefined;
              throw cause;
            });
            if (!current()) return false;
            output.legacyInput = target?.kind === "legacy";
            output.writableOn = target?.kind === "v2" ? generation : undefined;
            if (target?.kind !== "legacy") {
              output.mode = "shared";
              if (target?.kind !== "v2") {
                if (!target) setReplayNote("首次消息的送达仍待核对。");
                return false;
              }
              const targetScope = { hostId: hello.hostId, projectId: target.projectId, sessionId };
              if (retained && (retained.hostId !== hello.hostId || retained.projectId !== target.projectId)) {
                output.view = undefined;
                output.recovered = undefined;
                context.forget();
                setChat(initialChatState());
                setHistoryEarlier(false);
              }
              for (let pages = 0; pages < 32; pages++) {
                const requested = output.view?.progress;
                const position = requested
                  ? { after: requested.cursor, through: requested.through }
                  : { history: {} };
                const result = await inputReader.readFramedOutput({ ...targetScope, ...position },
                  (params) => client.request<FramedOutputPage>(framedOutput, params));
                if (!current() || sharedOutput.current !== output) return false;
                // An earlier page can extend the same view while this request is in
                // flight. Keep its committed prefix if the forward boundary still fits.
                const view = output.view;
                if (view?.progress.cursor !== requested?.cursor ||
                    view?.progress.through !== requested?.through) {
                  load.refreshOutput = true;
                  return false;
                }
                const journal = result.projection.journal;
                if (journal.status !== "ok") {
                  const recovery = result.inputRecovery;
                  if (!view && journal.status === "unavailable" && recovery?.kind === "inputs") {
                    output.recovered = { scope: targetScope, items: recovery.items };
                    const chat = { ...initialChatState(), sessionId };
                    displayOutput(chat, sessionId);
                  }
                  const known = !view && journal.status === "unavailable" && recovery?.kind;
                  setReplayNote(known === "empty" ? null : known === "inputs"
                    ? recovery?.kind === "inputs" && recovery.partial
                      ? "部分较早的记录无法核验。已显示可验证的用户消息，暂无可读的运行输出。"
                      : "已显示已保存的用户消息，暂无可读的运行输出。"
                    : known === "pending" ? "消息送达仍待核对。"
                    : known === "rejected" ? "消息未被接纳，暂无运行记录。"
                    : view ? outputGap : "暂时无法读取已核验的会话记录。");
                  confirmSession(sessionId);
                  return read(known === "inputs" || known === "empty");
                }
                output.view = applyHubOutput(view, result);
                setHistoryEarlier(!!output.view.earlier);
                setReplayNote(hubHistoryNote(output.view));
                displayOutput(output.view.chat, sessionId);
                confirmSession(sessionId);
                if (journal.complete) return read(true);
              }
              load.refreshOutput = true;
              return read(true);
            }
          }
          if (output.mode === "shared") {
            setReplayNote(outputGap);
            return false;
          }
          output.mode = "legacy";
          // Hubs without shared output predate input registration: keep their commands.
          if (!hello?.capabilities.methods.includes(readOutput)) output.writableOn = generation;
        }
        const detail = await client.sessionDetail(sessionId, true);
        const responseId = detail.data.state.sessionId;
        if (!current() || (typeof responseId === "string" && responseId !== sessionId)) return false;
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
        const readOnly = hub && sharedOutput.current?.sessionId === sessionId &&
          sharedOutput.current.legacyInput === true;
        setReplayNote(readOnly ? [note, legacyInputNote].filter(Boolean).join(" ") : note);
        // Only durable data is shown while the run's live tail is missing. Once
        // the run ends that tail is durable: read it back (at most one follow-up
        // per load chain unless a new status event asks again).
        const tailMissing = !durableFailed && !durableRecovered && snapshot.truncated;
        liveTailSession.current = tailMissing ? sessionId : null;
        if (!tailMissing) load.reloadAfterRun = false;
        else if (latestRunning === false && !followUp) load.reloadAfterRun = true;
        const pending = !hub && submissions.current.get(sessionId);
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
        if (current() && sharedOutput.current?.mode === "shared") {
          if (cause instanceof ProtocolRequestError && cause.code === -32010) {
            sharedOutput.current.view = undefined;
            sharedOutput.current.recovered = undefined;
            setHistoryEarlier(false);
            context.forget();
            setChat(initialChatState());
          }
          setReplayNote(outputGap);
          return false;
        }
        const pendingInput = uncertainSubmissions.current.has(sessionId) || submissions.current.has(sessionId);
        if (current() &&
            !(pendingInput && cause instanceof ProtocolRequestError && cause.code === -32001))
          reportError(cause);
        return false;
      } finally {
        if (loadingTranscript.current === load) {
          const refresh = current() && load.refreshOutput && sharedOutput.current?.mode === "shared";
          const afterRun = current() && load.reloadAfterRun && sharedOutput.current?.mode !== "shared";
          loadingTranscript.current = null;
          if (mounted.current) setLoadingSession(null);
          if (refresh || afterRun) queueMicrotask(() => {
            if (mounted.current && activeIdRef.current === sessionId && currentInputScope(scope) &&
                client === clientRef.current && client.connectionGeneration === generation)
              void loadTranscript(sessionId, true, !refresh);
          });
        }
      }
    },
    [hub, inputReader, displayOutput, reportError, confirmSession],
  );

  const loadEarlierHistory = React.useCallback(async () => {
    const selected = sharedOutput.current;
    const view = selected?.view;
    const client = clientRef.current;
    if (!selected || !view?.earlier || !client || historyLoading) return;
    const before = view.earlier;
    const generation = client.connectionGeneration;
    const scope = captureApiScope();
    const current = () => mounted.current && sharedOutput.current === selected &&
      activeIdRef.current === selected.sessionId && currentInputScope(scope) &&
      clientRef.current === client && client.connectionGeneration === generation;
    setHistoryLoading(true);
    setHistoryError(undefined);
    try {
      const result = await inputReader.readFramedOutput({ ...view.scope, history: { before } },
        (params) => client.request<FramedOutputPage>(framedOutput, params));
      if (!current() || selected.view?.earlier !== before) throw new Error("会话已切换。");
      selected.view = applyHubOutput(selected.view, result, true);
      setHistoryEarlier(!!selected.view.earlier);
      setReplayNote(hubHistoryNote(selected.view));
      displayOutput(selected.view.chat, selected.sessionId);
    } catch (cause) {
      if (current()) {
        if (cause instanceof ProtocolRequestError && cause.code === -32010) {
          selected.view = undefined;
          selected.recovered = undefined;
          setHistoryEarlier(false);
          context.forget();
          setChat(initialChatState());
        }
        setHistoryError("无法加载较早的运行记录。");
      }
      throw cause;
    } finally {
      if (sharedOutput.current === selected) setHistoryLoading(false);
    }
  }, [displayOutput, historyLoading, inputReader]);

  React.useEffect(() => {
    mounted.current = true;
    const client = new ProtocolClient(defaultWsUrl());
    clientRef.current = client;
    const offAuth = client.onAuthLost(() => {
      inputReader.revoke();
      sharedOutput.current = null;
      setHistoryEarlier(false);
      setHistoryLoading(false);
      setHistoryError(undefined);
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
        if (sharedOutput.current?.sessionId === sessionId && sharedOutput.current.mode === "shared")
          void loadTranscript(sessionId, true);
        else if (!running && liveTailSession.current === sessionId) {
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
      client.sessionRunStatus(sessionIds).then((snapshot) => {
        if (!mounted.current || clientRef.current !== client ||
            client.connectionGeneration !== generation) return;
        if (!snapshot || !Number.isSafeInteger(snapshot.revision) || !Array.isArray(snapshot.sessions))
          return;
        let changed = false;
        for (const entry of snapshot.sessions) {
          const sessionId = entry?.sessionId;
          if (typeof sessionId !== "string" || typeof entry.running !== "boolean" ||
              !sessionIds.includes(sessionId)) continue;
          // Older than known, or idle from before input this page sent after the request.
          if (!runAuthority.snapshot(sessionId, generation, entry.running, snapshot.revision,
            marks[sessionIds.indexOf(sessionId)])) continue;
          const same = liveRuns.current.has(sessionId) === entry.running;
          // The selected view is re-asserted even when the set agrees: closing
          // the socket reset its displayed run state.
          if (same && sessionId !== activeIdRef.current) continue;
          changed ||= !same;
          applyRunStatus(sessionId, entry.running);
        }
        if (changed) setSessionsVersion((value) => value + 1);
      }).catch(() => {
        // An older Hub lacks the snapshot; its notifications remain authoritative.
      });
    };
    const recoverConnection = () => {
      setWorkerNote(null);
      setError("");
      reconcileRuns.current([activeIdRef.current, ...liveRuns.current]);
      void refreshSessions().then(() => {
        const id = activeIdRef.current;
        if (
          mounted.current &&
          clientRef.current === client &&
          (sessionsRef.current.some((item) => item.sessionId === id) ||
            !context.isPureDraft(id, knownToHost(id)) ||
            liveRuns.current.has(id) ||
            runPending.current.has(id) ||
            uncertainSubmissions.current.has(id) ||
            (sharedOutput.current?.sessionId === id && sharedOutput.current.mode === "shared"))
        )
          void loadTranscript(id, loadingTranscript.current?.sessionId === id ||
            sharedOutput.current?.view?.scope.sessionId === id);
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
      if (hub) inputReader.attach(state === "open" ? (method, params) => client.request(method, params) : undefined);
      if (state === "open") {
        // Revisions restart with each Hub process; this connection starts fresh.
        // The close showed idle: a shown run without an end waits for this one.
        runAuthority.clear();
        const shown = sharedOutput.current?.sessionId === activeIdRef.current ? sharedOutput.current.view : undefined;
        if (shown) displayOutput(shown.chat, activeIdRef.current);
        recoverConnection();
      }
      else if (state === "closed") {
        if (hub) void onCheckAuth();
        setChat((prev) => ({ ...prev, run: "idle" }));
      }
    });
    const offNotify = client.onNotification((method, params) => {
      if (method === "serve/sessionsChanged") {
        void refreshSessions();
        setSessionsVersion((value) => value + 1);
        if (sharedOutput.current?.mode === "shared")
          void loadTranscript(activeIdRef.current, true);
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
      if (method === "serve/sessionOutputChanged" && params.sessionId === activeIdRef.current &&
          sharedOutput.current?.sessionId === params.sessionId && sharedOutput.current.mode === "shared") {
        const cursor = sharedOutput.current.view?.progress.cursor;
        if (typeof params.outputCursor !== "string" || !cursor ||
            (compareOutputCursors(params.outputCursor, cursor) ?? 1) > 0)
          void loadTranscript(params.sessionId, true);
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
        if (sessionId === activeIdRef.current) {
          if (sharedOutput.current?.sessionId === sessionId && sharedOutput.current.mode === "shared") {
            if (event.type === "session_title") setChat((prev) => reduceStream(prev, event));
            if (event.type === "stream_request_start") setWorkerNote(null);
            if (event.type === "turn_complete") void refreshSessions();
            return;
          }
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
        // An older numbered broadcast must not undo a newer state.
        if (!runAuthority.notice(sessionId, client.connectionGeneration, running,
          numbered ? revision as number : undefined)) return;
        applyRunStatus(sessionId, running);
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
      inputReader.attach(undefined);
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
    inputReader,
    reportError,
    runAuthority,
    displayOutput,
  ]);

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
      sharedOutput.current = null;
      context.forget();
      setHistoryEarlier(false);
      setHistoryLoading(false);
      setHistoryError(undefined);
      setChat(pending && currentInputScope(pending.scope)
        ? showSubmission(initialChatState(), pending)
        : initialChatState());
    }
    setReplayNote(null);
    // Only a draft started on this page and never taken by the Host skips the
    // Host. Any other Session (a later catalog page, a link, a failed or late
    // first read, this page's own conversation once accepted) is read again,
    // with its ownership, before it takes input.
    if (
      context.isPureDraft(sessionId, knownToHost(sessionId)) &&
      (pending || draftStore.current.unsent().some((item) => item.sessionId === sessionId))
    )
      return false;
    return loadTranscript(sessionId, !!sharedOutput.current?.view);
  };

  const createNewSession = (): void => {
    const id = newSessionId();
    context.start(id);
    activeIdRef.current = id;
    activeStreamCursor.current = null;
    activeOutputCursor.current = null;
    outputRecoveryBlocked.current = false;
    liveTailSession.current = null;
    sharedOutput.current = null;
    setHistoryEarlier(false);
    setHistoryLoading(false);
    setHistoryError(undefined);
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
    if (hub && sharedOutput.current?.sessionId === sessionId && sharedOutput.current.legacyInput) {
      // Known before sending: keep the draft and attachments in the composer.
      setError(legacyInputNote, sessionId);
      return false;
    }
    // A newly selected/reconnected session may still be running on the Host.
    // Its pending snapshot would also replace any optimistic user message.
    const loadingTarget = loadingTranscript.current;
    if (compaction.pending.has(sessionId) ||
        (loadingTarget?.sessionId === sessionId && !loadingTarget.background))
      return false;
    if (needsHistory(sessionId)) {
      // Existing context that is not on screen is never continued blind.
      setError(unreadHistoryNote, sessionId);
      if (loadingTarget?.sessionId !== sessionId) void loadTranscript(sessionId);
      return false;
    }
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
    // Input sent from this selection is on screen: the next turn continues it.
    context.show(sessionId);
    activeIdRef.current = sessionId;
    setActiveId(sessionId);
    compaction.clear(sessionId);
    runPending.current.add(sessionId);
    forgetIdle(sessionId);
    const submission: InputSubmission = {
      clientMessageId: browserId(),
      draft: draftStore.current.take(sessionId),
      scope: captureApiScope(),
      accepted: false,
    };
    submissions.current.set(sessionId, submission);
    const attachments = submission.draft.draft.files;
    syncDraft(sessionId);
    setError("");
    setChat((prev) => ({ ...showSubmission(prev, submission), run: "running" }));
    const intent = {
      task: text,
      displayText: text,
      ...(options?.modelTraceSource ? { modelTraceSource: options.modelTraceSource } : {}),
      ...(attachments.length ? { uploadIds: attachments.map((file) => file.id) } : {}),
    };
    const isCurrent = () => mounted.current && clientRef.current === client &&
      currentInputScope(submission.scope);
    const sendInput = async () => {
      if (!hub) {
        await client.run({ sessionId, clientMessageId: submission.clientMessageId, ...intent });
        if (isCurrent()) confirmSession(sessionId);
        return;
      }
      const generation = client.connectionGeneration;
      const hello = await inputReader.initialize().catch(() => undefined);
      if (!hello?.capabilities.ordinaryInput || !hello.capabilities.inputReceipts)
        throw new Error("当前 Hub 仅供查看，请升级后再发送。");
      const target = await inputReader.resolveSession(hello.hostId, sessionId, true);
      if (target.kind === "legacy")
        throw new Error(legacyInputNote);
      if (!isCurrent() || client.connectionGeneration !== generation || activeIdRef.current !== sessionId)
        throw new Error("发送前会话、工作区或连接已改变，请核对后重试。");
      // A run started while this input was prepared (this page's own is not one yet).
      if (liveRuns.current.has(sessionId)) throw new Error("此对话正在运行，请等待完成后再发送。");
      if (hello.capabilities.methods.includes(readOutput)) {
        if (sharedOutput.current?.sessionId !== sessionId || sharedOutput.current.mode !== "shared")
          sharedOutput.current = { sessionId, mode: "shared" };
        sharedOutput.current.writableOn = generation;
      }
      submission.key = {
        hostId: hello.hostId,
        projectId: target.projectId,
        sessionId,
        inputId: submission.clientMessageId,
        operationId: browserId(),
      };
      const { receipt } = await inputReader.submitInput({
        ...submission.key, channel: "native", input: intent,
      });
      if (isCurrent()) settleReceipt(submission, receipt);
    };
    let preserveRun = false;
    void sendInput()
      .catch((cause) => {
        if (!isCurrent()) return;
        const rpc = cause instanceof ProtocolRequestError ? cause : undefined;
        if (
          (submission.key && rpc?.kind !== "not-sent") ||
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
    () => {
      const local = new Map(draftStore.current.unsent().map(({ sessionId, draft }) => [sessionId, draft]));
      for (const [id, submission] of uncertainSubmissions.current)
        if (!local.has(id)) local.set(id, submission.draft.draft);
      return [...local].flatMap(([sessionId, draft]) =>
        sessions.some((session) => session.sessionId === sessionId) ? [] : [{ sessionId, draft }],
      );
    },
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
  // An existing conversation whose history is not read is not a new one.
  const unread = needsHistory(activeId);
  const title =
    empty && !loading && !unread
      ? "新对话"
      : activeSession?.customTitle ||
        chat.title ||
        activeSession?.title ||
        activeSession?.preview?.trim() ||
        sessionTitle(chat, loading ? "正在加载会话…" : unread ? "记录未读取的会话" : (activeId ?? "新对话"));
  const established = confirmedSessionIds.has(activeId) || !!activeSession;
  // Commands follow the selected Session's ownership as read on this connection.
  const ownership = (id: string) => {
    const selected = sharedOutput.current?.sessionId === id ? sharedOutput.current : undefined;
    return selected?.writableOn !== undefined && selected.writableOn === clientRef.current?.connectionGeneration &&
      !needsHistory(id) ? "writable" : selected?.legacyInput ? "readOnly" : "unknown";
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
    loading,
    historyHasEarlier: historyEarlier,
    historyLoadingEarlier: historyLoading,
    historyEarlierError: historyError,
    loadEarlierHistory: hub ? loadEarlierHistory : undefined,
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
    hasUnsent: draftStore.current.unsent().length > 0 || submissions.current.size > 0 || hasUncertain,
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
