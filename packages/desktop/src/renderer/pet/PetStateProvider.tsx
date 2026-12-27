import {
  isPetChatModelKey,
  applyMimiChatLines,
  EMPTY_MIMI_CHAT_VIEW,
  mergeMimiChatPage,
  type MimiChatChange,
  type MimiChatView,
} from "@cjhyy/code-shell-pet/browser";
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
import { writeSettings } from "../settingsBus";
import { useReadAgain } from "../settings/useSettingsResource";
import { useToast } from "../ui/ToastProvider";
import {
  EMPTY_PET_LIVE_TURN,
  petLiveTurnEvent,
  petLiveTurnExited,
  type PetLiveTurn,
} from "./petLiveTurn";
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
import {
  petChatResultFailure,
  type PetChatFailure,
  type PetChatSubmission,
} from "./petChatSubmission";
import {
  isPetSendPending,
  mimiDelegationGroups,
  petChatDraft,
  type PetChatDraft,
  type PetPendingSend,
} from "./mimiChatView";

export interface PetStateContextValue {
  state: PetState;
  dispatch: React.Dispatch<PetStateAction>;
  petSessionId: string | null;
  /** Mimi's chat: every row written so far that this window has loaded. */
  chatView: MimiChatView;
  /** This window's sends her chat does not show yet (failed ones stay). */
  chatPending: PetPendingSend[];
  /** What she is saying in the turn still running. */
  chatDraft: PetChatDraft | null;
  /** The stream of the running turn only (for the live activity line). */
  chatState: PetLiveTurn;
  chatBusy: boolean;
  isCurrentChatReferenceSession: (sessionId: string) => boolean;
  submitChat: (submission: PetChatSubmission) => Promise<void>;
  /** Forgets a failed send (its text went back to the composer). */
  dismissChatSend: (clientMessageId: string) => void;
  stopChat: () => Promise<string | null>;
  chatStopping: boolean;
  chatCanStop: boolean;
  /** The last known choice of the user's; kept while the settings cannot be read. */
  chatModelKey: string | null;
  /** False until that choice was read. Main reads it for every turn, so a send can go without it. */
  chatModelKnown: boolean;
  chatModelSaving: boolean;
  setChatModelKey: React.Dispatch<React.SetStateAction<string | null>>;
  /** The work Mimi started, from her chat. */
  delegationReceipts: PetDelegationReceiptGroup[];
  chatLoadingOlder: boolean;
  loadOlderChat: () => Promise<boolean>;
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
/** Lines kept while the first page is read; a longer burst reads again. */
const PET_CHAT_LINE_BUFFER = 2_000;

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
  const toast = useToast();
  const [state, dispatch] = React.useReducer(petStateReducer, initialPetState);
  const [petSessionId, setPetSessionId] = React.useState<string | null>(null);
  const [chatStreamBusy, setChatBusy] = React.useState(false);
  const [pendingChatIds, setPendingChatIds] = React.useState<Set<string>>(() => new Set());
  const pendingChatRequestsRef = React.useRef(new Map<string, Promise<void>>());
  const [chatStopping, setChatStopping] = React.useState(false);
  const activeChatIdentityRef = React.useRef<{ runId?: string; clientMessageId?: string }>({});
  const stoppedChatIdsRef = React.useRef(new Set<string>());
  const chatBusy = chatStreamBusy || pendingChatIds.size > 0;
  const [chatModelKey, setChatModelKeyState] = React.useState<string | null>(null);
  const [chatModelKnown, setChatModelKnown] = React.useState(() => !settingsBridge());
  const [chatModelSaving, setChatModelSaving] = React.useState(false);
  const chatModelKeyRef = React.useRef<string | null>(null);
  const chatModelPreferenceRevisionRef = React.useRef(0);
  const setChatModelKey = React.useCallback<React.Dispatch<React.SetStateAction<string | null>>>(
    (next) => {
      const value = typeof next === "function" ? next(chatModelKeyRef.current) : next;
      if (value !== null && !isPetChatModelKey(value)) return;
      const revision = ++chatModelPreferenceRevisionRef.current;
      const bridge = settingsBridge();
      const publish = () => {
        if (revision !== chatModelPreferenceRevisionRef.current) return;
        chatModelKeyRef.current = value;
        setChatModelKeyState(value);
        setChatModelKnown(true);
        setChatModelSaving(false);
      };
      if (!bridge) {
        publish();
        return;
      }
      setChatModelSaving(true);
      void savePetChatModelKey(value, bridge).then(publish, (error) => {
        window.codeshell.log("pet.chat.model.write.failed", { error: String(error) });
        toast({
          message: t("settingsX.adv.saveRefused", {
            error: error instanceof Error ? error.message : String(error),
          }),
          variant: "error",
        });
        if (revision === chatModelPreferenceRevisionRef.current) setChatModelSaving(false);
      });
    },
    [t, toast],
  );
  const [chatView, setChatView] = React.useState<MimiChatView>(EMPTY_MIMI_CHAT_VIEW);
  const chatViewRef = React.useRef(chatView);
  chatViewRef.current = chatView;
  /** The Mimi Session whose chat the view holds. */
  const chatShownSessionRef = React.useRef<string | null>(null);
  const chatSwitchPendingRef = React.useRef(false);
  const [chatPending, setChatPending] = React.useState<PetPendingSend[]>([]);
  const [chatTurnId, setChatTurnId] = React.useState<string | null>(null);
  const [chatLoadingOlder, setChatLoadingOlder] = React.useState(false);
  const chatLoadingOlderRef = React.useRef(false);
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
  // Only the running turn's stream: the chat itself comes from Mimi's chat.
  const [chatState, setChatState] = React.useState<PetLiveTurn>(EMPTY_PET_LIVE_TURN);

