import type {
  PetApi,
  PetAttentionEvent,
  PetDelegationReceiptGroup,
  PetLongTaskControlAction,
  PetLongTaskControlResult,
  PetLongTaskSnapshot,
  PetPeek,
  PetProjectionEvent,
  SessionSnapshot,
  StreamEventEnvelope,
} from "../../preload/types";
import React from "react";
import { foldTranscript } from "../automation/foldTranscript";
import { writeSettings } from "../settingsBus";
import {
  transcriptsReducer,
  type TranscriptsAction,
  type TranscriptsMap,
} from "../transcriptsReducer";
import { INITIAL_STATE, type MessagesReducerState } from "../types";
import {
  initialPetState,
  petStateReducer,
  type PetState,
  type PetStateAction,
} from "./petStateReducer";
import {
  bufferPetAttentionEvent,
  bufferPetProjectionEvent,
  PET_STREAM_BUFFER_LIMIT,
  petSnapshotRetryDelay,
  pushBoundedPetEvent,
} from "./petReliability";
import { loadPetChatModelKey, savePetChatModelKey, type PetSettingsBridge } from "./petPreferences";
import { useT } from "../i18n";
import { snapshotHasUnfinishedTopLevelTurn } from "../snapshotReplay";
import { petChatReplay, type PetChatBufferedEvent } from "./petChatReplay";
import { isPetInternalChatTurn } from "./petChatRouting";
import {
  petChatResultFailure,
  type PetChatFailure,
  type PetChatSubmission,
} from "./petChatSubmission";
import type { PetDispatchResult } from "../../preload/pet-api";

type AcceptedChatInput = NonNullable<
  Extract<PetDispatchResult, { type: "global_status" }>["chatInputs"]
>[number];

export interface PetStateContextValue {
  state: PetState;
  dispatch: React.Dispatch<PetStateAction>;
  petSessionId: string | null;
  chatState: MessagesReducerState;
  chatDispatch: React.Dispatch<TranscriptsAction>;
  chatBusy: boolean;
  setChatBusy: React.Dispatch<React.SetStateAction<boolean>>;
  chatFailures: PetChatFailure[];
  submitChat: (submission: PetChatSubmission) => Promise<void>;
  stopChat: () => Promise<string | null>;
  chatStopping: boolean;
  chatCanStop: boolean;
  chatModelKey: string | null;
  setChatModelKey: React.Dispatch<React.SetStateAction<string | null>>;
  delegationReceipts: PetDelegationReceiptGroup[];
  hostActionReceipts: Array<{
    clientMessageId: string;
    message: string;
    createdAt: number;
    replaceAssistant?: boolean;
    deliveryChannel?: string;
  }>;
  chatHistoryLoadedBytes: number;
  chatHistoryHasMore: boolean;
  chatHistoryLoading: boolean;
  loadOlderChatHistory: () => Promise<boolean>;
  longTasks: PetLongTaskSnapshot;
  longTaskBusyIds: ReadonlySet<string>;
  longTaskCleanupBusy: boolean;
  longTaskError: string | null;
  controlLongTask: (
    taskId: string,
    action: PetLongTaskControlAction,
  ) => Promise<PetLongTaskControlResult>;
  clearTerminalLongTasks: () => Promise<boolean>;
  clearLongTask: (taskId: string) => Promise<boolean>;
  surfaceablePendingCount: number;
  peeks: PetPeek[];
  removePeek: (id: string) => void;
}

export const PET_CHAT_BUCKET = "__codeshell_pet_chat__";
/** Max simultaneously-stacked peeks; older ones drop off the bottom. */
const PET_PEEK_LIMIT = 12;
const INITIAL_PET_HISTORY_BYTES = 512 * 1024;
const MAX_PET_HISTORY_BYTES = 128 * 1024 * 1024;

export const PetStateContext = React.createContext<PetStateContextValue | null>(null);

function settingsBridge(): PetSettingsBridge | null {
  const codeshell = window.codeshell;
  if (
    !codeshell ||
    typeof codeshell.getSettings !== "function" ||
    typeof codeshell.updateSettings !== "function"
  ) {
    return null;
  }
  return {
    getSettings: (scope) => codeshell.getSettings(scope),
    updateSettings: (scope, patch) => writeSettings(scope, patch),
  };
}

