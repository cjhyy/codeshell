import { sourceRows, turnModelLabel, type LocalSession } from "@cjhyy/code-shell-session-client";
import { mergeSources } from "@cjhyy/code-shell-core/session-v2";
/**
 * Main Ink App — the root component for Code Shell's terminal UI.
 *
 * Uses LocalSession (protocol layer) instead of Engine directly.
 * All engine interaction goes through the client-server protocol.
 */
import {
  useState,
  useCallback,
  useRef,
  useEffect,
  useMemo,
  useReducer,
  useSyncExternalStore,
} from "react";
import { Box, Text, useApp, useInput, forceRedraw } from "../render/index.js";
import { Banner } from "./components/Banner.js";
import { UpdateBanner } from "./components/UpdateBanner.js";
import { WelcomeTips } from "./components/WelcomeTips.js";
import { TaskList } from "./components/TaskList.js";
import { SpinnerWithVerb } from "./components/SpinnerWithVerb.js";
import { StatusLine } from "./components/StatusLine.js";
import { FullscreenLayout, useUnseenDivider } from "./components/FullscreenLayout.js";
import type { VirtualMessageListHandle } from "./components/VirtualMessageList.js";
import {
  ChatMessageList,
  isSelectableChatEntry,
  useVisibleEntryCount,
} from "./components/ChatMessageList.js";
import { FullscreenModeContext, INITIAL_FULLSCREEN_MODE } from "./fullscreen-mode.js";
import type { RunResult, TurnModel, WebSource } from "@cjhyy/code-shell-core";
import { formatUsageCost } from "@cjhyy/code-shell-core";
import { useVoiceInput } from "./hooks/useVoiceInput.js";
import { useSessionUsage } from "./hooks/useSessionUsage.js";
import { useRunStart } from "./hooks/useRunStart.js";
import { PermissionPrompt } from "./components/PermissionPrompt.js";
import type { ModelEntry } from "./components/ModelSelector.js";
import type { ProviderManagerEntry } from "./components/ModelManager.js";
import type { SessionPickerEntry } from "./components/SessionPicker.js";
import { TuiControlSurface, type ModelManagerState } from "./components/TuiControlSurface.js";
import {
  activeQuestion,
  answerPendingQuestion,
  INITIAL_PENDING_QUESTIONS,
  reducePendingQuestions,
  type PendingQuestion,
  type QuestionDraft,
} from "./pending-questions.js";
import { CommandRegistry } from "../cli/commands/registry.js";
import type { PreparedCommand, RestoredChatEntry } from "../cli/commands/registry.js";
import { QueryGuard } from "./query-guard.js";
import { AgentDock, getVisibleAgents, MAX_VISIBLE } from "./components/AgentDock.js";
import { asyncAgentRegistry } from "@cjhyy/code-shell-core/internal";
import { useAgentRegistrySnapshot } from "./hooks/useAgentRegistrySnapshot.js";
import { coreCommands } from "../cli/commands/builtin/core-commands.js";
import { gitCommands } from "../cli/commands/builtin/git-commands.js";
import { permissionsCommand } from "../cli/commands/builtin/permissions-command.js";
import { featuresCommand } from "../cli/commands/builtin/features-command.js";
import { utilityCommands } from "../cli/commands/builtin/utility-commands.js";
import { advancedCommands } from "../cli/commands/builtin/advanced-commands.js";
import { extraCommands } from "../cli/commands/builtin/extra-commands.js";
import { moreCommands } from "../cli/commands/builtin/more-commands.js";
import { goalCommand } from "../cli/commands/builtin/goal-command.js";
import { imageCommand } from "../cli/commands/builtin/image-command.js";
import { loopCommand } from "../cli/commands/builtin/loop-command.js";
import { buildPluginSlashCommands } from "../cli/commands/builtin/plugin-commands-registration.js";
import { confirmedModel } from "../cli/commands/confirmed-model.js";
import { newTerminalSessionId } from "../cli/commands/terminal-sessions.js";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { TaskInfo } from "@cjhyy/code-shell-core/internal";
import { chatStore, createEntry, type ChatEntry } from "./store.js";
import { StreamAttempt } from "./stream-attempt.js";
import { nextPermissionMode, usePermissionMode } from "./permission-mode.js";
import { formatDuration, formatTokens } from "@cjhyy/code-shell-core/internal";
import { removeFromHistory } from "./input-history.js";
import { logger } from "@cjhyy/code-shell-core";
import { recordUIEvent } from "@cjhyy/code-shell-core/internal";
import {
  recordAppRender,
  recordStreamEvent,
  startAllPerfProbes,
  stopAllPerfProbes,
} from "./perf-probes.js";
import {
  ModeIndicator,
  applyPendingToolArgs,
  canExecuteCommandWhileRunning,
  classifyError,
  compactBoundaryText,
  dispatchSlashCommandSafely,
  findLastIndex,
  formatCommandError,
  friendlyError,
  friendlyReason,
  goalEventMatchesActive,
  goalUpdateResponseIsFresh,
  renderEntry,
  shouldAppendThinkingDeltaToMainFeed,
  shouldApplyGoalUpdateEvent,
  shouldSuppressCancelledMainStreamEvent,
  shouldTraceStreamEvent,
  streamDiagnosticsEnabled,
} from "./app-helpers.js";

export {
  canExecuteCommandWhileRunning,
  dispatchSlashCommandSafely,
  goalEventMatchesActive,
  goalUpdateResponseIsFresh,
  renderEntry,
  shouldAppendThinkingDeltaToMainFeed,
  shouldSuppressCancelledMainStreamEvent,
} from "./app-helpers.js";

// UI-scoped child logger — system-log lines route to ui-ink-*.log so engine
// traces aren't drowned by 200ms spinner ticks and per-stream-event logs.
// Per-session UI events go through recordUIEvent (writes to ui.jsonl + the
// unified engine.jsonl) so display bugs can be aligned with LLM responses
// by sid.
const uiLog = logger.child({ cat: "ui" });
const STREAM_DIAG_ON = streamDiagnosticsEnabled();

// ─── Global command registry ────────────────────────────────────

const commandRegistry = new CommandRegistry();
commandRegistry.registerAll(coreCommands);
commandRegistry.registerAll(gitCommands);
commandRegistry.register(permissionsCommand);
commandRegistry.register(featuresCommand);
commandRegistry.registerAll(utilityCommands);
commandRegistry.registerAll(advancedCommands);
commandRegistry.registerAll(extraCommands);
commandRegistry.registerAll(moreCommands);
commandRegistry.register(imageCommand);
commandRegistry.register(goalCommand);
commandRegistry.register(loopCommand);
commandRegistry.registerAll(buildPluginSlashCommands());

// ChatEntry types and createEntry() are in ./store.ts
const entry = createEntry;

// ─── Props ───────────────────────────────────────────────────────

interface AppProps {
  client: LocalSession;
  model: string;
  effort: string;
  maxTurns: number;
  cwd: string;
  initialCwd?: string;
  maxContextTokens: number;
  sessionId?: string;
  /** `sessionId` names an earlier conversation. */
  resumed?: boolean;
  /** Pre-fill the input box without submitting (--prefill flag). */
  prefill?: string;
  /** Optional lifecycle guard injection for focused UI tests. */
  queryGuard?: QueryGuard;
}