  const isCurrentChatReferenceSession = React.useCallback(
    (sessionId: string): boolean =>
      !chatSwitchPendingRef.current &&
      state.chatReferenceSessionId === sessionId &&
      (!api.readChat || chatShownSessionRef.current === sessionId),
    [api, state.chatReferenceSessionId],
  );

  const submitChat = React.useCallback(
    (submission: PetChatSubmission): Promise<void> => {
      const previous = pendingChatRequestsRef.current.get(submission.clientMessageId);
      if (previous) return previous;
      const queued = chatStreamBusy || pendingChatRequestsRef.current.size > 0;
      stoppedChatIdsRef.current.delete(submission.clientMessageId);
      setPendingChatIds((current) => new Set(current).add(submission.clientMessageId));
      // A retry passes the failed send back in: keep only what was sent.
      const {
        clientMessageId,
        message,
        draft,
        paths,
        model,
        preferredProjectPath,
        recentSessions,
      } = submission;
      const selection = recentSessions && {
        petSessionId: recentSessions.petSessionId,
        references: recentSessions.references.map(({ source, sessionId }) => ({
          source,
          sessionId,
        })),
      };
      if (selection)
        dispatch({ type: "chat-reference-input", clientMessageId, input: { selection } });
      const send: PetPendingSend = {
        clientMessageId,
        message,
        draft,
        paths,
        ...(model && { model }),
        ...(preferredProjectPath && { preferredProjectPath }),
        ...(recentSessions && { recentSessions }),
        ...(queued && { queued: true }),
      };
      setChatPending((current) => [
        ...current.filter((other) => other.clientMessageId !== clientMessageId),
        send,
      ]);
      // Once her chat shows the message the send is dropped, and its rows tell
      // how the turn went. A failure those rows do not tell brings it back.
      const markFailed = (failure: Pick<PetChatFailure, "error" | "retryable">): void => {
        const failed = { ...send, failure };
        const view = chatViewRef.current;
        const untold = view.entries.has(clientMessageId) && isPetSendPending(view, failed);
        setChatPending((current) =>
          current.some((other) => other.clientMessageId === clientMessageId)
            ? current.map((other) => (other.clientMessageId === clientMessageId ? failed : other))
            : untold
              ? [...current, failed]
              : current,
        );
      };
      const operation = Promise.resolve().then(async () => {
        let confirmedRunEnded = false;
        try {
          if (selection && !isCurrentChatReferenceSession(selection.petSessionId)) {
            markFailed({ error: t("pet.chat.references.reselect"), retryable: true });
            return;
          }
          const result = await api.dispatch({
            type: "chat",
            message: submission.message,
            clientMessageId: submission.clientMessageId,
            ...(submission.model ? { model: submission.model } : {}),
            ...(submission.preferredProjectPath
              ? { preferredProjectPath: submission.preferredProjectPath }
              : {}),
            ...(selection && { recentSessions: selection }),
          });
          const status =
            !result.ok ||
            (result.type === "chat" && result.petSessionId === selection?.petSessionId)
              ? result.referenceStatus
              : undefined;
          if (selection && status)
            dispatch({
              type: "chat-reference-input",
              clientMessageId,
              input: { selection, status },
            });
          const failure = petChatResultFailure(result, t);
          if (failure) markFailed(failure);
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
          markFailed({
            error: error instanceof Error ? error.message : t("pet.chat.failed"),
            retryable: true,
          });
        } finally {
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
    [api, chatStreamBusy, isCurrentChatReferenceSession, t],
  );

  const dismissChatSend = React.useCallback((clientMessageId: string): void => {
    setChatPending((current) => current.filter((send) => send.clientMessageId !== clientMessageId));
  }, []);

  // A send her chat now shows is hers to tell about.
  React.useEffect(() => {
    setChatPending((current) => {
      const next = current.filter(
        (send) =>
          (send.recentSessions &&
            send.recentSessions.petSessionId !== state.chatReferenceSessionId) ||
          isPetSendPending(chatView, send),
      );
      return next.length === current.length ? current : next;
    });
  }, [chatView, state.chatReferenceSessionId]);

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

  const readChatModel = React.useCallback((): void => {
    const bridge = settingsBridge();
    if (!bridge) return;
    const revision = ++chatModelPreferenceRevisionRef.current;
    setChatModelKnown(false);
    setChatModelSaving(false);
    void loadPetChatModelKey(bridge)
      .then((value) => {
        if (revision !== chatModelPreferenceRevisionRef.current) return;
        chatModelKeyRef.current = value;
        setChatModelKeyState(value);
        setChatModelKnown(true);
      })
      .catch((error) =>
        window.codeshell.log("pet.chat.model.read.failed", { error: String(error) }),
      );
  }, []);
  React.useEffect(() => {
    readChatModel();
    window.addEventListener("codeshell:settings-changed", readChatModel);
    return () => {
      chatModelPreferenceRevisionRef.current += 1;
      window.removeEventListener("codeshell:settings-changed", readChatModel);
    };
  }, [readChatModel]);
  useReadAgain(!chatModelKnown, readChatModel);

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

  // Mimi's chat: read the newest page, then apply each write pushed after it.
  React.useEffect(() => {
    const readChat = api.readChat?.bind(api);
    if (!readChat) return;
    let active = true;
    let loaded = false;
    let reading = false;
    let readAgain = false;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let buffered: MimiChatChange[] = [];
    let bufferedLines = 0;
    let overflowed = false;
    const read = (): void => {
      if (!active || retryTimer) return;
      if (reading) {
        readAgain = true;
        return;
      }
      reading = true;
      void readChat({})
        .then(
          (page) => {
            if (!active) return;
            retryAttempt = 0;
            const held = buffered;
            buffered = [];
            bufferedLines = 0;
            const fresh = chatShownSessionRef.current !== page.petSessionId;
            chatShownSessionRef.current = page.petSessionId;
            // A switch during this read still needs the follow-up page.
            if (!readAgain) chatSwitchPendingRef.current = false;
            if (fresh)
              dispatch({ type: "set-chat-reference-session", petSessionId: page.petSessionId });
            setChatView((view) => {
              let next = mergeMimiChatPage(fresh ? EMPTY_MIMI_CHAT_VIEW : view, page);
              for (const change of held)
                if (change.petSessionId === page.petSessionId)
                  next = applyMimiChatLines(next, change.lines);
              return next;
            });
            loaded = true;
            if (overflowed) {
              overflowed = false;
              readAgain = true;
            }
          },
          (error) => {
            if (!active) return;
            window.codeshell?.log?.("pet.chat.read.failed", { error: String(error) });
            retryTimer = setTimeout(() => {
              retryTimer = null;
              read();
            }, snapshotRetryDelay(retryAttempt));
            retryAttempt += 1;
          },
        )
        .finally(() => {
          reading = false;
          if (active && readAgain && !retryTimer) {
            readAgain = false;
            read();
          }
        });
    };
    const unsubscribe = api.onChatEvent?.((event) => {
      if (!active || event.kind !== "chat-lines") return;
      if (!loaded) {
        // The first read may or may not hold these lines; applying twice is harmless.
        if (bufferedLines + event.lines.length > PET_CHAT_LINE_BUFFER) overflowed = true;
        else {
          buffered.push(event);
          bufferedLines += event.lines.length;
        }
        return;
      }
      // Mimi started over in a new Session: show her new chat.
      if (chatSwitchPendingRef.current || event.petSessionId !== chatShownSessionRef.current) {
        chatSwitchPendingRef.current = true;
        read();
        return;
      }
      setChatView((view) => applyMimiChatLines(view, event.lines));
    });
    // A window that was hidden may have missed a push; the newest page settles it.
    const document = globalThis.document;
    const onVisible = (): void => {
      if (loaded && document?.visibilityState === "visible") read();
    };
    document?.addEventListener?.("visibilitychange", onVisible);
    read();
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
      buffered = [];
      unsubscribe?.();
      document?.removeEventListener?.("visibilitychange", onVisible);
    };
  }, [api, snapshotRetryDelay]);

  const loadOlderChat = React.useCallback(async (): Promise<boolean> => {
    const view = chatViewRef.current;
    const shown = chatShownSessionRef.current;
    if (
      !api.readChat ||
      !view.hasMore ||
      view.oldestSeq === undefined ||
      chatLoadingOlderRef.current
    )
      return false;
    chatLoadingOlderRef.current = true;
    setChatLoadingOlder(true);
    try {
      const page = await api.readChat({ beforeSeq: view.oldestSeq });
      if (page.petSessionId !== shown || chatShownSessionRef.current !== shown) return false;
      setChatView((current) =>
        page.entries.length ? mergeMimiChatPage(current, page) : { ...current, hasMore: false },
      );
      return page.entries.length > 0;
    } catch (error) {
      window.codeshell?.log?.("pet.chat.history.page.failed", { error: String(error) });
      return false;
    } finally {
      chatLoadingOlderRef.current = false;
      setChatLoadingOlder(false);
    }
  }, [api]);

  // The running turn's stream: busy, the live activity line, and what she is
  // saying until her chat shows the rows that answer it.
  React.useEffect(() => {
    let active = true;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let knownPetSessionId: string | null = null;
    let streamReady = false;
    let streamActive = false;
    const bufferedStream: PetChatBufferedEvent[] = [];
    const appliedSequences = new Map<string | undefined, number>();
    const shell = globalThis.window?.codeshell;

    const applyWorkerExit = (): void => {
      // An explicit process exit is conclusive, unlike an expired RPC wait.
      setChatBusy(false);
      if (streamActive) setChatState((current) => petLiveTurnExited(current));
      streamActive = false;
    };
    const applyStream = (envelope: StreamEventEnvelope): void => {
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
          // Each run starts its own stream; earlier runs are in her chat.
          setChatState(EMPTY_PET_LIVE_TURN);
          setChatTurnId(event.clientMessageId ?? null);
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
      setChatState((current) => petLiveTurnEvent(current, event));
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
      if (!knownPetSessionId || !streamReady) {
        pushBoundedPetEvent(bufferedStream, envelope, PET_STREAM_BUFFER_LIMIT);
        return;
      }
      if (envelope.sessionId === knownPetSessionId) applyStream(envelope);
    };
    const unsubscribeStream = shell?.onStreamEvent?.(receiveStream);
    const unsubscribeLifecycle = shell?.onAgentLifecycle?.((event) => {
      if (!active || (event.type !== "exited" && event.type !== "gave_up")) return;
      if (!knownPetSessionId || !streamReady) {
        // Preserve ordering with buffered starts: a replay after a crash must
        // not resurrect the dead worker's busy indicator.
        pushBoundedPetEvent(bufferedStream, { workerExited: true }, PET_STREAM_BUFFER_LIMIT);
      }
      applyWorkerExit();
    });

    const startStream = (sessionId: string, snapshot?: SessionSnapshot): void => {
      if (!active || knownPetSessionId !== sessionId) return;
      // The retained prefix holds the run still going when this window opened.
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
        else if (envelope.sessionId === sessionId) applyStream(envelope);
      }
      streamReady = true;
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
          knownPetSessionId = sessionId;
          setPetSessionId(sessionId);
          dispatch({
            type: "set-chat-reference-session",
            petSessionId: chatShownSessionRef.current ?? sessionId,
          });
          let snapshot: SessionSnapshot | undefined;
          try {
            snapshot = await shell?.subscribeSession?.(sessionId, 0);
          } catch {
            // Older or starting bridges still deliver the live stream.
          }
          startStream(sessionId, snapshot);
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

  const chatDraft = React.useMemo(
    () => petChatDraft(chatTurnId ?? undefined, chatState.messages),
    [chatTurnId, chatState.messages],
  );
  const delegationReceipts = React.useMemo(() => mimiDelegationGroups(chatView), [chatView]);
  const value = React.useMemo(
    () => ({
      state,
      dispatch,
      petSessionId,
      chatView,
      chatPending,
      chatDraft,
      chatState,
      chatBusy,
      isCurrentChatReferenceSession,
      submitChat,
      dismissChatSend,
      stopChat,
      chatStopping,
      chatCanStop:
        chatBusy && Boolean(activeChatIdentityRef.current.clientMessageId || pendingChatIds.size),
      chatModelKey,
      chatModelKnown,
      chatModelSaving,
      setChatModelKey,
      delegationReceipts,
      chatLoadingOlder,
      loadOlderChat,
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
      chatView,
      chatPending,
      chatDraft,
      chatState,
      chatBusy,
      isCurrentChatReferenceSession,
      submitChat,
      dismissChatSend,
      stopChat,
      chatStopping,
      pendingChatIds,
      chatModelKey,
      chatModelKnown,
      chatModelSaving,
      setChatModelKey,
      delegationReceipts,
      chatLoadingOlder,
      loadOlderChat,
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
  chatView: EMPTY_MIMI_CHAT_VIEW,
  chatPending: [],
  chatDraft: null,
  chatState: EMPTY_PET_LIVE_TURN,
  chatBusy: false,
  isCurrentChatReferenceSession: () => false,
  submitChat: async () => {},
  dismissChatSend: () => {},
  stopChat: async () => null,
  chatStopping: false,
  chatCanStop: false,
  chatModelKey: null,
  chatModelKnown: true,
  chatModelSaving: false,
  setChatModelKey: () => {},
  delegationReceipts: [],
  chatLoadingOlder: false,
  loadOlderChat: async () => false,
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