export function PetStateProvider({
  children,
  api: apiOverride,
  snapshotRetryDelay = petSnapshotRetryDelay,
}: {
  children: React.ReactNode;
  api?: PetApi;
  snapshotRetryDelay?: (attempt: number) => number;
}) {
  const api = apiOverride ?? window.codeshell.pet;
  const { t } = useT();
  const [state, dispatch] = React.useReducer(petStateReducer, initialPetState);
  const [petSessionId, setPetSessionId] = React.useState<string | null>(null);
  const [chatStreamBusy, setChatBusy] = React.useState(false);
  const [pendingChatIds, setPendingChatIds] = React.useState<Set<string>>(() => new Set());
  const pendingChatRequestsRef = React.useRef(new Map<string, Promise<void>>());
  const [chatFailures, setChatFailures] = React.useState<PetChatFailure[]>([]);
  const [chatStopping, setChatStopping] = React.useState(false);
  const activeChatIdentityRef = React.useRef<{ runId?: string; clientMessageId?: string }>({});
  const stoppedChatIdsRef = React.useRef(new Set<string>());
  const chatBusy = chatStreamBusy || pendingChatIds.size > 0;
  const [chatModelKey, setChatModelKeyState] = React.useState<string | null>(null);
  const chatModelKeyRef = React.useRef<string | null>(null);
  const chatModelPreferenceRevisionRef = React.useRef(0);
  const setChatModelKey = React.useCallback<React.Dispatch<React.SetStateAction<string | null>>>(
    (next) => {
      const value = typeof next === "function" ? next(chatModelKeyRef.current) : next;
      chatModelPreferenceRevisionRef.current += 1;
      chatModelKeyRef.current = value;
      setChatModelKeyState(value);
      const bridge = settingsBridge();
      if (!bridge) return;
      void savePetChatModelKey(value, bridge).catch((error) =>
        window.codeshell.log("pet.chat.model.write.failed", { error: String(error) }),
      );
    },
    [],
  );
  const [delegationReceipts, setDelegationReceipts] = React.useState<PetDelegationReceiptGroup[]>(
    [],
  );
  const [hostActionReceipts, setHostActionReceipts] = React.useState<
    Array<{
      clientMessageId: string;
      message: string;
      createdAt: number;
      replaceAssistant?: boolean;
      deliveryChannel?: string;
    }>
  >([]);
  const [longTasks, setLongTasks] = React.useState<PetLongTaskSnapshot>({
    revision: 0,
    observedAt: 0,
    tasks: [],
  });
  const [longTaskBusyIds, setLongTaskBusyIds] = React.useState<Set<string>>(() => new Set());
  const [longTaskCleanupBusy, setLongTaskCleanupBusy] = React.useState(false);
  const [longTaskError, setLongTaskError] = React.useState<string | null>(null);
  const [surfaceablePendingCount, setSurfaceablePendingCount] = React.useState(0);
  const [peeks, setPeeks] = React.useState<PetPeek[]>([]);
  const [chatTranscripts, chatDispatch] = React.useReducer(
    transcriptsReducer,
    {} as TranscriptsMap,
  );
  const [chatHistoryLoadedBytes, setChatHistoryLoadedBytes] = React.useState(0);
  const [chatHistoryHasMore, setChatHistoryHasMore] = React.useState(false);
  const [chatHistoryLoading, setChatHistoryLoading] = React.useState(false);
  const chatHistoryLoadingRef = React.useRef(false);
  const chatHistoryRequestedBytesRef = React.useRef(0);
  const chatHistoryRefreshInFlightRef = React.useRef(false);
  const chatHistoryRefreshQueuedRef = React.useRef(false);

  const submitChat = React.useCallback(
    (submission: PetChatSubmission): Promise<void> => {
      const previous = pendingChatRequestsRef.current.get(submission.clientMessageId);
      if (previous) return previous;
      const queued = chatStreamBusy || pendingChatRequestsRef.current.size > 0;
      stoppedChatIdsRef.current.delete(submission.clientMessageId);
      setPendingChatIds((current) => new Set(current).add(submission.clientMessageId));
      setChatFailures((current) =>
        current.filter((item) => item.clientMessageId !== submission.clientMessageId),
      );
      chatDispatch({
        type: "user_message",
        bucket: PET_CHAT_BUCKET,
        text: submission.message,
        clientMessageId: submission.clientMessageId,
        ...(queued ? { steerId: submission.clientMessageId, pending: true } : {}),
      });
      const operation = Promise.resolve().then(async () => {
        let failure: Pick<PetChatFailure, "error" | "retryable"> | null = null;
        let confirmedRunEnded = false;
        try {
          const result = await api.dispatch({
            type: "chat",
            message: submission.message,
            clientMessageId: submission.clientMessageId,
            ...(submission.model ? { model: submission.model } : {}),
            ...(submission.preferredProjectPath
              ? { preferredProjectPath: submission.preferredProjectPath }
              : {}),
          });
          failure = petChatResultFailure(result, t);
          if (
            result.ok &&
            result.type === "chat" &&
            result.result &&
            typeof result.result === "object"
          ) {
            const { reason } = result.result as { reason?: unknown };
            confirmedRunEnded = typeof reason === "string" && reason !== "steered";
          }
        } catch (error) {
          failure = {
            error: error instanceof Error ? error.message : t("pet.chat.failed"),
            retryable: true,
          };
        } finally {
          if (failure)
            setChatFailures((current) =>
              [
                ...current.filter((item) => item.clientMessageId !== submission.clientMessageId),
                { ...submission, ...failure! },
              ].slice(-100),
            );
          chatDispatch({
            type: "user_message",
            bucket: PET_CHAT_BUCKET,
            text: submission.message,
            clientMessageId: submission.clientMessageId,
            pending: false,
          });
          pendingChatRequestsRef.current.delete(submission.clientMessageId);
          setPendingChatIds((current) => {
            const next = new Set(current);
            next.delete(submission.clientMessageId);
            return next;
          });
          // Only the run owned by this response can clear stream activity.
          if (
            confirmedRunEnded &&
            activeChatIdentityRef.current.clientMessageId === submission.clientMessageId
          )
            setChatBusy(false);
        }
      });
      pendingChatRequestsRef.current.set(submission.clientMessageId, operation);
      return operation;
    },
    [api, chatStreamBusy, t],
  );

  const stopChat = React.useCallback(async (): Promise<string | null> => {
    if (chatStopping) return null;
    const clientMessageId =
      (chatStreamBusy ? activeChatIdentityRef.current.clientMessageId : undefined) ??
      pendingChatIds.values().next().value;
    if (!clientMessageId) return t("pet.chat.stopUnavailable");
    setChatStopping(true);
    try {
      const result = await api.dispatch({ type: "stop_chat", clientMessageId });
      if (!result.ok) return result.message || t("pet.chat.failed");
      if (result.type === "chat_stopped" && !result.stopped) return t("pet.chat.stopUnavailable");
      if (result.type === "chat_stopped" && result.stopped) {
        stoppedChatIdsRef.current.add(clientMessageId);
        if (stoppedChatIdsRef.current.size > 100) {
          stoppedChatIdsRef.current.delete(stoppedChatIdsRef.current.values().next().value!);
        }
        if (activeChatIdentityRef.current.clientMessageId === clientMessageId) setChatBusy(false);
        setPendingChatIds((current) => {
          const next = new Set(current);
          next.delete(clientMessageId);
          return next;
        });
      }
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : t("pet.chat.failed");
    } finally {
      setChatStopping(false);
    }
  }, [api, chatStopping, chatStreamBusy, pendingChatIds, t]);

  React.useEffect(() => {
    let active = true;
    const refresh = (): void => {
      const bridge = settingsBridge();
      if (!bridge) return;
      const revision = chatModelPreferenceRevisionRef.current;
      void loadPetChatModelKey(bridge)
        .then((value) => {
          if (!active || revision !== chatModelPreferenceRevisionRef.current) return;
          chatModelKeyRef.current = value;
          setChatModelKeyState(value);
        })
        .catch((error) =>
          window.codeshell.log("pet.chat.model.read.failed", { error: String(error) }),
        );
    };
    refresh();
    window.addEventListener("codeshell:settings-changed", refresh);
    return () => {
      active = false;
      window.removeEventListener("codeshell:settings-changed", refresh);
    };
  }, []);

  React.useEffect(() => {
    let active = true;
    let hydrated = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    const buffered: PetProjectionEvent[] = [];
    const unsubscribe = api.onProjectionEvent((event) => {
      if (!active) return;
      if (!hydrated) {
        bufferPetProjectionEvent(buffered, event);
        return;
      }
      dispatch({ type: "projection-event", event });
    });
    const requestSnapshot = (): void => {
      void api
        .getSnapshot()
        .then((snapshot) => {
          if (!active) return;
          dispatch({ type: "snapshot-received", snapshot });
          hydrated = true;
          for (const event of buffered) dispatch({ type: "projection-event", event });
          buffered.length = 0;
        })
        .catch((error) => {
          if (!active) return;
          dispatch({
            type: "snapshot-failed",
            error: error instanceof Error ? error.message : String(error),
          });
          retryTimer = setTimeout(requestSnapshot, snapshotRetryDelay(retryAttempt));
          retryAttempt += 1;
        });
    };
    requestSnapshot();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      buffered.length = 0;
      unsubscribe();
    };
  }, [api, snapshotRetryDelay]);

  React.useEffect(() => {
    if (!state.needsSnapshot) return;
    let active = true;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const requestSnapshot = (): void => {
      void api
        .getSnapshot()
        .then((snapshot) => {
          if (active) dispatch({ type: "snapshot-received", snapshot });
        })
        .catch((error) => {
          if (!active) return;
          dispatch({
            type: "snapshot-failed",
            error: error instanceof Error ? error.message : String(error),
          });
          retryTimer = setTimeout(requestSnapshot, snapshotRetryDelay(retryAttempt));
          retryAttempt += 1;
        });
    };
    requestSnapshot();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [api, snapshotRetryDelay, state.needsSnapshot, state.snapshotRetryRevision]);

  React.useEffect(() => {
    let active = true;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let knownPetSessionId: string | null = null;
    let transcriptHydrated = false;
    let streamActive = false;
    const bufferedStream: PetChatBufferedEvent[] = [];
    const appliedSequences = new Map<string | undefined, number>();
    const acceptedInputs = new Map<string, AcceptedChatInput>();
    const startedInputIds = new Set<string>();
    const shell = globalThis.window?.codeshell;

    const applyWorkerExit = (): void => {
      // An explicit process exit is conclusive, unlike an expired RPC wait.
      // Pending submissions still settle individually so their drafts and ids
      // survive for retry, including inputs queued for the next worker.
      setChatBusy(false);
      if (streamActive)
        chatDispatch({ type: "turn_end", bucket: PET_CHAT_BUCKET, reason: "error" });
      streamActive = false;
    };
    const applyStream = (envelope: StreamEventEnvelope, history?: MessagesReducerState): void => {
      if (envelope.seq !== undefined) {
        const previous = appliedSequences.get(envelope.epoch) ?? 0;
        if (envelope.seq <= previous) return;
        appliedSequences.set(envelope.epoch, envelope.seq);
      }
      const event = envelope.event;
      const child = "agentId" in event && event.agentId !== undefined;
      const identity = activeChatIdentityRef.current;
      if (!child) {
        if (event.type === "session_started") {
          if (
            identity.runId &&
            (!event.runId ||
              event.runId === identity.runId ||
              event.previousRunId !== identity.runId)
          )
            return;
          activeChatIdentityRef.current = {
            runId: event.runId,
            clientMessageId: event.clientMessageId,
          };
        } else if (identity.runId) {
          // An injected message belongs to the leader run, but carries the follower's input id.
          const follower =
            event.type === "steer_injected" &&
            !!event.id &&
            event.id === event.clientMessageId &&
            event.sessionId === envelope.sessionId;
          if (
            event.runId !== identity.runId ||
            (!follower && event.clientMessageId !== identity.clientMessageId)
          )
            return;
        }
      }
      if (!child && event.type === "session_started" && event.clientMessageId) {
        startedInputIds.add(event.clientMessageId);
        const accepted = acceptedInputs.get(event.clientMessageId);
        const user = history?.messages.find(
          (message) => message.kind === "user" && message.clientMessageId === event.clientMessageId,
        );
        if (user?.kind === "user" || accepted) {
          // A queued input can begin after reload, without another submission
          // event. Main's accepted input supplies its original intent anchor.
          chatDispatch({
            type: "user_message",
            bucket: PET_CHAT_BUCKET,
            text: user?.kind === "user" ? user.text : accepted!.message,
            clientMessageId: event.clientMessageId,
            attachments: user?.kind === "user" ? user.attachments : accepted?.attachments,
            injected: user?.kind === "user" ? user.injected : undefined,
            pending: false,
          });
        } else if (isPetInternalChatTurn(event.clientMessageId)) {
          // Host completion/report runs have no user-submitted bubble. Give
          // the reducer the same hidden owner restored by transcript replay
          // before it sees this run's events, otherwise it discards the reply
          // as output without a matching user intent.
          chatDispatch({
            type: "user_message",
            bucket: PET_CHAT_BUCKET,
            text: "",
            clientMessageId: event.clientMessageId,
            injected: true,
            pending: false,
          });
        }
      }
      if (!child && event.type === "steer_injected" && event.id) {
        startedInputIds.add(event.id);
        const accepted = acceptedInputs.get(event.id);
        const user = history?.messages.find(
          (message) =>
            message.kind === "user" &&
            (message.steerId === event.id || message.clientMessageId === event.id),
        );
        if (user?.kind === "user" || accepted) {
          // Injection can race the history read before its queued bubble is
          // restored, or replay after Main has retired the accepted input.
          // Restore the original identity before folding its reply.
          chatDispatch({
            type: "user_message",
            bucket: PET_CHAT_BUCKET,
            text: user?.kind === "user" ? user.text : accepted!.message,
            clientMessageId:
              user?.kind === "user" ? user.clientMessageId : accepted!.clientMessageId,
            steerId: event.id,
            pending: false,
            attachments: user?.kind === "user" ? user.attachments : accepted?.attachments,
          });
        }
      }
      chatDispatch({ type: "stream", bucket: PET_CHAT_BUCKET, event: envelope.event });
      if (child) return;
      if (
        event.type === "stream_request_start" &&
        (!event.clientMessageId || !stoppedChatIdsRef.current.has(event.clientMessageId))
      ) {
        streamActive = true;
        setChatBusy(true);
      }
      if (event.type === "turn_complete" || event.type === "error") {
        streamActive = false;
        setChatBusy(false);
      }
    };
    const receiveStream = (envelope: StreamEventEnvelope): void => {
      if (!active) return;
      if (!knownPetSessionId || !transcriptHydrated) {
        pushBoundedPetEvent(bufferedStream, envelope, PET_STREAM_BUFFER_LIMIT);
        return;
      }
      if (envelope.sessionId === knownPetSessionId) applyStream(envelope);
    };
    const unsubscribeStream = shell?.onStreamEvent?.(receiveStream);
    const unsubscribeLifecycle = shell?.onAgentLifecycle?.((event) => {
      if (!active || (event.type !== "exited" && event.type !== "gave_up")) return;
      if (!knownPetSessionId || !transcriptHydrated) {
        // Preserve ordering with buffered starts: history loading after a
        // crash must not resurrect the dead worker's busy indicator.
        pushBoundedPetEvent(bufferedStream, { workerExited: true }, PET_STREAM_BUFFER_LIMIT);
      }
      applyWorkerExit();
    });

    const finishHydration = (
      sessionId: string,
      history?: MessagesReducerState,
      snapshot?: SessionSnapshot,
    ): void => {
      if (!active || knownPetSessionId !== sessionId) return;
      // Fold the buffered live turn first, then merge the disk snapshot into it.
      // Replaying this buffer on top of history duplicates the same assistant
      // when the disk read already included its streamed reply.
      for (const envelope of petChatReplay(sessionId, snapshot, bufferedStream.splice(0))) {
        if ("snapshot" in envelope) {
          const clientMessageId = activeChatIdentityRef.current.clientMessageId;
          const running =
            snapshotHasUnfinishedTopLevelTurn(envelope.snapshot) &&
            (!clientMessageId || !stoppedChatIdsRef.current.has(clientMessageId));
          if (!running) applyWorkerExit();
          else {
            streamActive = true;
            setChatBusy(true);
          }
        } else if ("workerExited" in envelope) applyWorkerExit();
        else if (envelope.sessionId === sessionId) applyStream(envelope, history);
      }
      if (history)
        chatDispatch({
          type: "hydrate_history",
          bucket: PET_CHAT_BUCKET,
          state: history,
          history,
          goalAtStart: null,
        });
      const durableInputs = new Set(
        history?.messages.flatMap((message) =>
          message.kind === "user" && message.clientMessageId ? [message.clientMessageId] : [],
        ),
      );
      // Restore waiting inputs after the current run's replay so a held reply
      // keeps its own user anchor. Starts/injections observed during the reads
      // supersede the earlier pending snapshot; never re-queue those inputs.
      for (const input of acceptedInputs.values()) {
        if (startedInputIds.has(input.clientMessageId) || durableInputs.has(input.clientMessageId))
          continue;
        chatDispatch({
          type: "user_message",
          bucket: PET_CHAT_BUCKET,
          text: input.message,
          clientMessageId: input.clientMessageId,
          steerId: input.clientMessageId,
          pending: input.pending,
          attachments: input.attachments,
        });
      }
      transcriptHydrated = true;
    };

    const requestGlobalStatus = (): void => {
      void api
        .dispatch({ type: "get_global_status" })
        .then(async (result) => {
          if (!active) return;
          if (!result.ok || result.type !== "global_status") {
            retryTimer = setTimeout(requestGlobalStatus, snapshotRetryDelay(retryAttempt));
            retryAttempt += 1;
            return;
          }
          const sessionId = result.petSessionId;
          for (const input of result.chatInputs ?? [])
            acceptedInputs.set(input.clientMessageId, input);
          knownPetSessionId = sessionId;
          setPetSessionId(sessionId);
          setChatHistoryLoadedBytes(0);
          setChatHistoryHasMore(false);
          chatHistoryRequestedBytesRef.current = INITIAL_PET_HISTORY_BYTES;
          let snapshot: SessionSnapshot | undefined;
          try {
            snapshot = await shell?.subscribeSession?.(sessionId, 0);
          } catch {
            // Older or starting bridges can still hydrate the durable history.
          }
          if (!active) return;
          if (!shell?.getSessionTranscript) {
            finishHydration(sessionId, undefined, snapshot);
            return;
          }
          let history: MessagesReducerState | undefined;
          try {
            const page = shell.getSessionTranscriptPage
              ? await shell.getSessionTranscriptPage(sessionId, {
                  maxBytes: INITIAL_PET_HISTORY_BYTES,
                })
              : null;
            const transcript = page?.items ?? (await shell.getSessionTranscript(sessionId));
            if (active && knownPetSessionId === sessionId) {
              history = foldTranscript(transcript);
              setChatHistoryLoadedBytes(page?.loadedBytes ?? 0);
              setChatHistoryHasMore(
                Boolean(page?.hasMore && page.loadedBytes < MAX_PET_HISTORY_BYTES),
              );
            }
          } catch {
            // A new Pet has no transcript yet; the first chat turn creates it.
          } finally {
            finishHydration(sessionId, history, snapshot);
          }
        })
        .catch(() => {
          if (!active) return;
          retryTimer = setTimeout(requestGlobalStatus, snapshotRetryDelay(retryAttempt));
          retryAttempt += 1;
        });
    };
    requestGlobalStatus();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      bufferedStream.length = 0;
      unsubscribeStream?.();
      unsubscribeLifecycle?.();
    };
  }, [api, snapshotRetryDelay]);

  const loadOlderChatHistory = React.useCallback(async (): Promise<boolean> => {
    const shell = globalThis.window?.codeshell;
    if (
      !petSessionId ||
      !shell?.getSessionTranscriptPage ||
      !chatHistoryHasMore ||
      chatHistoryLoadingRef.current
    ) {
      return false;
    }
    const previousBytes = chatHistoryLoadedBytes;
    const nextBytes = Math.min(
      MAX_PET_HISTORY_BYTES,
      Math.max(INITIAL_PET_HISTORY_BYTES, previousBytes * 2),
    );
    if (nextBytes <= previousBytes) return false;
    // Publish the larger requested window before awaiting it. A simultaneous
    // completion refresh must not apply a smaller recent-only page after this
    // request settles and collapse history the user has already expanded.
    chatHistoryRequestedBytesRef.current = Math.max(
      chatHistoryRequestedBytesRef.current,
      nextBytes,
    );
    chatHistoryLoadingRef.current = true;
    setChatHistoryLoading(true);
    try {
      const page = await shell.getSessionTranscriptPage(petSessionId, { maxBytes: nextBytes });
      const history = foldTranscript(page.items);
      chatDispatch({
        type: "hydrate_history",
        bucket: PET_CHAT_BUCKET,
        state: history,
        history,
        goalAtStart: null,
      });
      setChatHistoryLoadedBytes(page.loadedBytes);
      setChatHistoryHasMore(page.hasMore && page.loadedBytes < MAX_PET_HISTORY_BYTES);
      return page.loadedBytes > previousBytes;
    } catch (error) {
      window.codeshell.log("pet.chat.history.page.failed", { error: String(error) });
      return false;
    } finally {
      chatHistoryLoadingRef.current = false;
      setChatHistoryLoading(false);
    }
  }, [chatHistoryHasMore, chatHistoryLoadedBytes, petSessionId]);

  const refreshRecentChatHistory = React.useCallback((): void => {
    const shell = globalThis.window?.codeshell;
    if (!petSessionId || !shell?.getSessionTranscript) return;
    chatHistoryRefreshQueuedRef.current = true;
    if (chatHistoryRefreshInFlightRef.current) return;
    chatHistoryRefreshInFlightRef.current = true;
    const sessionId = petSessionId;
    void (async () => {
      try {
        while (chatHistoryRefreshQueuedRef.current) {
          chatHistoryRefreshQueuedRef.current = false;
          const maxBytes = Math.max(
            INITIAL_PET_HISTORY_BYTES,
            chatHistoryLoadedBytes,
            chatHistoryRequestedBytesRef.current,
          );
          chatHistoryRequestedBytesRef.current = maxBytes;
          const page = shell.getSessionTranscriptPage
            ? await shell.getSessionTranscriptPage(sessionId, { maxBytes })
            : null;
          const transcript = page?.items ?? (await shell.getSessionTranscript(sessionId));
          if (chatHistoryRequestedBytesRef.current > maxBytes) {
            // An older-history request widened the desired window while this
            // read was in flight. Discard the stale narrow page and refresh at
            // the new watermark instead of temporarily deleting older bubbles.
            chatHistoryRefreshQueuedRef.current = true;
            continue;
          }
          // A reply can stream while this disk read is pending. Merge against
          // the latest bucket so its text and continuation pointers survive.
          const history = foldTranscript(transcript);
          chatDispatch({
            type: "hydrate_history",
            bucket: PET_CHAT_BUCKET,
            state: history,
            history,
            goalAtStart: null,
          });
          if (page) {
            setChatHistoryLoadedBytes(page.loadedBytes);
            setChatHistoryHasMore(
              Boolean(page.hasMore && page.loadedBytes < MAX_PET_HISTORY_BYTES),
            );
          }
        }
      } catch (error) {
        window.codeshell.log("pet.chat.history.refresh.failed", { error: String(error) });
      } finally {
        chatHistoryRefreshInFlightRef.current = false;
      }
    })();
  }, [chatHistoryLoadedBytes, petSessionId]);

  React.useEffect(() => {
    if (!api.onChatEvent) return;
    return api.onChatEvent((event) => {
      if (event.kind === "user-submitted") {
        chatDispatch({
          type: "user_message",
          bucket: PET_CHAT_BUCKET,
          text: event.message,
          clientMessageId: event.clientMessageId,
          attachments: event.attachments,
        });
        return;
      }
      if (event.kind === "transcript-updated") {
        refreshRecentChatHistory();
        return;
      }
      if (event.kind === "host-action-completed") {
        setHostActionReceipts((current) => {
          const next = current.filter(
            (receipt) => receipt.clientMessageId !== event.clientMessageId,
          );
          next.push(event);
          return next.slice(-100);
        });
        return;
      }
      setDelegationReceipts((current) => {
        const next = current.filter(
          (receipt) => receipt.originClientMessageId !== event.originClientMessageId,
        );
        next.push(event);
        return next.slice(-100);
      });
    });
  }, [api, refreshRecentChatHistory]);

  React.useEffect(() => {
    if (!api.getLongTasks || !api.onLongTasksChanged) return;
    let active = true;
    let hydrated = false;
    let buffered: PetLongTaskSnapshot | null = null;
    const apply = (snapshot: PetLongTaskSnapshot) => {
      if (!active) return;
      setLongTasks((current) => (snapshot.revision >= current.revision ? snapshot : current));
      setLongTaskError(null);
    };
    const unsubscribe = api.onLongTasksChanged((snapshot) => {
      if (!hydrated) {
        if (!buffered || snapshot.revision > buffered.revision) buffered = snapshot;
        return;
      }
      apply(snapshot);
    });
    void api
      .getLongTasks()
      .then((snapshot) => {
        if (!active) return;
        apply(snapshot);
        hydrated = true;
        if (buffered) apply(buffered);
        buffered = null;
      })
      .catch((error) => {
        if (!active) return;
        hydrated = true;
        setLongTaskError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
      buffered = null;
      unsubscribe();
    };
  }, [api]);

  const controlLongTask = React.useCallback(
    async (taskId: string, action: PetLongTaskControlAction): Promise<PetLongTaskControlResult> => {
      if (!api.controlLongTask) {
        return { ok: false, code: "worker-error", message: "Pet task control is unavailable" };
      }
      setLongTaskBusyIds((current) => new Set(current).add(taskId));
      setLongTaskError(null);
      try {
        const result = await api.controlLongTask({ taskId, action });
        if (!result.ok) setLongTaskError(result.message);
        return result;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setLongTaskError(message);
        return { ok: false, code: "worker-error", message };
      } finally {
        setLongTaskBusyIds((current) => {
          const next = new Set(current);
          next.delete(taskId);
          return next;
        });
      }
    },
    [api],
  );

  const clearTerminalLongTasks = React.useCallback(async (): Promise<boolean> => {
    if (!api.clearTerminalLongTasks) {
      setLongTaskError("Ended Pet task cleanup is unavailable");
      return false;
    }
    setLongTaskCleanupBusy(true);
    setLongTaskError(null);
    try {
      const snapshot = await api.clearTerminalLongTasks();
      setLongTasks((current) => (snapshot.revision >= current.revision ? snapshot : current));
      return true;
    } catch (error) {
      setLongTaskError(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setLongTaskCleanupBusy(false);
    }
  }, [api]);

  const clearLongTask = React.useCallback(
    async (taskId: string): Promise<boolean> => {
      if (!api.clearLongTask) {
        setLongTaskError("Pet task cleanup is unavailable");
        return false;
      }
      setLongTaskBusyIds((current) => new Set(current).add(taskId));
      setLongTaskError(null);
      try {
        const snapshot = await api.clearLongTask(taskId);
        setLongTasks((current) => (snapshot.revision >= current.revision ? snapshot : current));
        return true;
      } catch (error) {
        setLongTaskError(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        setLongTaskBusyIds((current) => {
          const next = new Set(current);
          next.delete(taskId);
          return next;
        });
      }
    },
    [api],
  );

  React.useEffect(() => {
    let active = true;
    let hydrated = false;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const buffered: PetAttentionEvent[] = [];
    const applyEvent = (event: PetAttentionEvent) => {
      if (event.kind === "count") {
        setSurfaceablePendingCount(event.surfaceablePendingCount);
        if (event.surfaceablePendingCount === 0) setPeeks([]);
      } else if (event.kind === "retire") {
        const retired = new Set(event.receiptKeys);
        setPeeks((current) =>
          current.flatMap((peek) => {
            const receiptKeys = peek.receiptKeys.filter((key) => !retired.has(key));
            if (receiptKeys.length === peek.receiptKeys.length) return [peek];
            if (!receiptKeys.length || peek.action.type === "open_session") return [];
            return [
              {
                ...peek,
                receiptKeys,
                action: { ...peek.action, count: receiptKeys.length },
              },
            ];
          }),
        );
      } else {
        // Bound the number of simultaneously visible prompts.
        setPeeks((current) =>
          current.some((peek) => peek.id === event.peek.id)
            ? current
            : [...current, event.peek].slice(-PET_PEEK_LIMIT),
        );
      }
    };
    const unsubscribe = api.onAttentionEvent((event) => {
      if (!active) return;
      if (!hydrated) {
        bufferPetAttentionEvent(buffered, event);
        return;
      }
      applyEvent(event);
    });
    const requestAttentionSnapshot = (): void => {
      void api
        .getAttentionSnapshot()
        .then((snapshot) => {
          if (!active) return;
          setSurfaceablePendingCount(snapshot.surfaceablePendingCount);
          hydrated = true;
          for (const event of buffered) applyEvent(event);
          buffered.length = 0;
        })
        .catch(() => {
          if (!active) return;
          retryTimer = setTimeout(requestAttentionSnapshot, snapshotRetryDelay(retryAttempt));
          retryAttempt += 1;
        });
    };
    requestAttentionSnapshot();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      buffered.length = 0;
      unsubscribe();
    };
  }, [api, snapshotRetryDelay]);

  const chatState = chatTranscripts[PET_CHAT_BUCKET] ?? INITIAL_STATE;
  const value = React.useMemo(
    () => ({
      state,
      dispatch,
      petSessionId,
      chatState,
      chatDispatch,
      chatBusy,
      setChatBusy,
      chatFailures,
      submitChat,
      stopChat,
      chatStopping,
      chatCanStop:
        chatBusy && Boolean(activeChatIdentityRef.current.clientMessageId || pendingChatIds.size),
      chatModelKey,
      setChatModelKey,
      delegationReceipts,
      hostActionReceipts,
      chatHistoryLoadedBytes,
      chatHistoryHasMore,
      chatHistoryLoading,
      loadOlderChatHistory,
      longTasks,
      longTaskBusyIds,
      longTaskCleanupBusy,
      longTaskError,
      controlLongTask,
      clearTerminalLongTasks,
      clearLongTask,
      surfaceablePendingCount,
      peeks,
      removePeek: (id: string) => setPeeks((current) => current.filter((peek) => peek.id !== id)),
    }),
    [
      state,
      petSessionId,
      chatState,
      chatBusy,
      chatFailures,
      submitChat,
      stopChat,
      chatStopping,
      pendingChatIds,
      chatModelKey,
      delegationReceipts,
      hostActionReceipts,
      chatHistoryLoadedBytes,
      chatHistoryHasMore,
      chatHistoryLoading,
      loadOlderChatHistory,
      longTasks,
      longTaskBusyIds,
      longTaskCleanupBusy,
      longTaskError,
      controlLongTask,
      clearTerminalLongTasks,
      clearLongTask,
      surfaceablePendingCount,
      peeks,
    ],
  );
  return <PetStateContext.Provider value={value}>{children}</PetStateContext.Provider>;
}

export function usePetState(): PetStateContextValue {
  const context = React.useContext(PetStateContext);
  if (!context) throw new Error("usePetState must be used inside PetStateProvider");
  return context;
}

/**
 * Compatibility seam for legacy App unit harnesses that render <App />
 * directly. Production main.tsx always supplies PetStateProvider; this inert
 * value creates no subscriptions and can never auto-open a Pet surface.
 */
export const INERT_PET_CONTEXT: PetStateContextValue = {
  state: initialPetState,
  dispatch: () => {},
  petSessionId: null,
  chatState: INITIAL_STATE,
  chatDispatch: () => {},
  chatBusy: false,
  setChatBusy: () => {},
  chatFailures: [],
  submitChat: async () => {},
  stopChat: async () => null,
  chatStopping: false,
  chatCanStop: false,
  chatModelKey: null,
  setChatModelKey: () => {},
  delegationReceipts: [],
  hostActionReceipts: [],
  chatHistoryLoadedBytes: 0,
  chatHistoryHasMore: false,
  chatHistoryLoading: false,
  loadOlderChatHistory: async () => false,
  longTasks: { revision: 0, observedAt: 0, tasks: [] },
  longTaskBusyIds: new Set(),
  longTaskCleanupBusy: false,
  longTaskError: null,
  controlLongTask: async () => ({
    ok: false,
    code: "worker-error",
    message: "Pet task control is unavailable",
  }),
  clearTerminalLongTasks: async () => false,
  clearLongTask: async () => false,
  surfaceablePendingCount: 0,
  peeks: [],
  removePeek: () => {},
};

export function useOptionalPetState(): PetStateContextValue {
  return React.useContext(PetStateContext) ?? INERT_PET_CONTEXT;
}