export function App({
  client,
  model: initialModel,
  effort,
  maxTurns,
  cwd: launchCwd,
  initialCwd,
  maxContextTokens,
  sessionId: initialSessionId,
  resumed,
  prefill,
  queryGuard: providedQueryGuard,
}: AppProps) {
  // Perf probe: count every App body invocation. Pairs with the 1s
  // aggregator in perf-probes.ts to expose re-render storms.
  recordAppRender();

  const { exit } = useApp();
  // Fullscreen toggle — driven by /fullscreen at runtime. Initial value from
  // CODESHELL_FULLSCREEN env. Provided to subtree via FullscreenModeContext.
  const [fullscreen, setFullscreenState] = useState<boolean>(INITIAL_FULLSCREEN_MODE);
  const fullscreenModeValue = useMemo(
    () => ({
      fullscreen,
      setFullscreen: (next: boolean) => setFullscreenState(next),
      toggleFullscreen: () => setFullscreenState((p) => !p),
    }),
    [fullscreen],
  );
  const [vimEnabled, setVimEnabled] = useState(false);
  const [input, setInput] = useState(prefill ?? "");
  const [cwd, setCwd] = useState(initialCwd ?? launchCwd);
  const [sessionId, setSessionIdState] = useState(initialSessionId);
  // Unsubmitted input may include local slash commands. Keep stopped drafts
  // with their original conversation until an explicit resume or discard.
  type Draft = { value: string; historyId?: string };
  const [{ queuedInputs, heldDrafts }, setDrafts] = useState(() => ({
    queuedInputs: [] as Draft[],
    heldDrafts: new Map<string, Draft[]>(),
  }));
  const switchingRef = useRef(false);
  const [switching, setSwitching] = useState(false);
  const setQueuedInputs = useCallback((update: (current: Draft[]) => Draft[]) => {
    setDrafts((prev) => ({ ...prev, queuedInputs: update(prev.queuedInputs) }));
  }, []);
  const [tasks, setTasks] = useState<TaskInfo[]>([]);
  // TodoWrite replaces a complete snapshot. Keep child snapshots local to
  // this App/session, independently of the main list and its hide timer.
  const [agentTasks, setAgentTasks] = useState<Map<string, TaskInfo[]>>(() => new Map());
  const clearTaskSnapshots = useCallback(() => {
    setTasks([]);
    setAgentTasks(new Map());
  }, []);
  const tasksTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (
      tasks.length > 0 &&
      tasks.every((t) => t.status === "completed" || t.status === "stopped")
    ) {
      tasksTimerRef.current = setTimeout(() => setTasks([]), 3000);
    }
    return () => {
      if (tasksTimerRef.current) clearTimeout(tasksTimerRef.current);
    };
  }, [tasks]);

  const queryGuard = useRef(providedQueryGuard ?? new QueryGuard()).current;
  const isQueryActive = useSyncExternalStore(queryGuard.subscribe, queryGuard.getSnapshot);
  const hasRunningBgAgents = useSyncExternalStore(
    asyncAgentRegistry.subscribe,
    () => !!sessionId && asyncAgentRegistry.hasRunningForSession(sessionId),
  );
  const isRunning = isQueryActive || hasRunningBgAgents;

  type ViewMode = { kind: "main" } | { kind: "agent"; agentId: string };
  const [viewMode, setViewMode] = useState<ViewMode>({ kind: "main" });
  const [dockFocusIdx, setDockFocusIdx] = useState<number | null>(null);

  // Sub-agent tokens touch the registry once each; only row changes (status,
  // fade, name…) re-render App, plus throttled transcript updates while a
  // sub-agent transcript is the visible view.
  const allAgents = useAgentRegistrySnapshot(viewMode.kind === "agent");
  const agentsSnapshot = useMemo(
    () => allAgents.filter((agent) => sessionId && agent.sessionId === sessionId),
    [allAgents, sessionId],
  );
  // The registry mutates its transcript array in place. Freeze list membership
  // for each delivered snapshot so memoized selection and the tail stay in sync.
  const agentEntries = useMemo(() => {
    if (viewMode.kind !== "agent") return undefined;
    const agent = agentsSnapshot.find((item) => item.agentId === viewMode.agentId);
    return (agent?.transcript?.slice() ?? []) as ChatEntry[];
  }, [agentsSnapshot, viewMode]);
  const entryCount = useVisibleEntryCount(agentEntries);
  useEffect(() => {
    if (viewMode.kind !== "agent") return;
    const entry = agentsSnapshot.find((a) => a.agentId === viewMode.agentId);
    if (!entry || entry.status !== "running") {
      setViewMode({ kind: "main" });
    }
  }, [agentsSnapshot, viewMode]);

  // Switching viewMode swaps the entries array wholesale (main chat ↔ a
  // sub-agent transcript). In flow mode log-update's shrinking path only
  // erases within the viewport via eraseLines — if the prior view rendered
  // more rows than the new view, the trailing rows (the "extra tail") stay
  // on screen as residue. Force a viewport clear at the boundary so the
  // new view starts on a blank viewport and naturally lays out from the
  // top. Scrollback is preserved so the user can still scroll up to see
  // earlier history of this or the prior view.
  //
  // Skip the initial mount: there's nothing rendered yet to clear.
  const viewKey = viewMode.kind === "main" ? "main" : `agent:${viewMode.agentId}`;
  const viewKeyMountedRef = useRef(false);
  useEffect(() => {
    if (!viewKeyMountedRef.current) {
      viewKeyMountedRef.current = true;
      return;
    }
    forceRedraw();
  }, [viewKey]);

  // Clamp dockFocusIdx whenever the visible dock shrinks (an agent finishes
  // and its fade window expires, or the list empties entirely). maxIdx is
  // INCLUSIVE: index 0 is the main row (always valid when len > 0), and
  // 1..min(MAX_VISIBLE, len) are agent rows.
  useEffect(() => {
    if (dockFocusIdx === null) return;
    const len = getVisibleAgents(agentsSnapshot, Date.now()).length;
    if (len === 0) {
      setDockFocusIdx(null);
      return;
    }
    const maxIdx = Math.min(MAX_VISIBLE, len);
    if (dockFocusIdx > maxIdx) setDockFocusIdx(maxIdx);
  }, [agentsSnapshot, dockFocusIdx]);

  const [newSessionId, setNewSessionId] = useState(resumed ? undefined : initialSessionId);
  // Mirror of sessionId for synchronous reads inside event handlers.
  // recordUIEvent needs the current sid every time it fires, but
  // handleStreamEvent is memoized without sessionId in its deps; reading from
  // a ref avoids re-creating the handler on every session change.
  const sidRef = useRef<string | undefined>(initialSessionId);
  const { voiceInput, revision: dictationRevision } = useVoiceInput(
    cwd,
    sessionId,
    sidRef,
    setInput,
  );
  const pendingContextRef = useRef<string | null>(null);
  // Image attachments staged by the `/image` command, drained on next
  // submitToEngine. See `cli/commands/builtin/image-command.ts`.
  const pendingImagesRef = useRef<string[]>([]);
  const setSessionId = useCallback(
    (next: string, selected = false) => {
      // The first authoritative id belongs to the already-rendered run.
      // Actual session switches discard every old todo snapshot before new
      // stream envelopes can arrive, including those using the same agent id.
      if ((selected || sidRef.current !== undefined) && sidRef.current !== next) {
        // A staged plugin prompt or image belongs to the previous conversation.
        pendingContextRef.current = null;
        pendingImagesRef.current = [];
        clearTaskSnapshots();
        setViewMode({ kind: "main" });
        setDockFocusIdx(null);
        setContextTokens(0);
      }
      if (sidRef.current === undefined) {
        setDrafts((current) => {
          const first = current.heldDrafts.get("");
          if (!first) return current;
          const drafts = new Map(current.heldDrafts);
          drafts.delete("");
          return { ...current, heldDrafts: drafts.set(next, first) };
        });
      }
      sidRef.current = next;
      setSessionIdState(next);
    },
    [clearTaskSnapshots],
  );
  const [model, setModel] = useState(initialModel);
  const [activeMaxContextTokens, setActiveMaxContextTokens] = useState(maxContextTokens);
  // Best-effort mirror of the session's active goal objective for /goal status.
  // Set when /goal submits one, cleared on /goal clear or a goal_progress(met).
  const activeGoalRef = useRef<string | null>(null);
  const activeGoalIdRef = useRef<string | null>(null);
  const activeGoalRevisionRef = useRef<number | null>(null);
  const activeGoalPausedRef = useRef(false);
  const activeGoalLegacyRef = useRef(false);
  const activeGoalSessionIdRef = useRef<string | null>(initialSessionId ?? null);
  // Invalidates a slower goalGet hydrate whenever a stream/local control has
  // already supplied newer state for the same session.
  const goalMirrorEpochRef = useRef(0);

  useEffect(() => {
    const hydrateSessionId = sessionId;
    const epoch = ++goalMirrorEpochRef.current;
    if (!hydrateSessionId) {
      activeGoalRef.current = null;
      activeGoalIdRef.current = null;
      activeGoalRevisionRef.current = null;
      activeGoalPausedRef.current = false;
      activeGoalLegacyRef.current = false;
      activeGoalSessionIdRef.current = null;
      return;
    }
    if (activeGoalSessionIdRef.current !== hydrateSessionId) {
      activeGoalRef.current = null;
      activeGoalIdRef.current = null;
      activeGoalRevisionRef.current = null;
      activeGoalPausedRef.current = false;
      activeGoalLegacyRef.current = false;
      activeGoalSessionIdRef.current = hydrateSessionId;
    }
    void client
      .goalGetState(hydrateSessionId)
      .then((goal) => {
        if (
          goalMirrorEpochRef.current !== epoch ||
          sidRef.current !== hydrateSessionId ||
          activeGoalSessionIdRef.current !== hydrateSessionId
        ) {
          return;
        }
        activeGoalRef.current = goal?.objective ?? null;
        activeGoalIdRef.current = goal?.goalId ?? null;
        activeGoalRevisionRef.current = goal?.revision ?? null;
        activeGoalPausedRef.current = goal?.paused === true;
        activeGoalLegacyRef.current =
          !!goal && (goal.goalId === undefined || goal.revision === undefined);
      })
      .catch((error) => {
        uiLog.warn("goal hydrate failed", {
          sessionId: hydrateSessionId,
          error: formatCommandError(error),
        });
      });
  }, [client, sessionId]);
  const [showBanner, setShowBanner] = useState(true);
  const { summary: sessionUsage, refresh: refreshUsage } = useSessionUsage(
    client,
    sessionId,
    sidRef,
  );
  const totalTokens = sessionUsage?.totalTokens ?? 0;
  const totalCost = sessionUsage ? formatUsageCost(sessionUsage) : undefined;
  const [contextTokens, setContextTokens] = useState(0);
  const [currentEffort, setCurrentEffort] = useState(effort);
  /** The model answering the turn on screen, as the engine recorded it. */
  const [answering, setAnswering] = useState<TurnModel>();
  const answeringRef = useRef<TurnModel | undefined>(undefined);
  /** The web pages this turn and its sub-agents have used so far. */
  const sourcesRef = useRef<WebSource[]>([]);
  const noteAnswering = useCallback((next?: TurnModel) => {
    answeringRef.current = next;
    setAnswering(next);
  }, []);
  /** Below the answer: how many pages, then each by number. */
  const listSources = useCallback(() => {
    const rows = sourceRows(sourcesRef.current);
    sourcesRef.current = [];
    if (!rows.length) return;
    const lines = rows.map(({ title, site, url }, index) =>
      [`${index + 1}.`, title === site ? "" : `${title} ·`, url].filter(Boolean).join(" "),
    );
    const text = [`Sources ${rows.length}`, ...lines].join("\n");
    chatStore.update((prev) => [...prev, entry({ type: "system", subtype: "sources", text })]);
  }, []);
  const { mode: permMode, change: changePermissionMode } = usePermissionMode(client, sessionId);
  const [pendingQuestions, dispatchQuestion] = useReducer(
    reducePendingQuestions,
    INITIAL_PENDING_QUESTIONS,
  );
  const activePrompt = activeQuestion(pendingQuestions);
  const pendingQuestion = activePrompt?.permission ? null : activePrompt;
  const deferredQuestionCount = pendingQuestions.questions.filter(
    (question) => question.asynchronous,
  ).length;
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [modelEntries, setModelEntries] = useState<ModelEntry[] | null>(null);
  const [picker, setPicker] = useState<{
    entries: SessionPickerEntry[];
    finish: (id?: string) => void;
  } | null>(null);
  const sessionEntries = picker?.entries ?? null;
  const [modelManager, setModelManager] = useState<ModelManagerState | null>(null);
  // Whether the unified ProviderModelFlow is on top of the ModelManager.
  // The flow re-fetches the manager state on finish so the list updates
  // without closing the manager.
  const [wizard, setWizard] = useState<"flow" | null>(null);

  // Track live streamed token count in a ref — no App-level re-render per tick.
  // Provider emits tokens per text delta (real cl100k_base count, not chars/4).
  // StatusLine reads this ref directly via its own internal interval.
  const streamingTokensRef = useRef(0);
  const runStartRef = useRunStart(isQueryActive, hasRunningBgAgents);
  const [streamMode, setStreamMode] = useState<"responding" | "tool-use" | "thinking">("thinking");
  const [thinkingContent, setThinkingContent] = useState<string | null>(null);
  // Optimistic-cancel guard — set true on ESC so the in-flight `await
  // client.run()` resolution (which can arrive 1–7s later, after the LLM
  // SDK tears down its socket) does NOT push a duplicate "aborted" /
  // turn-duration / status entry into chat. Cleared at the top of each new
  // submit.
  const cancelledRef = useRef(false);
  /** Monotonic cancellation fence captured independently by each local run. */
  const cancellationEpochRef = useRef(0);
  /** Local Run whose transport response has not been parsed yet. */
  const localRunRef = useRef<{
    token: number;
    controller: AbortController;
    historyId?: string;
  } | null>(null);
  /** Cancelled local requests whose late stream may still precede their response. */
  const cancelledLocalRunTokensRef = useRef(new Set<number>());
  /** External run cancelled optimistically but not yet at its turn_complete boundary. */
  const cancelledExternalRunPendingRef = useRef(false);

  // P1.6: Transcript mode — toggle between prompt and read-only transcript view
  const [screen, setScreen] = useState<"prompt" | "transcript">("prompt");
  // Wait until the current modal, dock or transcript releases the keyboard.
  const pendingApproval =
    activePrompt?.permission &&
    screen === "prompt" &&
    dockFocusIdx === null &&
    !showOnboarding &&
    !modelEntries &&
    !modelManager &&
    !sessionEntries
      ? activePrompt
      : null;
  // P1.8: Message selector cursor
  const [cursorIdx, setCursorIdx] = useState<number | null>(null);

  // Session persistence is owned by the server-side Engine; the client only
  // tracks `sessionId` for display and for re-passing on subsequent runs.

  // Unseen message divider tracking
  const {
    dividerIndex,
    showPill,
    unseenCount,
    onScrollAway,
    onScrollToBottom: clearUnseen,
  } = useUnseenDivider(entryCount);
  // Imperative handle on VirtualMessageList so we can scroll the list to
  // the bottom when the user dismisses the "N new messages" pill or
  // submits a new turn.
  const listRef = useRef<VirtualMessageListHandle | null>(null);
  const onScrollToBottom = useCallback(() => {
    clearUnseen();
    listRef.current?.scrollToBottom();
  }, [clearUnseen]);

  useEffect(() => {
    uiLog.info("debug.app.isRunning_change", {
      isRunning,
      isQueryActive,
      hasRunningBgAgents,
      runStartRef: runStartRef.current,
    });
  }, [isRunning, isQueryActive, hasRunningBgAgents]);

  // Flicker investigation: log every change to the two sources of isRunning
  // independently, so we can tell whether a phantom "running" state is the
  // query path or a stuck background agent.
  useEffect(() => {
    uiLog.info("flicker.isQueryActive_change", { isQueryActive });
  }, [isQueryActive]);
  useEffect(() => {
    uiLog.info("flicker.hasRunningBgAgents_change", {
      hasRunningBgAgents,
      agents: agentsSnapshot.map((a) => ({
        id: a.agentId,
        name: a.name,
        status: a.status,
      })),
    });
  }, [hasRunningBgAgents, agentsSnapshot]);

  // Perf probes — mount once, kill on unmount.
  useEffect(() => {
    startAllPerfProbes();
    return () => stopAllPerfProbes();
  }, []);

  // ─── Wire client events ───────────────────────────────────────

  useEffect(() => {
    // Handle approval requests from the server
    const handleApproval: Parameters<LocalSession["onApprovalRequest"]>[0] = (
      requestId,
      request,
      meta,
    ) => {
      // __ask_user__ is a question, not a tool approval — routed to the
      // text-input prompt instead of the permission dialog. Optional
      // multiple-choice metadata travels along in the request args.
      if (request.toolName === "__ask_user__") {
        const args = request.args ?? {};
        const rawOptions = (args as { options?: unknown }).options;
        const options =
          Array.isArray(rawOptions) &&
          rawOptions.every(
            (o) =>
              typeof o === "object" &&
              o !== null &&
              typeof (o as { label?: unknown }).label === "string" &&
              typeof (o as { description?: unknown }).description === "string",
          )
            ? (rawOptions as { label: string; description: string; recommended?: boolean }[])
            : undefined;
        dispatchQuestion({
          type: "receive",
          question: {
            requestId,
            sessionId: meta?.sessionId,
            question: request.description,
            header:
              typeof (args as { header?: unknown }).header === "string"
                ? (args as { header: string }).header
                : undefined,
            options,
            multiSelect: (args as { multiSelect?: unknown }).multiSelect === true,
            asynchronous: (args as { asynchronous?: unknown }).asynchronous === true,
            expiresAt: meta?.expiresAt,
            keepWaitable: (args as { keepWaitable?: unknown }).keepWaitable === true,
            skippable: (args as { skippable?: unknown }).skippable === true,
          },
        });
        return;
      }

      dispatchQuestion({
        type: "receive",
        question: {
          requestId,
          sessionId: meta?.sessionId,
          question: request.description,
          permission: request,
        },
      });
    };

    const handleResolved: Parameters<LocalSession["onApprovalResolved"]>[0] = (event) => {
      dispatchQuestion({ type: "resolve", requestId: event.requestId, sessionId: event.sessionId });
    };
    client.onApprovalRequest(handleApproval);
    client.onApprovalResolved(handleResolved);
    return () => {
      client.offApprovalRequest(handleApproval);
      client.offApprovalResolved(handleResolved);
    };
  }, [client]);

  // ─── Text delta buffering ──────────────────────────────────────
  const textBufferRef = useRef<Map<string | undefined, string>>(new Map());
  // Latest tool_use_args_delta args per toolCallId, flushed with the text
  // buffer — large Write/Edit calls stream args at up to ~125 events/s.
  const toolArgsBufferRef = useRef<Map<string, Record<string, unknown>>>(new Map());
  const streamAttemptRef = useRef(new StreamAttempt());
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Throttle ref for "we dropped a sub-agent text_delta" log so it doesn't
  // drown the bucket at 30/s. One sampled log per second is enough to see
  // whether the deltas during a perceived stall are main or sub-agent.
  const subAgentDeltaSampleRef = useRef<number>(0);
  // Thinking delta buffer — same shape as textBuffer. Without this, every
  // thinking token (50–200/s on some providers) triggered a synchronous
  // setThinkingContent → App re-render → spinner subtree re-commit. The
  // memoized SpinnerWithVerb couldn't help because its comparator on
  // truncateThinking() flipped on most tokens. Coalesce to 50 ms so the
  // spinner Box only re-renders ~20×/s regardless of token rate.
  const thinkingBufferRef = useRef<string>("");
  const thinkingFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushThinkingBuffer = useCallback(() => {
    thinkingFlushTimerRef.current = null;
    if (thinkingBufferRef.current.length === 0) return;
    const pending = thinkingBufferRef.current;
    thinkingBufferRef.current = "";
    setThinkingContent((prev) => (prev ?? "") + pending);
  }, []);
  /** Drop any pending thinking buffer + timer. Pair with setThinkingContent(null). */
  const clearThinkingBuffer = useCallback(() => {
    thinkingBufferRef.current = "";
    if (thinkingFlushTimerRef.current) {
      clearTimeout(thinkingFlushTimerRef.current);
      thinkingFlushTimerRef.current = null;
    }
  }, []);

  // Diagnostic: previous flush completion time. Records the gap between
  // flushes so a stuck stream (text_delta arrives but the chatStore never
  // updates) shows up as a long flushGap in the log. Lets us distinguish
  // "model paused" (text_delta gap) from "UI froze" (text_delta keeps
  // coming, but flush gap is long).
  const lastFlushAtRef = useRef<number>(0);
  // Wall-clock when the most recent setTimeout(flushTextBuffer, 50) was
  // scheduled. flush handler reads this and reports `timerDelayOverSchedule_ms`
  // = (actualFireTime - scheduleTime - 50). If that's >> 0 the event loop
  // was blocked between scheduling and firing — typically by markdown
  // parse running in a parent commit phase.
  const flushScheduledAtRef = useRef<number>(0);
  // Cumulative wall time spent inside chatStore.update's fn (the synchronous
  // entries-array rebuild). Lets us see if the slowdown is in fn, in
  // notify(), or somewhere else (React reconcile / Ink render).
  const flushUpdateMsRef = useRef<number>(0);

  const flushTextBuffer = useCallback(() => {
    const flushEnter = Date.now();
    flushTimerRef.current = null;
    const buf = textBufferRef.current;
    const argsBuf = toolArgsBufferRef.current;
    if (buf.size === 0 && argsBuf.size === 0) {
      flushScheduledAtRef.current = 0;
      return;
    }

    const pending = new Map(buf);
    buf.clear();
    const pendingArgs = new Map(argsBuf);
    argsBuf.clear();

    const gap =
      STREAM_DIAG_ON && lastFlushAtRef.current !== 0 ? flushEnter - lastFlushAtRef.current : 0;
    const scheduledAt = flushScheduledAtRef.current;
    const timerDelay =
      STREAM_DIAG_ON && scheduledAt !== 0
        ? flushEnter - scheduledAt - 50 // 50 = setTimeout target
        : 0;
    flushScheduledAtRef.current = 0;
    lastFlushAtRef.current = flushEnter;
    let pendingChars = 0;
    if (STREAM_DIAG_ON) {
      for (const v of pending.values()) pendingChars += v.length;
    }

    const updateStart = STREAM_DIAG_ON ? performance.now() : 0;

    chatStore.update((prev) => {
      let next = prev;
      for (const [agentId, deltaText] of pending) {
        const lastIdx = findLastIndex(
          next,
          (e) => e.type === "assistant_text" && e.streaming && e.agentId === agentId,
        );
        if (lastIdx >= 0) {
          const last = next[lastIdx] as ChatEntry & { type: "assistant_text" };
          next = [...next];
          next[lastIdx] = { ...last, text: last.text + deltaText };
        } else {
          next = [
            ...next.filter((e) => !(e.type === "thinking" && e.agentId === agentId)),
            entry({ type: "assistant_text", text: deltaText, streaming: true, agentId }),
          ];
        }
      }
      return pendingArgs.size > 0 ? applyPendingToolArgs(next, pendingArgs) : next;
    });
    flushUpdateMsRef.current = STREAM_DIAG_ON ? performance.now() - updateStart : 0;

    if (STREAM_DIAG_ON) {
      uiLog.info("debug.ui.flush", {
        agents: Array.from(pending.keys()).map((k) => k ?? "(main)"),
        chars: pendingChars,
        gapSinceLastFlush_ms: gap,
        timerDelayOverSchedule_ms: Math.max(0, timerDelay),
        chatStoreUpdate_ms: Math.round(flushUpdateMsRef.current * 10) / 10,
      });
    }
  }, []);

  /** Commit the shared stream presentation state at a top-level turn boundary. */
  const finalizeStreamPresentation = useCallback(() => {
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    flushTextBuffer();
    chatStore.update((prev) =>
      prev
        .filter((e) => e.type !== "thinking" && e.type !== "tool_running")
        .map((e) => (e.type === "assistant_text" && e.streaming ? { ...e, streaming: false } : e)),
    );
    setStreamMode("thinking");
    setThinkingContent(null);
    clearThinkingBuffer();
  }, [clearThinkingBuffer, flushTextBuffer]);

  useEffect(() => {
    return () => {
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
      if (thinkingFlushTimerRef.current) clearTimeout(thinkingFlushTimerRef.current);
    };
  }, []);

  // ─── Stream event handler (wired to client) ───────────────────

  const handleStreamEvent = useCallback(
    (event: StreamEvent, sourceSessionId?: string) => {
      const agentId = (event as any).agentId as string | undefined;
      recordStreamEvent(event.type, agentId);
      if (shouldSuppressCancelledMainStreamEvent(cancelledRef.current, event)) return;
      // session_started carries the authoritative sid; use it directly so the
      // record lands in the correct dir even before sidRef has caught up.
      const eventSid = event.type === "session_started" ? event.sessionId : sidRef.current;
      if (shouldTraceStreamEvent(event.type)) {
        uiLog.debug("debug.stream.event", { type: event.type, agentId });
        recordUIEvent(eventSid, "ui.stream_event", { type: event.type, agentId });
      }

      switch (event.type) {
        case "session_started":
          if (agentId !== undefined) break;
          // Server tells us the authoritative sid up-front so /sid works
          // mid-turn. setSessionId at run-completion (line ~672) still runs
          // but is now redundant for the first run; resumed runs already
          // had the sid from initialSessionId.
          setSessionId(event.sessionId);
          noteAnswering();
          sourcesRef.current = [];
          // Goal Resume and background wakeups are server-driven turns rather
          // than client.run promises. Reflect them in the same guard so input,
          // Steer routing and ESC cancel semantics stay identical.
          // A pending local Run owns its own session_started even if ESC already
          // released the UI guard. Its exact response clears this ref before a
          // queued external session_started can be parsed.
          if (localRunRef.current === null && queryGuard.startExternal() !== null) {
            cancelledRef.current = false;
          }
          // Engine only sends promptTokens > 0 on the first turn of a sid
          // (cold start / cross-process resume). On subsequent turns it sends
          // 0 to avoid clobbering the accurate value we already have from the
          // previous turn's usage_update.
          if (event.promptTokens > 0) {
            uiLog.info("debug.ctx.set", { from: "session_started", value: event.promptTokens });
            recordUIEvent(event.sessionId, "ui.ctx.set", {
              from: "session_started",
              value: event.promptTokens,
            });
            setContextTokens(event.promptTokens);
          }
          break;

        case "turn_complete":
          if (agentId === undefined) streamAttemptRef.current.clear();
          if (agentId === undefined && queryGuard.endExternal()) {
            finalizeStreamPresentation();
            // No local Run adds the closing line of a turn the Host started.
            const text = turnModelLabel(answeringRef.current);
            if (text)
              chatStore.update((prev) => [
                ...prev,
                entry({ type: "system", subtype: "turn_duration", text }),
              ]);
            listSources();
          }
          if (agentId === undefined && event.reason === "completed" && event.outcome?.modelStop) {
            const text =
              event.outcome.modelStop === "filtered"
                ? "The provider filtered this reply."
                : "The model declined this request.";
            flushTextBuffer();
            chatStore.update((prev) => [...prev, entry({ type: "system", subtype: "info", text })]);
          }
          if (agentId === undefined && cancelledExternalRunPendingRef.current) {
            cancelledExternalRunPendingRef.current = false;
            if (cancelledLocalRunTokensRef.current.size === 0) cancelledRef.current = false;
          }
          break;

        case "turn_model":
          if (agentId === undefined)
            noteAnswering({ id: event.id, name: event.name, effort: event.effort });
          break;

        case "stream_request_start":
          // Sub-agent stream events surface via AgentDock + agent_start/end
          // markers; don't add per-sub-agent thinking rows to the main feed.
          if (agentId !== undefined) break;
          if (flushTimerRef.current) {
            clearTimeout(flushTimerRef.current);
            flushTimerRef.current = null;
          }
          flushTextBuffer();
          streamAttemptRef.current.begin(event.messageId, chatStore.getEntries());
          setStreamMode("thinking");
          setThinkingContent(null);
          clearThinkingBuffer();
          // Reset the spinner's "alive" counter at the top of each LLM call.
          // Tracks output of the current call only; ctx size is the bar's job.
          streamingTokensRef.current = 0;
          chatStore.update((prev) => {
            const filtered = prev
              .filter((e) => !(e.type === "thinking" && e.agentId === agentId))
              .map((e) =>
                e.type === "assistant_text" && e.streaming && e.agentId === agentId
                  ? { ...e, streaming: false }
                  : e,
              );
            return [...filtered, entry({ type: "thinking", agentId })];
          });
          break;

        case "tombstone": {
          if (agentId !== undefined) break;
          const attempt = streamAttemptRef.current;
          const remaining = attempt.revoke(event.messageId, chatStore.getEntries());
          if (!remaining) {
            toolArgsBufferRef.current.delete(event.messageId);
            chatStore.update((prev) => attempt.revokeTool(event.messageId, prev));
            break;
          }
          textBufferRef.current.delete(undefined);
          toolArgsBufferRef.current.clear();
          if (flushTimerRef.current) {
            clearTimeout(flushTimerRef.current);
            flushTimerRef.current = null;
          }
          clearThinkingBuffer();
          setThinkingContent(null);
          chatStore.setEntries(remaining);
          setStreamMode("thinking");
          break;
        }

        case "thinking_delta":
          if (!shouldAppendThinkingDeltaToMainFeed(agentId)) break;
          thinkingBufferRef.current += event.text;
          if (!thinkingFlushTimerRef.current) {
            thinkingFlushTimerRef.current = setTimeout(flushThinkingBuffer, 50);
          }
          break;

        case "text_delta": {
          // Same rationale as stream_request_start: sub-agent assistant text
          // is for the dock / detail view, not the main feed. We log every
          // delta we DROP (agentId != undefined) so a user's "main agent
          // is stuck" report can be verified against agentId — if the log
          // shows only sub-agent drops during the freeze, the main feed
          // is correctly idle (sub-agent is doing the work). If main-agent
          // deltas are present but flush gap is large, it's a real
          // pipeline stall.
          if (agentId !== undefined) {
            // Sample at most once per second to keep the log readable.
            const last = subAgentDeltaSampleRef.current ?? 0;
            const now = Date.now();
            if (now - last > 1000) {
              subAgentDeltaSampleRef.current = now;
              uiLog.debug("debug.ui.text_delta_dropped", { agentId });
            }
            break;
          }
          setStreamMode("responding");
          const existing = textBufferRef.current.get(agentId) ?? "";
          textBufferRef.current.set(agentId, existing + event.text);
          streamingTokensRef.current += event.tokens ?? 0;
          if (!flushTimerRef.current) {
            flushScheduledAtRef.current = Date.now();
            flushTimerRef.current = setTimeout(flushTextBuffer, 50);
            // Flicker probe: count text-delta arrivals into the flush window
            // so we can spot whether a runaway stream is jamming the
            // renderer with high-rate setStates. Opt-in only: this path is
            // hot during normal streaming.
            if (STREAM_DIAG_ON) {
              uiLog.info("flicker.text_delta_arrival", {
                cat: "flicker",
                chunkLen: event.text.length,
                tokens: event.tokens ?? 0,
              });
            }
          }
          break;
        }

        case "tool_use_start": {
          setStreamMode("tool-use");
          if (flushTimerRef.current) {
            clearTimeout(flushTimerRef.current);
            flushTimerRef.current = null;
          }
          flushTextBuffer();

          // Hide sub-agent tool calls from the conversation feed — the
          // user only wants to see what the *main* agent is doing plus
          // task statuses, not every Read/Grep a child fires off. The
          // sub-agent's text output and the task panel still surface.
          if (agentId !== undefined) break;

          const tc = event.toolCall;
          chatStore.update((prev) => {
            const updated = prev
              .map((e) =>
                e.type === "assistant_text" && e.streaming && e.agentId === agentId
                  ? { ...e, streaming: false }
                  : e,
              )
              .filter(
                (e) =>
                  !(e.type === "thinking" && e.agentId === agentId) &&
                  !(e.type === "tool_running" && e.agentId === agentId && e.toolCallId === tc.id),
              );
            return [
              ...updated,
              entry({
                type: "tool_start",
                toolName: tc.toolName,
                args: tc.args,
                toolCallId: tc.id,
                agentId,
              }),
              entry({ type: "tool_running", toolName: tc.toolName, toolCallId: tc.id, agentId }),
            ];
          });
          break;
        }

        case "tool_use_args_delta": {
          if (agentId !== undefined) break;
          // Each delta carries the full args so far: keep only the latest per
          // call and let the 50 ms text flush apply it (applyPendingToolArgs).
          toolArgsBufferRef.current.set(event.toolCallId, event.args);
          if (!flushTimerRef.current) {
            flushScheduledAtRef.current = Date.now();
            flushTimerRef.current = setTimeout(flushTextBuffer, 50);
          }
          break;
        }

        case "tool_execution_settled": {
          if (agentId !== undefined) break;
          chatStore.update((prev) =>
            prev.filter(
              (entry) =>
                !(
                  entry.type === "tool_running" &&
                  entry.agentId === agentId &&
                  entry.toolCallId === event.toolCallId
                ),
            ),
          );
          break;
        }

        case "tool_result": {
          const r = event.result;
          if (r.sources && !r.isError)
            sourcesRef.current = mergeSources(sourcesRef.current, r.sources);

          // See note in tool_use_start: hide sub-agent tool I/O.
          if (agentId !== undefined) break;

          chatStore.update((prev) => {
            const filtered = prev.filter(
              (e) => !(e.type === "tool_running" && e.agentId === agentId && e.toolCallId === r.id),
            );
            return [
              ...filtered,
              entry({
                type: "tool_result",
                toolName: r.toolName,
                result: r.result,
                error: r.error,
                agentId,
              }),
            ];
          });
          break;
        }

        case "agent_start": {
          const ev = event as Extract<StreamEvent, { type: "agent_start" }>;
          chatStore.update((prev) => [
            ...prev,
            entry({
              type: "agent_start",
              agentId: ev.agentId,
              name: ev.name,
              description: ev.description,
              agentType: ev.agentType,
            }),
          ]);
          break;
        }

        case "agent_end": {
          const ev = event as Extract<StreamEvent, { type: "agent_end" }>;
          chatStore.update((prev) => {
            const filtered = prev.filter(
              (e) =>
                !(
                  (e as any).agentId === ev.agentId &&
                  (e.type === "thinking" || e.type === "tool_running")
                ),
            );
            return [
              ...filtered,
              entry({
                type: "agent_end",
                agentId: ev.agentId,
                name: ev.name,
                description: ev.description,
                text: ev.text,
                error: ev.error,
                agentType: ev.agentType,
              }),
            ];
          });
          break;
        }

        case "task_update": {
          const taskAgentId = event.agentId;
          if (taskAgentId !== undefined) {
            setAgentTasks((prev) => {
              const next = new Map(prev);
              // Empty snapshots clear only this child (TodoWrite also emits
              // an empty list when every item has completed).
              if (event.tasks.length === 0) next.delete(taskAgentId);
              else next.set(taskAgentId, event.tasks);
              return next;
            });
          } else {
            setTasks(event.tasks);
          }
          break;
        }

        case "goal_set": {
          // Mirror the active goal for /goal status (objective also staged by
          // the /goal command; this catches goals set elsewhere too).
          const ev = event as Extract<StreamEvent, { type: "goal_set" }>;
          if (
            activeGoalIdRef.current === (ev.goalId ?? null) &&
            !shouldApplyGoalUpdateEvent(
              activeGoalIdRef.current,
              activeGoalRevisionRef.current,
              ev.goalId,
              ev.revision,
            )
          ) {
            break;
          }
          goalMirrorEpochRef.current += 1;
          activeGoalRef.current = ev.objective;
          activeGoalIdRef.current = ev.goalId ?? null;
          activeGoalRevisionRef.current = ev.revision ?? null;
          activeGoalPausedRef.current = ev.paused === true;
          activeGoalLegacyRef.current = ev.goalId === undefined || ev.revision === undefined;
          activeGoalSessionIdRef.current = sourceSessionId ?? sidRef.current ?? null;
          break;
        }

        case "goal_updated": {
          const ev = event as Extract<StreamEvent, { type: "goal_updated" }>;
          if (
            !shouldApplyGoalUpdateEvent(
              activeGoalIdRef.current,
              activeGoalRevisionRef.current,
              ev.goalId,
              ev.revision,
            )
          ) {
            break;
          }
          goalMirrorEpochRef.current += 1;
          activeGoalRef.current = ev.objective;
          activeGoalIdRef.current = ev.goalId ?? null;
          activeGoalRevisionRef.current = ev.revision ?? null;
          activeGoalPausedRef.current = ev.paused;
          activeGoalLegacyRef.current = ev.goalId === undefined || ev.revision === undefined;
          activeGoalSessionIdRef.current = sourceSessionId ?? sidRef.current ?? null;
          break;
        }

        case "goal_cleared": {
          const ev = event as Extract<StreamEvent, { type: "goal_cleared" }>;
          if (
            goalEventMatchesActive(
              activeGoalIdRef.current,
              activeGoalRevisionRef.current,
              ev.goalId,
              ev.revision,
            )
          ) {
            goalMirrorEpochRef.current += 1;
            activeGoalRef.current = null;
            activeGoalIdRef.current = null;
            activeGoalRevisionRef.current = null;
            activeGoalPausedRef.current = false;
            activeGoalLegacyRef.current = false;
          }
          break;
        }

        case "goal_progress": {
          // The goal is achieved (or gave up) — drop the status mirror.
          const ev = event as Extract<StreamEvent, { type: "goal_progress" }>;
          if (
            (ev.status === "met" || ev.status === "exhausted") &&
            goalEventMatchesActive(
              activeGoalIdRef.current,
              activeGoalRevisionRef.current,
              ev.goalId,
              ev.revision,
            )
          ) {
            goalMirrorEpochRef.current += 1;
            activeGoalRef.current = null;
            activeGoalIdRef.current = null;
            activeGoalRevisionRef.current = null;
            activeGoalPausedRef.current = false;
            activeGoalLegacyRef.current = false;
          }
          break;
        }

        case "context_compact": {
          const ev = event as Extract<StreamEvent, { type: "context_compact" }>;
          chatStore.update((prev) => [
            ...prev,
            entry({ type: "system", subtype: "compact_boundary", text: compactBoundaryText(ev) }),
          ]);
          // Reset the displayed base so the live ctx bar reflects the new (smaller) prompt.
          uiLog.info("debug.ctx.set", { from: "context_compact", value: ev.after });
          recordUIEvent(sidRef.current, "ui.ctx.set", { from: "context_compact", value: ev.after });
          setContextTokens(ev.after);
          break;
        }

        case "usage_update": {
          // Engine emits this after every messages-array mutation, so the
          // ctx bar always reflects the real (next-prompt) size — including
          // after tool_result append, post-compaction, and LLM response.
          uiLog.info("debug.ctx.usage_update", { promptTokens: event.promptTokens });
          recordUIEvent(sidRef.current, "ui.ctx.usage_update", {
            promptTokens: event.promptTokens,
          });
          if (event.promptTokens > 0 && event.promptTokensSource !== "session_cumulative") {
            setContextTokens(event.promptTokens);
          }
          break;
        }

        case "error": {
          // ESC took us through the optimistic-cancel path; suppress the
          // late stream "error" event that the LLM SDK fires after socket
          // teardown so the chat stays clean.
          if (cancelledRef.current) break;
          // Sub-agent errors belong in the dock/detail view; don't pollute
          // the main feed (see stream_request_start above).
          if (agentId !== undefined) break;
          // Error is not a lifecycle terminal: normal Engine failures are
          // followed by turn_complete, while control-plane errors may not own
          // a run at all. Only turn_complete may release an external guard.
          const errorText = event.error;
          const errorKind = classifyError(errorText);
          // Reply text still waiting for its flush was said before the error.
          flushTextBuffer();
          chatStore.update((prev) => {
            const filtered = prev.filter(
              (e) =>
                !(e.type === "thinking" && e.agentId === agentId) &&
                !(e.type === "tool_running" && e.agentId === agentId),
            );
            return [
              ...filtered,
              entry({ type: "error", error: friendlyError(errorText), errorKind, agentId }),
            ];
          });
          break;
        }
      }
    },
    [
      clearThinkingBuffer,
      finalizeStreamPresentation,
      flushTextBuffer,
      listSources,
      noteAnswering,
      queryGuard,
      setSessionId,
    ],
  );

  // Wire stream events from client
  useEffect(() => {
    const envelopeHandler = (envelope: { sessionId?: string; event: StreamEvent }) => {
      const currentSessionId = sidRef.current;
      // A background wake or another TCP client must not mutate the currently
      // rendered session. The first run has no sid yet, so its authoritative
      // session_started envelope is allowed through.
      if (currentSessionId && envelope.sessionId && envelope.sessionId !== currentSessionId) {
        return;
      }
      handleStreamEvent(envelope.event, envelope.sessionId);
    };
    client.onStreamEvent(envelopeHandler);
    return () => client.offStreamEvent(envelopeHandler);
  }, [client, handleStreamEvent]);

  // Open the model selector by querying the pool from the server.
  // Re-entry is already guarded by the useInput dispatcher (it checks
  // !modelEntries before calling), and addStatus only mutates the chat
  // store (no closure over local state), so we deliberately keep this
  // callback's deps to [client] for a stable reference.
  const openModelSelector = useCallback(async () => {
    try {
      const result = await client.query("models");
      const list = (result.data as ModelEntry[]) ?? [];
      setModelEntries(list);
    } catch (err) {
      chatStore.update((prev) => [
        ...prev,
        entry({ type: "status", reason: `Failed to load models: ${(err as Error).message}` }),
      ]);
    }
  }, [client]);

  // Open the resume picker. Filters out empty (no-message) sessions so the
  // list is always meaningful — see SessionManager.list() for the preview
  // field used as the row caption.
  const openSessionPicker = useCallback(async () => {
    try {
      const result = await client.query("sessions");
      const all = (result.data as Array<SessionPickerEntry & { preview?: string }>) ?? [];
      const filtered = all.filter((s) => (s.preview ?? "").trim().length > 0);
      if (filtered.length === 0) {
        chatStore.update((prev) => [
          ...prev,
          entry({ type: "status", reason: "No sessions to resume." }),
        ]);
        return;
      }
      return new Promise<string | undefined>((resolve) =>
        setPicker({
          entries: filtered,
          finish: (id) => {
            setPicker(null);
            resolve(id);
          },
        }),
      );
    } catch (err) {
      chatStore.update((prev) => [
        ...prev,
        entry({ type: "status", reason: `Failed to load sessions: ${(err as Error).message}` }),
      ]);
    }
  }, [client]);

  // Shared fetch path used by both the initial open and the post-wizard
  // refresh (so adding a provider/model lights up the list without
  // closing the manager).
  const fetchModelManagerState = useCallback(async (): Promise<{
    entries: ModelEntry[];
    snapshot: { count: number; fetchedAt: string };
    providers: ProviderManagerEntry[];
  }> => {
    const [modelsRes, providersRes, snapMod] = await Promise.all([
      client.query("models"),
      client.query("providers"),
      import("@cjhyy/code-shell-core"),
    ]);
    const entries = (modelsRes.data as ModelEntry[]) ?? [];
    const snap = snapMod.getOpenRouterSnapshot();

    // providers: server-enriched payload includes modelCount + cachedModels
    // + cachedAt alongside the raw settings.providers[] fields. We don't
    // re-derive modelCount client-side — keeping the source-of-truth on the
    // server side avoids drift when reloadModelPool is called.
    const providerList = Array.isArray(providersRes.data) ? providersRes.data : [];
    const providers: ProviderManagerEntry[] = providerList
      .filter((p: unknown): p is Record<string, unknown> => !!p && typeof p === "object")
      .map((p) => {
        const key = typeof p.key === "string" ? p.key : "";
        const label = typeof p.label === "string" ? p.label : key;
        const kind = typeof p.kind === "string" ? p.kind : "unknown";
        const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl : undefined;
        const apiKey = typeof p.apiKey === "string" ? p.apiKey : undefined;
        const protocol = typeof p.protocol === "string" ? p.protocol : undefined;
        const modelsPath = typeof p.modelsPath === "string" ? p.modelsPath : undefined;
        return {
          key,
          label,
          kind,
          modelCount: typeof p.modelCount === "number" ? p.modelCount : 0,
          cachedModels: typeof p.cachedModels === "number" ? p.cachedModels : undefined,
          cachedAt: typeof p.cachedAt === "string" ? p.cachedAt : undefined,
          baseUrl,
          apiKey,
          protocol,
          modelsPath,
        };
      })
      .filter((p) => p.key.length > 0);

    return {
      entries,
      snapshot: { count: snap.count, fetchedAt: snap.fetchedAt },
      providers,
    };
  }, [client]);

  const openModelManager = useCallback(async () => {
    try {
      const state = await fetchModelManagerState();
      setModelManager(state);
    } catch (err) {
      chatStore.update((prev) => [
        ...prev,
        entry({
          type: "status",
          reason: `Failed to open model manager: ${(err as Error).message}`,
        }),
      ]);
    }
  }, [fetchModelManagerState]);

  // Re-fetch the manager state after a wizard saves. Caller has already
  // closed the wizard; this just refreshes the underlying list.
  const refreshModelManagerState = useCallback(async () => {
    try {
      const state = await fetchModelManagerState();
      setModelManager(state);
    } catch (err) {
      chatStore.update((prev) => [
        ...prev,
        entry({
          type: "status",
          reason: `Failed to refresh model manager: ${(err as Error).message}`,
        }),
      ]);
    }
  }, [fetchModelManagerState]);

  // Open onboarding (/login). Always re-fetch existing providers/models first
  // so the wizard's "Use existing" branch reflects current settings.json — the
  // wizard reads from `modelManager` state, which would otherwise be stale
  // (or empty on first run) and silently hide existing providers.
  const startOnboarding = useCallback(async () => {
    try {
      const state = await fetchModelManagerState();
      setModelManager(state);
    } catch (err) {
      // Non-fatal: onboarding still works with empty lists (first-run case).
      chatStore.update((prev) => [
        ...prev,
        entry({
          type: "status",
          reason: `Could not load existing config (continuing with empty list): ${(err as Error).message}`,
        }),
      ]);
    }
    setShowOnboarding(true);
  }, [fetchModelManagerState]);

  const holdDrafts = useCallback(() => {
    const id = sidRef.current ?? "";
    // Repeated Esc can arrive in one React batch. Move each draft once.
    setDrafts((current) => {
      if (!current.queuedInputs.length) return current;
      const held = new Map(current.heldDrafts);
      held.set(id, [...(held.get(id) ?? []), ...current.queuedInputs]);
      return { queuedInputs: [], heldDrafts: held };
    });
  }, []);

  useInput((ch, key) => {
    if (
      key.ctrl &&
      ch === "g" &&
      !pendingQuestion &&
      !pendingApproval &&
      !showOnboarding &&
      !modelEntries &&
      !modelManager &&
      !sessionEntries &&
      screen === "prompt" &&
      dockFocusIdx === null
    ) {
      dispatchQuestion({ type: "open_next" });
      return;
    }
    // Dock keyboard branch — highest priority among non-overlay keys.
    // When dockFocusIdx is non-null the dock owns ↑/↓/Enter/Esc and
    // returns early on each one, so they never reach the cancel-Esc or
    // transcript handlers below.
    if (dockFocusIdx !== null) {
      const visible = getVisibleAgents(agentsSnapshot, Date.now());
      // 0 = main row; 1..maxIdx = agents.
      const maxIdx = Math.min(MAX_VISIBLE, visible.length);

      if (key.upArrow) {
        setDockFocusIdx((cur) => {
          if (cur === null) return cur;
          if (cur === 0) return null;
          return cur - 1;
        });
        return;
      }
      if (key.downArrow) {
        setDockFocusIdx((cur) => {
          if (cur === null) return cur;
          return Math.min(maxIdx, cur + 1);
        });
        return;
      }
      if (key.return) {
        if (dockFocusIdx === 0) {
          setViewMode({ kind: "main" });
        } else {
          const target = visible[dockFocusIdx - 1];
          if (target) setViewMode({ kind: "agent", agentId: target.agentId });
        }
        // Keep the dock focused after switching views so ↑/↓ keep moving
        // between agents instead of falling through to CommandInput's
        // history navigation. Esc explicitly releases the dock.
        return;
      }
      if (key.escape) {
        setDockFocusIdx(null);
        return;
      }
    }

    // viewMode === 'agent' → Esc returns to main BEFORE the cancel branch.
    // Mirrors the overlay gating below so Esc in modals still belongs to
    // them, not to us.
    if (
      key.escape &&
      viewMode.kind === "agent" &&
      !pendingQuestion &&
      !pendingApproval &&
      !showOnboarding &&
      !modelEntries &&
      !modelManager &&
      !sessionEntries
    ) {
      setViewMode({ kind: "main" });
      return;
    }

    if (key.ctrl && ch === "c") {
      if (isRunning) {
        // P0.5: Preserve already-streamed text before cancelling
        if (flushTimerRef.current) {
          clearTimeout(flushTimerRef.current);
          flushTimerRef.current = null;
        }
        flushTextBuffer();
        // Drop tool_running (no semantic meaning post-cancel); commit the
        // streaming entry with the user-cancel marker so the transcript
        // shows what the model had produced before Esc.
        chatStore.update((prev) => prev.filter((e) => e.type !== "tool_running"));
        chatStore.commitInterruptedStreaming("\n\n[Request interrupted by user]");
        holdDrafts();
        const cancelledOwner = queryGuard.forceEnd("user-cancel");
        if (cancelledOwner === "external") cancelledExternalRunPendingRef.current = true;
        // Multi-session server rejects cancel without a sessionId; pass the
        // current session so the underlying run actually aborts (not just the
        // optimistic UI flip). Log failures instead of swallowing them.
        client
          .cancel(sidRef.current ?? sessionId ?? "", "user-cancel-all")
          .catch((err) => addStatus("Stop could not be confirmed: " + String(err)));
        // Same optimistic-cancel path as ESC — see cancelledRef comment.
        if (localRunRef.current !== null) {
          cancelledLocalRunTokensRef.current.add(localRunRef.current.token);
        }
        cancellationEpochRef.current += 1;
        cancelledRef.current = true;
        setStreamMode("thinking");
        setThinkingContent(null);
        clearThinkingBuffer();
      } else {
        exit();
      }
    }

    if (pendingApproval) return;

    if (key.shift && key.tab && !isRunning && !overlayOpen && screen === "prompt") {
      if (!permMode) {
        addStatus("Permission mode unavailable. Use /permissions to check this session.");
        return;
      }
      void changePermissionMode(nextPermissionMode(permMode)).catch((err) =>
        addStatus("Failed to switch mode: " + String(err)),
      );
      return;
    }

    // ESC — cancel the main query only; background agents keep running.
    // Gate on isQueryActive (not isRunning), otherwise ESC would be eaten by
    // this branch whenever a background agent is still alive, even after the
    // main query already ended. Skip when ANY modal/overlay is open: those
    // components handle Esc themselves (e.g. ProviderModelFlow steps back
    // one screen on Esc). The root handler must not preempt them, or Esc
    // would dismiss the whole overlay instead of stepping back.
    if (
      key.escape &&
      isQueryActive &&
      !pendingQuestion &&
      !pendingApproval &&
      !showOnboarding &&
      !modelEntries &&
      !modelManager &&
      !sessionEntries
    ) {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      flushTextBuffer();
      chatStore.update((prev) => prev.filter((e) => e.type !== "tool_running"));
      chatStore.commitInterruptedStreaming("\n\n[Request interrupted by user]");
      holdDrafts();
      // Capture the exact owner before forceEnd releases the slot to queued work.
      const run = localRunRef.current;
      const historyId =
        run && queryGuard.ownsLocalRun(run.token, run.controller) ? run.historyId : undefined;
      const cancelledOwner = queryGuard.forceEnd("user-cancel");
      if (cancelledOwner === "external") cancelledExternalRunPendingRef.current = true;
      // Multi-session server rejects cancel without a sessionId — pass it so
      // the run truly aborts. See ctrl+c branch above.
      client
        .cancel(sidRef.current ?? sessionId ?? "", "user-cancel")
        .catch((err) => addStatus("Stop could not be confirmed: " + String(err)));
      // Optimistic UI: flip back to idle immediately. The server-side abort
      // still propagates through the LLM SDK in the background (1–7s for
      // socket teardown), and the awaited client.run() in handleSubmit will
      // eventually resolve/reject — cancelledRef tells that path to skip the
      // late "aborted" error / turn-duration entries.
      if (localRunRef.current !== null) {
        cancelledLocalRunTokensRef.current.add(localRunRef.current.token);
      }
      cancellationEpochRef.current += 1;
      cancelledRef.current = true;
      setStreamMode("thinking");
      setThinkingContent(null);
      clearThinkingBuffer();
      if (cancelledOwner === "local" && historyId) removeFromHistory(historyId);
    }

    // Alt+M / Esc+M — open model selector. (Ctrl+M is unusable: terminals
    // alias it to Enter, so it would collide with submitting the input.)
    if (key.meta && ch === "m" && !isRunning && !showOnboarding && !modelEntries && !modelManager) {
      openModelSelector();
      return;
    }

    // Wheel + PageUp/PageDown — viewport scroll on the chat list.
    // PageUp/PageDown step by viewport-2 so two rows stay visible across the
    // jump (browser/editor convention). Skip while modals/overlays are open
    // — those own their own input. Wheel works in transcript mode too
    // (viewport pan independent of entry-cursor up/down). PageUp/Down also
    // work in both modes.
    //
    // Flow mode (CODESHELL_FULLSCREEN=0): bypass entirely so the terminal's
    // native scrollback handles wheel + PgUp/PgDn.
    if (fullscreen && !overlayOpen && (key.wheelUp || key.wheelDown)) {
      listRef.current?.scrollBy(key.wheelUp ? -1 : 1);
      return;
    }
    if (fullscreen && !overlayOpen && (key.pageUp || key.pageDown)) {
      const vh = listRef.current?.getViewportHeight() ?? 0;
      const step = Math.max(1, vh - 2);
      listRef.current?.scrollBy(key.pageUp ? -step : step);
      return;
    }

    // P1.6: Ctrl+O — toggle transcript mode. Browsing is read-only, so allow
    // it while a turn is in flight; gating on !isRunning made this silently
    // no-op whenever a streaming response or background task held the flag.
    if (key.ctrl && ch === "o") {
      setScreen((prev) => {
        if (prev === "transcript") {
          setCursorIdx(null);
          return "prompt";
        }
        return "transcript";
      });
      return;
    }

    // P1.8: Message selector in transcript mode
    if (screen === "transcript") {
      const selectableEntries = (agentEntries ?? chatStore.getEntries()).filter(
        isSelectableChatEntry,
      );
      if (key.upArrow) {
        setCursorIdx((prev) => {
          if (prev === null) return selectableEntries.length - 1;
          return Math.max(0, prev - 1);
        });
      } else if (key.downArrow) {
        setCursorIdx((prev) => {
          if (prev === null) return 0;
          return Math.min(selectableEntries.length - 1, prev + 1);
        });
      } else if (key.escape) {
        setCursorIdx(null);
      }
    }
  });

  // Submits a message to the engine and runs the post-turn state-machine
  // (streaming flush, finalize entries, post duration/cost system row,
  // post status row, error capture, query-guard cleanup).
  //
  // The local Host already receives background results. Resubmitting one here
  // as typed input would bypass Stop, ownership and delivery acknowledgement.
  const submitToEngine = useCallback(
    async (
      message: string,
      opts: {
        historyId?: string;
        goal?: string;
        displayText?: string;
        disableGoal?: boolean;
        prepared?: PreparedCommand;
      },
    ): Promise<{ accepted: boolean; result?: RunResult }> => {
      const prepared = opts.prepared;
      if (prepared && !queryGuard.ownsLocalRun(prepared.token, prepared.controller)) {
        return { accepted: false };
      }
      const guardToken = prepared?.token ?? queryGuard.reserve();
      if (guardToken === null) return { accepted: false };
      const runCancellationEpoch = cancellationEpochRef.current;
      const runWasCancelled = () => cancellationEpochRef.current !== runCancellationEpoch;
      const runSessionId = sidRef.current;
      // A queued /clear or /resume can show another session before `client.run` settles here.
      const runLeftScreen = () => runSessionId !== undefined && sidRef.current !== runSessionId;
      streamingTokensRef.current = 0;
      if (
        cancelledLocalRunTokensRef.current.size === 0 &&
        !cancelledExternalRunPendingRef.current
      ) {
        cancelledRef.current = false;
      }
      // taskManager removed — tasks live in the transcript now; engine
      // emits task_update on resume so the UI re-hydrates without a
      // module-level reset.

      const controller = prepared?.controller ?? new AbortController();
      if (!prepared && !queryGuard.tryStart(controller, guardToken)) {
        // Race-safety check — should be unreachable since reserve just succeeded
        queryGuard.cancelReservation(guardToken);
        return { accepted: false };
      }
      localRunRef.current = {
        token: guardToken,
        controller,
        historyId: opts.historyId,
      };

      const goal = opts.goal?.trim() || null;
      const stagedGoalEpoch = goal ? ++goalMirrorEpochRef.current : null;
      if (goal) {
        activeGoalRef.current = goal;
        activeGoalIdRef.current = null;
        activeGoalRevisionRef.current = null;
        activeGoalPausedRef.current = false;
        activeGoalLegacyRef.current = false;
        activeGoalSessionIdRef.current = sidRef.current ?? sessionId ?? null;
      }

      // After reserving the engine slot, commit the chat entry. Appending
      // before reserve would orphan an entry on contention with no engine
      // response to follow it.
      chatStore.update((prev) => [
        ...prev,
        entry({ type: "user", text: opts.displayText ?? message }),
      ]);

      let streamPresentationFinalized = false;
      let turnResult: RunResult | undefined;
      try {
        // Prepared commands already contain their own input. Keep staged context for the next chat message.
        let engineMessage = message;
        if (!prepared && pendingContextRef.current) {
          engineMessage = `<context>\n${pendingContextRef.current}\n</context>\n\n${message}`;
          pendingContextRef.current = null;
        }
        // Drain staged `/image` blocks, if any. Same wire format the
        // desktop renderer uses (see `packages/desktop/src/renderer/chat/
        // attachments.ts`) so the engine's parse-task pipeline handles
        // both UIs identically.
        if (!prepared && pendingImagesRef.current.length > 0) {
          // Strip the trailing "[name, size]" caption line each
          // image-command block tacks on for the status echo — it's
          // not part of the wire format the engine parses.
          const blocks = pendingImagesRef.current.map((b) => {
            const lines = b.split("\n");
            // Find the closing </codeshell-image> and drop anything after.
            const closeIdx = lines.findIndex((l) => l.trim() === "</codeshell-image>");
            return closeIdx >= 0 ? lines.slice(0, closeIdx + 1).join("\n") : b;
          });
          engineMessage = engineMessage
            ? `${engineMessage}\n\n${blocks.join("\n")}`
            : blocks.join("\n");
          pendingImagesRef.current = [];
        }

        const handleTransportResponse = () => {
          const released = queryGuard.endLocalResponse(guardToken);
          if (localRunRef.current?.token === guardToken) localRunRef.current = null;
          cancelledLocalRunTokensRef.current.delete(guardToken);
          if (
            cancelledLocalRunTokensRef.current.size === 0 &&
            !cancelledExternalRunPendingRef.current
          ) {
            cancelledRef.current = false;
          }
          // Finalize this run synchronously before the transport can parse a
          // queued external turn's early stream events from the same chunk.
          if (released && !runWasCancelled() && !streamPresentationFinalized) {
            finalizeStreamPresentation();
            streamPresentationFinalized = true;
          }
        };
        const result = await client.run(
          {
            task: engineMessage,
            sessionId: runSessionId ?? "",
            ...(goal ? { goal } : {}),
            ...(opts.disableGoal ? { disableGoal: true } : {}),
          },
          undefined,
          handleTransportResponse,
        );

        // ESC / Ctrl+C took us through the optimistic-cancel path — UI is
        // already idle, history rewound. Don't append turn-duration / status
        // entries from this resolution (would arrive 1–7s after ESC).
        if (runWasCancelled()) return { accepted: true };
        turnResult = result;

        if (!streamPresentationFinalized) {
          finalizeStreamPresentation();
          streamPresentationFinalized = true;
        }

        if (runLeftScreen()) return { accepted: true, result };
        setSessionId(result.sessionId);
        await refreshUsage(result.sessionId);

        const elapsed = Date.now() - runStartRef.current;
        const answered = turnModelLabel(answeringRef.current);
        const parts: string[] = [...(answered ? [answered] : []), formatDuration(elapsed)];
        if (result.usage && result.usage.totalTokens > 0) {
          parts.push(`${formatTokens(result.usage.totalTokens)} tokens`);
          if (result.usage.cacheReadTokens) {
            parts.push(`${formatTokens(result.usage.cacheReadTokens)} cached`);
          }
        }

        chatStore.update((prev) => [
          ...prev,
          entry({ type: "system", subtype: "turn_duration", text: parts.join(" · ") }),
        ]);
        listSources();

        if (result.reason !== "completed") {
          chatStore.update((prev) => [
            ...prev,
            entry({ type: "status", reason: friendlyReason(result.reason) }),
          ]);
        }
      } catch (err) {
        // A disconnected transport can reject before delivering its response callback.
        // Finish only the stream still owned by this turn.
        if (
          !streamPresentationFinalized &&
          !runWasCancelled() &&
          localRunRef.current?.token === guardToken
        ) {
          finalizeStreamPresentation();
          streamPresentationFinalized = true;
        }
        if (goal && stagedGoalEpoch !== null) {
          const goalSessionId = sidRef.current ?? sessionId;
          if (goalSessionId) {
            try {
              const authoritative = await client.goalGetState(goalSessionId);
              if (goalMirrorEpochRef.current === stagedGoalEpoch) {
                activeGoalRef.current = authoritative?.objective ?? null;
                activeGoalIdRef.current = authoritative?.goalId ?? null;
                activeGoalRevisionRef.current = authoritative?.revision ?? null;
                activeGoalPausedRef.current = authoritative?.paused === true;
                activeGoalLegacyRef.current =
                  !!authoritative &&
                  (authoritative.goalId === undefined || authoritative.revision === undefined);
              }
            } catch {
              // Preserve the optimistic mirror when the authoritative read is
              // unavailable; a later session hydrate will reconcile it.
            }
          }
        }
        if (!runWasCancelled() && !runLeftScreen()) {
          chatStore.update((prev) => [
            ...prev,
            entry({ type: "error", error: friendlyError((err as Error).message) }),
          ]);
        }
      } finally {
        // end() is idempotent — safe to call even if forceEnd already released
        // the guard (ESC/Ctrl+C path).
        queryGuard.end(guardToken);
        if (localRunRef.current?.token === guardToken) localRunRef.current = null;
        cancelledLocalRunTokensRef.current.delete(guardToken);
        if (
          cancelledLocalRunTokensRef.current.size === 0 &&
          !cancelledExternalRunPendingRef.current
        ) {
          cancelledRef.current = false;
        }
      }

      if (!runWasCancelled() && !streamPresentationFinalized) {
        setStreamMode("thinking");
        setThinkingContent(null);
        clearThinkingBuffer();
      }
      return { accepted: true, result: runWasCancelled() ? undefined : turnResult };
    },
    [
      client,
      queryGuard,
      sessionId,
      model,
      clearThinkingBuffer,
      finalizeStreamPresentation,
      setSessionId,
      refreshUsage,
    ],
  );

  const overlayOpen =
    activePrompt || showOnboarding || modelEntries || modelManager || sessionEntries;

  const handleSlashCommand = useCallback(
    async (cmd: string, historyId?: string) => {
      if (cmd.trim().toLowerCase() === "/help") {
        addStatus(commandRegistry.helpText());
        return;
      }

      const reconcileGoalMirror = async (goalSessionId: string): Promise<void> => {
        const epoch = goalMirrorEpochRef.current;
        try {
          const authoritative = await client.goalGetState(goalSessionId);
          if (goalMirrorEpochRef.current !== epoch || sidRef.current !== goalSessionId) return;
          goalMirrorEpochRef.current += 1;
          activeGoalRef.current = authoritative?.objective ?? null;
          activeGoalIdRef.current = authoritative?.goalId ?? null;
          activeGoalRevisionRef.current = authoritative?.revision ?? null;
          activeGoalPausedRef.current = authoritative?.paused === true;
          activeGoalLegacyRef.current =
            !!authoritative &&
            (authoritative.goalId === undefined || authoritative.revision === undefined);
          activeGoalSessionIdRef.current = goalSessionId;
        } catch (error) {
          uiLog.warn("goal mutation reconcile failed", {
            sessionId: goalSessionId,
            error: formatCommandError(error),
          });
        }
      };

      let selected = false;
      const selectSession = async (next: string, directory?: string) => {
        const settings = await client.selectSession?.(next);
        if (settings) {
          setModel(settings.model);
          setActiveMaxContextTokens(settings.maxContextTokens);
        }
        setSessionId(next, true);
        if (directory) setCwd(directory);
        selected = true;
      };
      const cmdCtx = {
        client,
        cwd,
        model,
        setModel,
        setMaxContextTokens: setActiveMaxContextTokens,
        sessionId,
        setSessionId: selectSession,
        queryGuard,
        changePermissionMode,
        voiceInput,
        vimInput: { enabled: vimEnabled, set: setVimEnabled },
        addStatus,
        addMessage,
        setNextContext: (text: string) => {
          pendingContextRef.current = text;
        },
        exit,
        effort: currentEffort,
        setEffort: setCurrentEffort,
        tasks,
        clearChat: async () => {
          const next = newTerminalSessionId();
          await selectSession(next, launchCwd);
          setNewSessionId(next);
          chatStore.clear();
          clearTaskSnapshots();
          setShowBanner(true);
        },
        // Read at dispatch time so handleSlashCommand doesn't change identity on
        // every text flush (it is a prop of the memoized TuiControlSurface).
        chatLog: chatStore.getEntries(),
        startOnboarding,
        openModelSelector,
        openSessionPicker,
        openModelManager,
        fullscreen,
        setFullscreen: fullscreenModeValue.setFullscreen,
        toggleFullscreen: fullscreenModeValue.toggleFullscreen,
        loadChatEntries: (entries: RestoredChatEntry[]) => {
          const chatEntries: ChatEntry[] = entries
            .map((e) => {
              switch (e.type) {
                case "user":
                  return entry({ type: "user", text: e.text ?? "" });
                case "assistant_text":
                  return entry({ type: "assistant_text", text: e.text ?? "", streaming: false });
                case "tool_start":
                  return entry({
                    type: "tool_start",
                    toolName: e.toolName ?? "",
                    args: e.args ?? {},
                  });
                case "tool_result":
                  return entry({
                    type: "tool_result",
                    toolName: e.toolName ?? "",
                    result: e.result,
                    error: e.error,
                  });
                case "status":
                  return entry({ type: "status", reason: e.text ?? "" });
                default:
                  return entry({ type: "status", reason: "" });
              }
            })
            .filter((e) => !(e.type === "status" && (e as any).reason === ""));
          chatStore.setEntries(chatEntries);
          clearTaskSnapshots();
        },
        pendingImages: {
          add: (block) => {
            pendingImagesRef.current = [...pendingImagesRef.current, block];
          },
          clear: () => {
            pendingImagesRef.current = [];
          },
          list: () => pendingImagesRef.current,
        },
        activeGoal: activeGoalRef.current,
        activeGoalPaused: activeGoalPausedRef.current,
        activeGoalVersionReady:
          activeGoalIdRef.current !== null && activeGoalRevisionRef.current !== null,
        activeGoalLegacy: activeGoalLegacyRef.current,
        submitGoal: (objective: string) => {
          void submitToEngine(objective, { goal: objective, historyId }).then(({ accepted }) => {
            if (!accepted) {
              setQueuedInputs((prev) => [{ value: `/goal ${objective}`, historyId }, ...prev]);
            }
          });
        },
        submitPrompt: (
          prompt: string,
          displayText?: string,
          promptOpts: { disableGoal?: boolean } = {},
        ) =>
          submitToEngine(prompt, {
            historyId,
            displayText,
            disableGoal: promptOpts.disableGoal,
          }).then(({ accepted }) => accepted),
        runPreparedCommand: (prompt: string, displayText: string, prepared: PreparedCommand) =>
          submitToEngine(prompt, { displayText, prepared, historyId }).then(({ result }) => result),
        updateGoal: async (patch: { objective?: string; paused?: boolean }) => {
          const goalSessionId = sidRef.current ?? sessionId;
          const expectedGoalId = activeGoalIdRef.current;
          const expectedRevision = activeGoalRevisionRef.current;
          if (!goalSessionId || !expectedGoalId || expectedRevision === null) return false;
          const goal = await client.goalUpdate(goalSessionId, {
            ...patch,
            expectedGoalId,
            expectedRevision,
          });
          if (!goal) {
            await reconcileGoalMirror(goalSessionId);
            return false;
          }
          if (
            sidRef.current === goalSessionId &&
            goalUpdateResponseIsFresh(
              activeGoalIdRef.current,
              activeGoalRevisionRef.current,
              goal.goalId,
              goal.revision,
            )
          ) {
            goalMirrorEpochRef.current += 1;
            activeGoalRef.current = goal.objective;
            activeGoalIdRef.current = goal.goalId ?? null;
            activeGoalRevisionRef.current = goal.revision ?? null;
            activeGoalPausedRef.current = goal.paused === true;
            activeGoalLegacyRef.current = false;
            activeGoalSessionIdRef.current = goalSessionId;
          }
          return true;
        },
        deleteGoal: async () => {
          const goalSessionId = sidRef.current ?? sessionId;
          const goalId = activeGoalIdRef.current;
          const revision = activeGoalRevisionRef.current;
          const mutationEpoch = goalMirrorEpochRef.current;
          const legacy = activeGoalLegacyRef.current;
          if (!goalSessionId) return false;
          const deleted =
            goalId && revision !== null
              ? await client.goalDelete(goalSessionId, { goalId, revision })
              : legacy
                ? await client.goalClear(goalSessionId)
                : false;
          if (!deleted) {
            await reconcileGoalMirror(goalSessionId);
            return false;
          }
          const stillOwnsDeletedVersion =
            goalId && revision !== null
              ? goalEventMatchesActive(
                  activeGoalIdRef.current,
                  activeGoalRevisionRef.current,
                  goalId,
                  revision,
                )
              : legacy && goalMirrorEpochRef.current === mutationEpoch;
          if (sidRef.current === goalSessionId && stillOwnsDeletedVersion) {
            goalMirrorEpochRef.current += 1;
            activeGoalRef.current = null;
            activeGoalIdRef.current = null;
            activeGoalRevisionRef.current = null;
            activeGoalPausedRef.current = false;
            activeGoalLegacyRef.current = false;
          }
          return deleted;
        },
        clearGoal: async () => {
          const goalSessionId = sidRef.current;
          const mutationEpoch = goalMirrorEpochRef.current;
          const cleared = await client.goalClear(goalSessionId);
          if (
            cleared &&
            sidRef.current === goalSessionId &&
            goalMirrorEpochRef.current === mutationEpoch
          ) {
            goalMirrorEpochRef.current += 1;
            activeGoalRef.current = null;
            activeGoalIdRef.current = null;
            activeGoalRevisionRef.current = null;
            activeGoalPausedRef.current = false;
            activeGoalLegacyRef.current = false;
          } else if (!cleared && goalSessionId) {
            await reconcileGoalMirror(goalSessionId);
          }
          return cleared;
        },
      };
      // Keep the queue paused through lookup, selection and activation.
      const changesSession = /^\/(?:clear|resume)(?:\s|$)/i.test(cmd.trim());
      if (!changesSession)
        return dispatchSlashCommandSafely(commandRegistry, cmd, cmdCtx, addStatus);
      switchingRef.current = true;
      setSwitching(true);
      try {
        await dispatchSlashCommandSafely(commandRegistry, cmd, cmdCtx, addStatus);
        if (!selected) holdDrafts();
      } finally {
        switchingRef.current = false;
        setSwitching(false);
      }
    },
    [
      client,
      cwd,
      launchCwd,
      model,
      setModel,
      sessionId,
      setSessionId,
      currentEffort,
      changePermissionMode,
      voiceInput,
      vimEnabled,
      tasks,
      clearTaskSnapshots,
      holdDrafts,
      setQueuedInputs,
      exit,
      startOnboarding,
      openModelSelector,
      openSessionPicker,
      openModelManager,
      submitToEngine,
    ],
  );

  // Stable identities: both are props of the memoized TuiControlSurface.
  const addStatus = useCallback((reason: string) => {
    chatStore.update((prev) => [...prev, entry({ type: "status", reason })]);
  }, []);

  const applyModelConfigureResult = useCallback((result: unknown): string => {
    const confirmed = confirmedModel(result);
    setModel(confirmed.model);
    if (confirmed.maxContextTokens !== undefined) {
      setActiveMaxContextTokens(confirmed.maxContextTokens);
    }
    return confirmed.model;
  }, []);

  const handleSubmit = useCallback(
    async (value: string, historyId?: string, fromQueue = false) => {
      const trimmed = value.trim();
      if (!trimmed) return;

      const busy = queryGuard.getSnapshot();
      const head = trimmed.split(/\s+/)[0]?.toLowerCase();
      if (trimmed === "/queue resume" || trimmed === "/queue clear") {
        setInput("");
        const id = sidRef.current ?? "";
        const held = heldDrafts.get(id);
        if (!held) {
          addStatus("No paused drafts in this session.");
          return;
        }
        setDrafts((current) => {
          const drafts = new Map(current.heldDrafts);
          const pending = drafts.get(id);
          if (!pending) return current;
          drafts.delete(id);
          return {
            heldDrafts: drafts,
            queuedInputs:
              trimmed === "/queue resume"
                ? [...pending, ...current.queuedInputs]
                : current.queuedInputs,
          };
        });
        return;
      }
      if (busy && head === "/force") {
        const next = trimmed.slice("/force".length).trim();
        if (next) setQueuedInputs((prev) => [{ value: next, historyId }, ...prev]);
        setInput("");
        client
          .cancel(sidRef.current ?? sessionId ?? "", "user-force")
          .catch((err) => addStatus("Stop could not be confirmed: " + String(err)));
        return;
      }
      if (
        !fromQueue &&
        (switchingRef.current ||
          ((busy || queuedInputs.length > 0) && !canExecuteCommandWhileRunning(trimmed)))
      ) {
        setQueuedInputs((prev) => [...prev, { value: trimmed, historyId }]);
        setInput("");
        return;
      }
      if (!busy) {
        setInput("");
        setShowBanner(false);
        onScrollToBottom();
      } else {
        setInput("");
      }

      if (trimmed.startsWith("/")) {
        await handleSlashCommand(trimmed, historyId);
        return;
      }

      await submitToEngine(trimmed, { historyId });
    },
    [
      queryGuard,
      submitToEngine,
      onScrollToBottom,
      client,
      sessionId,
      handleSlashCommand,
      queuedInputs.length,
      heldDrafts,
      setQueuedInputs,
      addStatus,
    ],
  );

  useEffect(() => {
    if (
      isQueryActive ||
      queryGuard.getSnapshot() ||
      switching ||
      switchingRef.current ||
      overlayOpen ||
      queuedInputs.length === 0 ||
      input.trim() !== ""
    )
      return;
    const [next] = queuedInputs;
    setQueuedInputs((current) => current.filter((draft) => draft !== next));
    if (next) void handleSubmit(next.value, next.historyId, true);
  }, [
    isQueryActive,
    queryGuard,
    switching,
    overlayOpen,
    queuedInputs,
    input,
    handleSubmit,
    setQueuedInputs,
  ]);

  const onQuestionResolved = useCallback(
    (question: PendingQuestion) =>
      dispatchQuestion({
        type: "resolve",
        requestId: question.requestId,
        sessionId: question.sessionId,
      }),
    [],
  );
  const onQuestionDeferred = useCallback(
    (requestId: string) => dispatchQuestion({ type: "defer", requestId }),
    [],
  );
  const onQuestionDraftChange = useCallback(
    (requestId: string, draft: QuestionDraft) =>
      dispatchQuestion({ type: "draft", requestId, draft }),
    [],
  );
  const onQuestionSubmittingChange = useCallback(
    (requestId: string, submitting: boolean) =>
      dispatchQuestion({ type: "submitting", requestId, submitting }),
    [],
  );

  const addMessage = (text: string) => {
    chatStore.update((prev) => [
      ...prev,
      entry({ type: "assistant_text", text, streaming: false }),
    ]);
  };

  const commandDefs = useMemo(() => commandRegistry.listCommands(), []);

  const renderedTasks = viewMode.kind === "main" ? tasks : (agentTasks.get(viewMode.agentId) ?? []);

  const scrollableContent = (
    <>
      {showBanner && (
        <>
          <Banner model={model} effort={currentEffort} maxTurns={maxTurns} cwd={cwd} />
          <UpdateBanner />
          {sessionId && sessionId === newSessionId && (
            <Text dim>
              {" 新会话 · /resume 接回以前的 | New session · /resume to pick up an earlier one"}
            </Text>
          )}
          {!initialSessionId && <WelcomeTips cwd={cwd} />}
        </>
      )}

      {/* Chat log — virtualized for large conversations.
          Cursor outline + isStreaming/expanded gating is handled inside
          VirtualMessageList; renderEntry stays cursor-agnostic so its
          closure identity doesn't matter for MessageRow memo. */}
      <ChatMessageList
        ref={listRef}
        agentEntries={agentEntries}
        renderEntry={renderEntry}
        columns={process.stdout.columns ?? 80}
        cursorIndex={cursorIdx}
        expanded={screen === "transcript"}
        dividerIndex={dividerIndex}
        unseenCount={unseenCount}
        onScrollAway={onScrollAway}
      />

      {/* Spinner with verb (when loading).
          Hidden while waiting on user input (AskUser / approval) — the elapsed
          counter would otherwise keep climbing while we're idle on the user. */}
      {isRunning && (!pendingQuestion || pendingQuestion.asynchronous) && !pendingApproval && (
        <SpinnerWithVerb
          mode={streamMode}
          streamingTokensRef={streamingTokensRef}
          runStartRef={runStartRef}
          thinkingContent={thinkingContent ?? undefined}
        />
      )}

      {renderedTasks.length > 0 && <TaskList tasks={renderedTasks} />}
    </>
  );

  const overlayContent = pendingApproval?.permission ? (
    <PermissionPrompt
      key={JSON.stringify([pendingApproval.sessionId, pendingApproval.requestId])}
      toolName={
        pendingApproval.permission.mcp
          ? `${pendingApproval.permission.mcp.server} · ${pendingApproval.permission.mcp.tool}`
          : pendingApproval.permission.toolName
      }
      description={pendingApproval.permission.description}
      riskLevel={pendingApproval.permission.riskLevel}
      cwd={cwd}
      args={pendingApproval.permission.args}
      onDecision={(approved, scope) => {
        onQuestionResolved(pendingApproval);
        void answerPendingQuestion(
          client,
          pendingApproval,
          approved ? { approved: true, always: scope !== "once", scope } : { approved: false },
        ).catch((error) => addStatus("Could not submit permission decision: " + String(error)));
      }}
    />
  ) : undefined;

  const cols = process.stdout.columns ?? 80;
  const separator = "─".repeat(cols);

  const bottomContent = (
    <Box flexDirection="column" marginTop={0}>
      <Text dim>{separator}</Text>

      <TuiControlSurface
        client={client}
        cwd={cwd}
        screen={screen}
        cursorIdx={cursorIdx}
        showOnboarding={showOnboarding}
        setShowOnboarding={setShowOnboarding}
        modelManager={modelManager}
        setModelManager={setModelManager}
        modelEntries={modelEntries}
        setModelEntries={setModelEntries}
        sessionEntries={sessionEntries}
        finishSessionPicker={picker?.finish}
        wizard={wizard}
        setWizard={setWizard}
        pendingQuestion={pendingQuestion}
        onQuestionResolved={onQuestionResolved}
        onQuestionDeferred={onQuestionDeferred}
        onQuestionDraftChange={onQuestionDraftChange}
        onQuestionSubmittingChange={onQuestionSubmittingChange}
        pendingApproval={pendingApproval !== null}
        sessionId={sessionId}
        sidRef={sidRef}
        applyModelConfigureResult={applyModelConfigureResult}
        addStatus={addStatus}
        refreshModelManagerState={refreshModelManagerState}
        queuedInputCount={queuedInputs.length}
        pausedInputCount={heldDrafts.get(sessionId ?? "")?.length ?? 0}
        input={input}
        setInput={setInput}
        dictationRevision={dictationRevision}
        vimEnabled={vimEnabled}
        handleSubmit={handleSubmit}
        commands={commandDefs}
        isRunning={isRunning}
        dockFocusIdx={dockFocusIdx}
        setDockFocusIdx={setDockFocusIdx}
        viewMode={viewMode}
      />

      <Text dim>{separator}</Text>

      {deferredQuestionCount > 0 && (
        <Box marginLeft={2}>
          <Text color="ansi:yellow">{`${deferredQuestionCount} 个问题待回答 · Ctrl+G 打开回答`}</Text>
        </Box>
      )}

      <Box wrap="truncate">
        <ModeIndicator mode={permMode} />
        {screen === "transcript" && <Text color="ansi:magenta">{" TRANSCRIPT "}</Text>}
        <Box flexGrow={1} />
        <StatusLine
          model={isRunning && answering ? (answering.name ?? answering.id) : model}
          effort={isRunning && answering ? (answering.effort ?? "") : currentEffort}
          tokens={totalTokens}
          cost={totalCost}
          sessionId={sessionId}
          baseContextTokens={contextTokens}
          maxContextTokens={activeMaxContextTokens}
          isRunning={isRunning}
          streamingTokensRef={streamingTokensRef}
          runStartRef={runStartRef}
        />
      </Box>

      {/* Dock at the very bottom — below StatusLine. Renders null when
          no running or recently-finished agents. */}
      {sessionId && (
        <AgentDock sessionId={sessionId} viewMode={viewMode} focusedIndex={dockFocusIdx} />
      )}
    </Box>
  );

  return (
    <FullscreenModeContext.Provider value={fullscreenModeValue}>
      <FullscreenLayout
        scrollable={scrollableContent}
        bottom={bottomContent}
        overlay={overlayContent}
        newMessageCount={unseenCount}
        showPill={showPill}
        onJumpToNew={onScrollToBottom}
      />
    </FullscreenModeContext.Provider>
  );
}
