import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Forward, Loader2, MessageSquare, X } from "lucide-react";
import type { Message } from "./types";
import { ToolCard } from "./tool-cards";
import { ChatFilePathsContext, useChatFilePaths, useChangedFiles } from "./markdown/chatFilePaths";
import { UserMessageView } from "./messages/UserMessageView";
import { AssistantMessageView } from "./messages/AssistantMessageView";
import { ThinkingMessageView } from "./messages/ThinkingMessageView";
import { AgentMessageView } from "./messages/AgentMessageView";
import { ContextBoundaryView } from "./messages/ContextBoundaryView";
import { GoalProgressView } from "./messages/GoalProgressView";
import { TurnEndMessageView } from "./messages/TurnEndMessageView";
import { TurnUsageMessageView } from "./messages/TurnUsageMessageView";
import { AskUserMessageView } from "./messages/AskUserMessageView";
import {
  projectAskUserAnswers,
  type AskUserAnswerProjection,
} from "./messages/askUserAnswerProjection";
import { projectAskUserToolCards } from "./messages/askUserToolProjection";
import { ToolGroupCard } from "./messages/ToolGroupCard";
import { TurnProcessGroupCard } from "./messages/TurnProcessGroupCard";
import { FilesChangedCard } from "./messages/FilesChangedCard";
import { LiveActivityLine } from "./messages/LiveActivityLine";
import { buildStreamItems, reconcileStreamItems, type StreamItem } from "./messages/streamGroups";
import { foldAgentGroups, type RenderedStreamItem } from "./messages/agentGroup";
import { AgentGroupCard } from "./messages/AgentGroupCard";
import { useStickToBottom } from "./chat/stickToBottom";
import { TranscriptScrollContext } from "./chat/TranscriptScrollContext";
import { buildScrollTrigger } from "./chat/scrollTrigger";
import { Button } from "@/components/ui/button";
import { ChevronDown } from "./ui/icons";
import { Lightbox, type LightboxItem } from "./chat/Lightbox";
import { timePhase } from "./perf";
import { useT } from "./i18n/I18nProvider";
import type { SelectionForkSessionResult, SummaryForkSessionResult } from "../preload/types";
import {
  buildSelectableContextTurns,
  alignContextSelectionGroups,
  groupStreamItemsIntoContextTurns,
  selectedTurnRanges,
  type SelectableContextTurn,
} from "./contextSelection";
import { DriveAgentJobsLoader } from "./tool-cards/DriveAgentJobsContext";
import type { MarkdownRootStatus } from "./Markdown";
import {
  SubagentNavigationContext,
  type SubagentSelection,
  type SubagentSummary,
} from "./subagents/SubagentNavigation";
import { SubagentSessionDetail } from "./subagents/SubagentSessionDetail";

// Resolved questions are read-only in the stream. ChatView owns the open cards.
const NOOP_ON_ANSWER = (): void => undefined;

/**
 * How many trailing items stay outside content-visibility containment.
 *
 * The tail is where streaming output lands and where auto-scroll measures, so
 * containment there would fight live growth. Everything above it is settled
 * history and can be skipped while off-screen.
 */
const LIVE_TAIL_UNCONTAINED = 8;
const HISTORY_PAGE_ROWS = 30;

export interface ContextPackageCreatedOptions {
  /** Re-check immediately before navigating because registration may itself be asynchronous. */
  shouldActivate: () => boolean;
}

export type ContextPackageCreatedHandler = (
  result: SelectionForkSessionResult | SummaryForkSessionResult,
  options?: ContextPackageCreatedOptions,
) => void | Promise<void>;

interface Props {
  messages: Message[];
  /** Read-only recent history while the durable state is being recovered. */
  displayMessages?: Message[];
  /** Reveal grouped durable history a page at a time. */
  pageHistory?: boolean;
  /** Stable UI session identity for the visible window. */
  historyKey?: string;
  history?: {
    hasMore: boolean;
    loading: boolean;
    failed: boolean;
    limitReached: boolean;
    loadEarlier: () => Promise<void>;
  };
  /** Transcript detail views do not expose file undo/redo. */
  readOnly?: boolean;
  localRuntime?: boolean;
  /** Extend the running goal (TODO 3.1). opts target the nearest ceiling. */
  onExtendGoal?: (opts: {
    addTurns?: number;
    addStopBlocks?: number;
    addTokenBudget?: number;
    addTimeBudgetMs?: number;
  }) => void;
  /**
   * Optional trailing slot rendered after the last message but still
   * inside the scrollable stream. Used by the chat shell to drop a
   * pending ApprovalCard at the end of the transcript so it scrolls
   * with the rest of the conversation (Codex-style inline approvals).
   */
  trailing?: React.ReactNode;
  /**
   * Stable identity of `trailing`. When it changes (e.g. a new
   * approval envelope arrives), the stick-to-bottom hook treats it
   * the same as a new message and scrolls into view.
   */
  trailingKey?: string | null;
  /**
   * Monotonic counter incremented on each turn_complete. Forwarded to
   * ToolCard and ToolGroupCard so cards that ran in that turn collapse
   * at its boundary while manually opened history stays open.
   */
  turnEpoch?: number;
  /** Engine session id — the latest Files-Changed card uses it for turn undo/redo. */
  engineSessionId?: string | null;
  /**
   * True while the engine is actively streaming the most recent turn
   * (= reducer.streamingAssistantId !== null). Drives the level-2
   * "live" header so its elapsed ticker stops when the turn ends.
   */
  liveTurnActive?: boolean;
  /**
   * Working directory of the owning chat. Needed for the
   * FilesChangedCard review / undo actions, which call git with
   * this cwd. Null when the session was created without a repo.
   */
  cwd?: string | null;
  /** Main-resolved Session root authority for completed relative Markdown links. */
  rootId?: string | null;
  rootStatus?: MarkdownRootStatus;
  /**
   * Monotonic counter bumped by ChatView on each user send. Forces the
   * stream to snap to the bottom + re-arm follow so the user always sees
   * their own message, even if they had scrolled up. Kept separate from
   * the session id so a send never reads as a session switch.
   */
  sendEpoch?: number;
  /** Registers a summary fork as a normal host session after core publishes it. */
  onContextPackageCreated?: ContextPackageCreatedHandler;
  /** With nothing picked, the same button has the session's own model write a summary. */
  onSummarizeToNewSession?: () => void;
  /** Set for an external runtime: picks beyond this many characters are not all handed over. */
  handoffCharLimit?: number;
  /** Lets the chat shell replace its composer while merge-forward selection is active. */
  onContextSelectionChange?: (open: boolean) => void;
  /** Monotonic request from the title-bar context-selection button. */
  contextSelectionRequest?: number;
  /** Open a child conversation in the owning chat's side dock. */
  onViewSubagent?: (selection: SubagentSelection) => void;
}

export function MessageStream({
  messages,
  displayMessages,
  pageHistory = false,
  historyKey,
  history,
  readOnly = false,
  localRuntime = true,
  onExtendGoal,
  trailing,
  trailingKey,
  turnEpoch,
  engineSessionId,
  liveTurnActive,
  cwd,
  rootId,
  rootStatus,
  sendEpoch,
  onContextPackageCreated,
  onSummarizeToNewSession,
  handoffCharLimit,
  onContextSelectionChange,
  contextSelectionRequest,
  onViewSubagent,
}: Props) {
  const { t } = useT();
  const [selectedSubagent, setSelectedSubagent] = useState<SubagentSelection | null>(null);
  // Context consumers only need identity, label, status and timing. Preserve the
  // value across unrelated token deltas so memoized tool cards stay cheap.
  const subagentSummariesRef = useRef<SubagentSummary[]>([]);
  const nextSubagents: SubagentSummary[] = messages
    .filter((message) => message.kind === "agent")
    .map(({ id, name, description, done, error, startedAt, endedAt }) => ({
      id,
      name,
      description,
      done,
      error,
      startedAt,
      endedAt,
    }));
  if (
    nextSubagents.length !== subagentSummariesRef.current.length ||
    nextSubagents.some((agent, index) => {
      const previous = subagentSummariesRef.current[index];
      return (
        agent.id !== previous?.id ||
        agent.description !== previous.description ||
        agent.done !== previous.done ||
        agent.name !== previous.name ||
        agent.error !== previous.error ||
        agent.startedAt !== previous.startedAt ||
        agent.endedAt !== previous.endedAt
      );
    })
  )
    subagentSummariesRef.current = nextSubagents;
  const subagents = subagentSummariesRef.current;
  const subagentNavigation = useMemo(
    () => ({
      sessionId: localRuntime ? engineSessionId : undefined,
      agents: subagents,
      onView: localRuntime ? (onViewSubagent ?? setSelectedSubagent) : () => undefined,
    }),
    [engineSessionId, subagents, localRuntime, onViewSubagent],
  );
  useEffect(() => setSelectedSubagent(null), [engineSessionId]);
  // The LAST files_changed message = the most recent turn's file edits. Only
  // that card gets interactive undo/redo (snapshots only peel newest-first);
  // older cards are informational. Computed from the raw message list (1:1 with
  // completed turns — the reducer strips prior same-turn cards), not turnEpoch.
  let lastFilesChangedId: string | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].kind === "files_changed") {
      lastFilesChangedId = messages[i].id;
      break;
    }
  }
  // Zoom state carries the whole sibling-image group plus the clicked index,
  // so the Lightbox can offer prev/next across the images in one message.
  const [zoomed, setZoomed] = useState<{
    items: LightboxItem[];
    index: number;
  } | null>(null);
  const openZoom = useCallback((items: LightboxItem[], index: number) => {
    setZoomed({ items, index });
  }, []);
  const [selectionOpen, setSelectionOpen] = useState(false);
  const [selectionTurns, setSelectionTurns] = useState<SelectableContextTurn[]>([]);
  // Picked turn indexes in source order. Turns need not be adjacent.
  const [selectedTurns, setSelectedTurns] = useState<ReadonlySet<number>>(new Set());
  const [includeToolHistory, setIncludeToolHistory] = useState(false);
  const [selectionStatus, setSelectionStatus] = useState<"idle" | "loading" | "packaging">("idle");
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const selectionLoadEpochRef = useRef(0);
  const packagingEpochRef = useRef<number | null>(null);
  const contextSelectionRequestRef = useRef(contextSelectionRequest);
  const currentSessionIdRef = useRef(engineSessionId);
  currentSessionIdRef.current = engineSessionId;

  useEffect(() => {
    selectionLoadEpochRef.current += 1;
    packagingEpochRef.current = null;
    setSelectionOpen(false);
    setSelectionTurns([]);
    setSelectedTurns(new Set());
    setSelectionStatus("idle");
    setSelectionError(null);
  }, [engineSessionId]);

  useEffect(() => {
    onContextSelectionChange?.(selectionOpen);
  }, [onContextSelectionChange, selectionOpen]);

  useEffect(
    () => () => {
      onContextSelectionChange?.(false);
    },
    [onContextSelectionChange],
  );

  const closeContextSelection = () => {
    if (
      selectionStatus === "packaging" ||
      packagingEpochRef.current === selectionLoadEpochRef.current
    ) {
      // The copy is a short atomic publish; let it finish rather than hide it.
      return;
    }
    // Invalidate an in-flight raw-event read so cancelling cannot reopen or
    // repopulate this selection surface after it has disappeared.
    selectionLoadEpochRef.current += 1;
    setSelectionOpen(false);
    setSelectionTurns([]);
    setSelectedTurns(new Set());
    setSelectionStatus("idle");
    setSelectionError(null);
  };

  const openContextSelection = useCallback(async () => {
    if (
      !localRuntime ||
      !engineSessionId ||
      !onContextPackageCreated ||
      displayMessages !== undefined ||
      liveTurnActive ||
      selectionOpen
    )
      return;
    const loadEpoch = ++selectionLoadEpochRef.current;
    setSelectionOpen(true);
    setSelectionStatus("loading");
    setSelectionError(null);
    setIncludeToolHistory(false);
    try {
      const raw = await window.codeshell.getSessionRawEvents(engineSessionId);
      if (loadEpoch !== selectionLoadEpochRef.current) return;
      setSelectionTurns(buildSelectableContextTurns(raw, false));
      setSelectedTurns(new Set());
    } catch (error) {
      if (loadEpoch !== selectionLoadEpochRef.current) return;
      setSelectionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (loadEpoch === selectionLoadEpochRef.current) setSelectionStatus("idle");
    }
  }, [
    engineSessionId,
    liveTurnActive,
    onContextPackageCreated,
    displayMessages,
    selectionOpen,
    localRuntime,
  ]);

  useEffect(() => {
    if (
      contextSelectionRequest === undefined ||
      contextSelectionRequestRef.current === contextSelectionRequest
    ) {
      return;
    }
    contextSelectionRequestRef.current = contextSelectionRequest;
    void openContextSelection();
  }, [contextSelectionRequest, openContextSelection]);

  const chooseTurn = (index: number) => {
    if (
      !selectionAligned ||
      selectionStatus !== "idle" ||
      packagingEpochRef.current === selectionLoadEpochRef.current
    )
      return;
    setSelectedTurns((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  };

  const createContextPackage = async () => {
    if (
      !localRuntime ||
      !engineSessionId ||
      !selectionAligned ||
      selectedTurns.size === 0 ||
      selectionStatus !== "idle" ||
      packagingEpochRef.current === selectionLoadEpochRef.current
    )
      return;
    const operationEpoch = selectionLoadEpochRef.current;
    packagingEpochRef.current = operationEpoch;
    const sourceSessionId = engineSessionId;
    const operationIsCurrent = () =>
      operationEpoch === selectionLoadEpochRef.current &&
      sourceSessionId === currentSessionIdRef.current;
    setSelectionStatus("packaging");
    setSelectionError(null);
    try {
      const result = await window.codeshell.forkSession({
        sourceSessionId,
        mode: "selection",
        ranges: selectedTurnRanges(selectionTurns, selectedTurns),
        includeToolHistory,
      });
      if (result.mode !== "selection") throw new Error("Unexpected fork response");
      const selectedTitle = selectionTurns[Math.min(...selectedTurns)]?.preview.trim();
      await onContextPackageCreated?.(
        selectedTitle && !result.titleSuggestion
          ? { ...result, titleSuggestion: selectedTitle.slice(0, 60) }
          : result,
        { shouldActivate: operationIsCurrent },
      );
      if (!operationIsCurrent()) return;
      setSelectionOpen(false);
    } catch (error) {
      if (!operationIsCurrent()) return;
      setSelectionError(error instanceof Error ? error.message : String(error));
    } finally {
      if (packagingEpochRef.current === operationEpoch) packagingEpochRef.current = null;
      if (operationIsCurrent()) setSelectionStatus("idle");
    }
  };

  const selectedTurnCount = selectedTurns.size;
  const selectedHandoffChars = selectionTurns.reduce((total, turn, index) => {
    if (!selectedTurns.has(index)) return total;
    return total + (includeToolHistory ? turn.handoffChars : turn.conversationChars);
  }, 0);
  const handoffOverLimit =
    handoffCharLimit !== undefined && selectedHandoffChars > handoffCharLimit;

  // Two-level fold (see messages/streamGroups.ts):
  //   - level 1: adjacent tool calls → ToolGroup
  //   - level 2: per turn, first-tool..last-tool span → TurnProcessGroup.
  //     The most recent turn is "live" iff the engine is currently
  //     streaming; that's the only one whose header ticker keeps
  //     advancing, and the only one that defaults to open.
  // Build the folded list, then reconcile group objects against the previous
  // render so unchanged ToolGroup/TurnProcessGroup wrappers keep a stable
  // reference — that's what lets their React.memo actually skip work on the
  // 50ms stream batches. prevItemsRef survives renders; the useMemo only
  // recomputes when messages/liveTurnActive change.
  const baseStreamMessages = selectionOpen ? messages : (displayMessages ?? messages);
  const filePaths = useChatFilePaths(
    localRuntime && rootStatus === "ok" ? engineSessionId : null,
    rootId,
    cwd,
    historyKey,
  );
  const changes = useMemo(
    () => baseStreamMessages.filter((row) => row.kind === "files_changed").map((row) => row.files),
    [baseStreamMessages],
  );
  useChangedFiles(filePaths, changes);
  // Context selection aligns raw turns; ordinary reading draws each blocking
  // question at its recorded call (see askUserToolProjection).
  const streamMessages = useMemo(
    () =>
      selectionOpen
        ? baseStreamMessages
        : (projectAskUserToolCards(baseStreamMessages, t) as Message[]),
    [baseStreamMessages, selectionOpen, t],
  );
  const previousAnswersRef = useRef<AskUserAnswerProjection | undefined>(undefined);
  const questionAnswers = useMemo(() => {
    const projection = projectAskUserAnswers(streamMessages, previousAnswersRef.current);
    previousAnswersRef.current = projection;
    return projection;
  }, [streamMessages]);
  const prevItemsRef = useRef<StreamItem[]>([]);
  const items = useMemo(
    () =>
      timePhase(
        "stream.build",
        () => {
          const built = buildStreamItems(streamMessages, { liveTurnActive });
          const reconciled = reconcileStreamItems(prevItemsRef.current, built);
          prevItemsRef.current = reconciled;
          // Post-pass: collapse runs of ≥2 sibling sub-agents into a summary
          // card. Runs after reconcile so it reads the latest AgentMessage
          // refs and a live agent's rollup stats stay fresh each rebuild.
          return foldAgentGroups(reconciled);
        },
        () => ({ msgs: streamMessages.length }),
      ),
    [streamMessages, liveTurnActive],
  );
  const displayGroups = useMemo(
    () =>
      selectionOpen
        ? alignContextSelectionGroups(groupStreamItemsIntoContextTurns(items), selectionTurns)
        : null,
    [items, selectionOpen, selectionTurns],
  );
  const selectionAligned = displayGroups !== null;

  const renderStreamItem = useCallback(
    (m: RenderedStreamItem): React.ReactNode => {
      if (m.kind === "turn_process_group") {
        return (
          <TurnProcessGroupCard
            key={m.id}
            group={m}
            turnEpoch={turnEpoch}
            cwd={cwd}
            sessionId={localRuntime ? engineSessionId : undefined}
            sessionMainRootId={rootId}
            rootStatus={rootStatus}
            onExtendGoal={onExtendGoal}
            questionAnswers={questionAnswers}
          />
        );
      }
      if (m.kind === "tool_group") {
        return (
          <ToolGroupCard
            key={m.id}
            group={m}
            turnEpoch={turnEpoch}
            cwd={cwd}
            sessionId={localRuntime ? engineSessionId : undefined}
            sessionMainRootId={rootId}
            rootStatus={rootStatus}
          />
        );
      }
      if (m.kind === "agent_group") {
        return <AgentGroupCard key={m.id} group={m} />;
      }
      switch (m.kind) {
        case "tool":
          return (
            <ToolCard
              key={m.id}
              message={m}
              turnEpoch={turnEpoch}
              cwd={cwd}
              sessionId={localRuntime ? engineSessionId : undefined}
              sessionMainRootId={rootId}
              rootStatus={rootStatus}
            />
          );
        case "user": {
          const answer = questionAnswers.answersByUserId.get(m.id);
          if (answer) {
            return <AskUserMessageView key={m.id} message={answer} onAnswer={NOOP_ON_ANSWER} />;
          }
          return (
            <UserMessageView key={m.id} message={m} localRuntime={localRuntime} onZoom={openZoom} />
          );
        }
        case "assistant":
          return (
            <AssistantMessageView
              key={m.id}
              message={m}
              cwd={cwd ?? null}
              sessionId={localRuntime ? engineSessionId : undefined}
              sessionMainRootId={rootId}
              rootStatus={rootStatus}
            />
          );
        case "thinking":
          return <ThinkingMessageView key={m.id} message={m} />;
        case "agent":
          return <AgentMessageView key={m.id} message={m} />;
        case "task_list":
          return null;
        case "context_boundary":
          return (
            <ContextBoundaryView
              key={m.id}
              message={m}
              cwd={cwd}
              sessionId={localRuntime ? engineSessionId : undefined}
              sessionMainRootId={rootId}
              rootStatus={rootStatus}
            />
          );
        case "goal_progress":
          return (
            <GoalProgressView
              key={m.id}
              message={m}
              sessionId={localRuntime ? engineSessionId : undefined}
              onExtend={onExtendGoal}
            />
          );
        case "ask_user":
          // Unanswered questions are pinned above the composer (ChatView); the
          // stream keeps the answer at its user echo when that echo is present.
          return m.answer !== undefined && !questionAnswers.hiddenAskIds.has(m.id) ? (
            <AskUserMessageView key={m.id} message={m} onAnswer={NOOP_ON_ANSWER} />
          ) : null;
        case "system":
          if (m.text.trim() === "") return null;
          return (
            <div key={m.id} className="px-4 py-1 text-center text-xs text-muted-foreground">
              {m.text}
            </div>
          );
        case "files_changed":
          return (
            <FilesChangedCard
              key={m.id}
              message={m}
              cwd={cwd ?? null}
              sessionId={localRuntime ? (engineSessionId ?? null) : null}
              isLatest={localRuntime && !readOnly && m.id === lastFilesChangedId}
            />
          );
        case "turn_end":
          return <TurnEndMessageView key={m.id} message={m} />;
        case "turn_usage":
          return <TurnUsageMessageView key={m.id} message={m} />;
      }
    },
    [
      cwd,
      engineSessionId,
      lastFilesChangedId,
      localRuntime,
      onExtendGoal,
      openZoom,
      questionAnswers,
      readOnly,
      rootId,
      rootStatus,
      turnEpoch,
    ],
  );

  // Draft edits, trailing controls and scroll-follow state can rerender the
  // stream shell without changing history. Reuse the row elements in that case.
  const showingSubagent = localRuntime && selectedSubagent !== null;
  const sessionKey = historyKey ?? engineSessionId ?? null;
  const preview = displayMessages !== undefined;
  const [pageStart, setPageStart] = useState<{ sessionKey: string | null; rowId: string }>();
  const earlierRequestRef = useRef<{
    sessionKey: string | null;
    firstRow: string | undefined;
    rowCount: number;
    pending: boolean;
  } | null>(null);
  const diskRequest = earlierRequestRef.current;
  const diskPrepended =
    diskRequest?.sessionKey === sessionKey &&
    !preview &&
    items.length > 0 &&
    diskRequest.firstRow !== items[0]!.id;
  const heldIndex =
    pageHistory && !preview && pageStart?.sessionKey === sessionKey
      ? items.findIndex((item) => item.id === pageStart.rowId)
      : -1;
  let visibleStart = 0;
  if (pageHistory || preview) {
    if (diskPrepended) {
      // Legacy disk paging can supply older rows after the grouped window
      // has reached its start. Reveal one page of the newly read rows now.
      const formerStart = heldIndex >= 0 ? heldIndex : items.length - diskRequest.rowCount;
      visibleStart = Math.max(0, formerStart - HISTORY_PAGE_ROWS);
    } else {
      visibleStart = heldIndex >= 0 ? heldIndex : Math.max(0, items.length - HISTORY_PAGE_ROWS);
    }
  }
  const oldestRow = items[visibleStart]?.id;
  useLayoutEffect(() => {
    if (
      diskRequest &&
      (diskRequest.sessionKey !== sessionKey || preview || history?.failed || diskPrepended)
    ) {
      earlierRequestRef.current = null;
    }
    setPageStart((previous) => {
      const current = !preview && previous?.sessionKey === sessionKey ? previous : undefined;
      if (!pageHistory || selectionOpen || showingSubagent || preview || oldestRow === undefined) {
        return current;
      }
      // Pin the start of the page through appends and settle a disk prepend
      // before paint, so the next render cannot hide the rows again.
      return current?.rowId === oldestRow ? current : { sessionKey, rowId: oldestRow };
    });
  }, [
    diskPrepended,
    diskRequest,
    history?.failed,
    oldestRow,
    pageHistory,
    preview,
    selectionOpen,
    sessionKey,
    showingSubagent,
  ]);

  const hasEarlierRows = pageHistory && !preview && visibleStart > 0;
  const automaticAttemptRef = useRef<{
    sessionKey: string | null;
    rowId: string | undefined;
  } | null>(null);
  useLayoutEffect(() => {
    automaticAttemptRef.current = null;
  }, [sessionKey]);
  function requestEarlier(automatic: boolean) {
    if (selectionOpen || showingSubagent || preview) return;
    const canReadDisk =
      history &&
      !history.loading &&
      !history.limitReached &&
      (automatic ? history.hasMore && !history.failed : history.hasMore || history.failed);
    if (!hasEarlierRows && !canReadDisk) return;
    if (earlierRequestRef.current?.sessionKey === sessionKey && earlierRequestRef.current.pending) {
      return;
    }
    const attempted = automaticAttemptRef.current;
    if (automatic && attempted?.sessionKey === sessionKey && attempted.rowId === oldestRow) return;
    automaticAttemptRef.current = { sessionKey, rowId: oldestRow };

    const el = ref.current;
    if (el) {
      const viewportTop = el.getBoundingClientRect().top;
      // Requests are made at the head of the list. Hold the first row the
      // reader can see rather than assuming the new page has a fixed height.
      let row = el.firstElementChild?.firstElementChild;
      while (row) {
        if (
          row instanceof HTMLElement &&
          row.hasAttribute("data-chat-history-row") &&
          row.getBoundingClientRect().bottom > viewportTop
        ) {
          holdHistoryAnchor(row);
          break;
        }
        row = row.nextElementSibling;
      }
    }
    if (hasEarlierRows) {
      setPageStart({ sessionKey, rowId: items[Math.max(0, visibleStart - HISTORY_PAGE_ROWS)]!.id });
      return;
    }
    const request = { sessionKey, firstRow: items[0]?.id, rowCount: items.length, pending: true };
    earlierRequestRef.current = request;
    void history
      ?.loadEarlier()
      .catch(() => undefined)
      .finally(() => {
        request.pending = false;
      });
  }

  const { ref, showJump, scrollToBottom, preserveScrollOnChange, holdHistoryAnchor } =
    useStickToBottom<HTMLDivElement>({
      trigger: buildScrollTrigger(streamMessages, liveTurnActive, trailingKey),
      jumpKey: sessionKey,
      sendEpoch,
      historyStartKey: oldestRow,
      onReadEarlier: hasEarlierRows || history?.hasMore ? () => requestEarlier(true) : undefined,
    });

  const showHistoryControl = !preview && (hasEarlierRows || history?.hasMore || history?.failed);
  const normalRows = useMemo(() => {
    if (selectionOpen || showingSubagent) return null;
    return items.slice(visibleStart).map((item, index) => (
      <div
        key={`vc-${item.id}`}
        data-chat-history-row={item.id}
        className={
          visibleStart + index < items.length - LIVE_TAIL_UNCONTAINED ? "cs-stream-item" : undefined
        }
      >
        {renderStreamItem(item)}
      </div>
    ));
  }, [items, renderStreamItem, selectionOpen, showingSubagent, visibleStart]);

  if (localRuntime && selectedSubagent) {
    return <SubagentSessionDetail {...selectedSubagent} onBack={() => setSelectedSubagent(null)} />;
  }

  const stream = (
    <DriveAgentJobsLoader
      sessionId={localRuntime ? engineSessionId : undefined}
      messages={messages}
    >
      <div className="relative flex min-w-0 max-w-full flex-1 flex-col overflow-hidden">
        {selectionOpen && (
          <div className="shrink-0 border-b border-border/60 bg-card/40 px-4 py-3">
            <div className="mx-auto flex max-w-3xl items-start gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-primary/10 bg-primary/5 text-primary">
                <Forward size={17} aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold leading-5 text-foreground">
                  {t("chat.contextPackage.title")}
                </h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  {t("chat.contextPackage.hint")}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 shrink-0 rounded-lg text-muted-foreground"
                aria-label={t("chat.contextPackage.cancelAria")}
                title={t("chat.contextPackage.cancel")}
                onClick={closeContextSelection}
              >
                <X size={16} aria-hidden="true" />
              </Button>
            </div>
          </div>
        )}
        <div
          className="min-h-0 min-w-0 max-w-full flex-1 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]"
          ref={ref}
        >
          <div className="cs-chat-transcript w-full min-w-0">
            {!selectionOpen && showHistoryControl && (
              <div className="flex flex-col items-center gap-1 px-4 py-3" data-chat-history-control>
                {!hasEarlierRows && history?.failed && (
                  <span role="status" className="text-xs text-muted-foreground">
                    {t("chat.historyLoadFailed")}
                  </span>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!hasEarlierRows && (history?.loading || history?.limitReached)}
                  onClick={() => requestEarlier(false)}
                >
                  {!hasEarlierRows && history?.loading && (
                    <Loader2 className="mr-2 size-3.5 animate-spin" />
                  )}
                  {t(
                    hasEarlierRows
                      ? "chat.loadEarlierHistory"
                      : history?.limitReached
                        ? "chat.historyPreviewLimit"
                        : history?.loading
                          ? "chat.loadingEarlierHistory"
                          : history?.failed
                            ? "chat.retryHistory"
                            : "chat.loadEarlierHistory",
                  )}
                </Button>
              </div>
            )}
            {selectionOpen &&
              (selectionStatus === "loading" ||
                selectionTurns.length === 0 ||
                !selectionAligned) && (
                <div
                  className={
                    "cs-context-selection-state" +
                    (selectionError && selectionStatus !== "loading"
                      ? " cs-context-selection-state-error"
                      : "")
                  }
                >
                  {(!selectionError || selectionStatus === "loading") && (
                    <span className="mb-3 flex size-11 items-center justify-center rounded-2xl border border-border/70 bg-card text-muted-foreground">
                      {selectionStatus === "loading" ? (
                        <Loader2
                          size={20}
                          className="animate-spin text-primary"
                          aria-hidden="true"
                        />
                      ) : (
                        <MessageSquare size={20} aria-hidden="true" />
                      )}
                    </span>
                  )}
                  <p
                    className="text-sm font-medium text-foreground"
                    role={selectionStatus === "loading" ? "status" : undefined}
                  >
                    {t(
                      selectionStatus === "loading"
                        ? "chat.contextPackage.loading"
                        : !selectionAligned && selectionTurns.length > 0
                          ? "chat.contextPackage.alignRequired"
                          : selectionError
                            ? "chat.contextPackage.readFailed"
                            : "chat.contextPackage.empty",
                    )}
                  </p>
                  {selectionStatus !== "loading" &&
                    !selectionError &&
                    selectionTurns.length === 0 && (
                      <p className="mt-2 max-w-64 text-xs leading-5 text-muted-foreground">
                        {t("chat.contextPackage.emptyHint")}
                      </p>
                    )}
                </div>
              )}
            {selectionOpen &&
              selectionStatus !== "loading" &&
              selectionTurns.length > 0 &&
              displayGroups?.map((group) => {
                const index = group.selectionIndex;
                if (index === null) {
                  return (
                    <React.Fragment key={group.key}>
                      {group.items.map(renderStreamItem)}
                    </React.Fragment>
                  );
                }
                const turn = selectionTurns[index];
                const selected = selectedTurns.has(index);
                const selectable = !!turn;
                return (
                  <div
                    key={group.key}
                    className="cs-context-turn"
                    data-context-turn-selected={selected ? "true" : "false"}
                  >
                    {selectable && (
                      <button
                        type="button"
                        className="cs-context-turn-heading"
                        aria-label={t("chat.contextPackage.turnAria", {
                          number: turn.turnNumber + 1,
                        })}
                        aria-pressed={selected}
                        data-context-turn-index={index}
                        disabled={selectionStatus !== "idle"}
                        onClick={() => chooseTurn(index)}
                      >
                        <span
                          className={
                            "flex size-6 shrink-0 items-center justify-center rounded-lg border " +
                            (selected
                              ? "border-primary/70 bg-primary/10 text-primary"
                              : "border-border bg-background text-muted-foreground")
                          }
                          aria-hidden="true"
                        >
                          {selected && <Check size={14} strokeWidth={2.5} />}
                        </span>
                        <span className="min-w-0 flex-1 text-left">
                          <span className="block text-xs font-medium text-foreground">
                            {t("chat.contextPackage.turnLabel", { number: turn.turnNumber + 1 })}
                          </span>
                          <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">
                            {t("chat.contextPackage.turnIncludesReply")}
                          </span>
                        </span>
                        {selected && (
                          <span className="shrink-0 rounded-md bg-primary/10 px-2 py-1 text-[10px] font-medium text-primary">
                            {t("chat.contextPackage.turnSelected")}
                          </span>
                        )}
                      </button>
                    )}
                    <div className="min-w-0 py-1">{group.items.map(renderStreamItem)}</div>
                  </div>
                );
              })}
            {normalRows}
            {liveTurnActive && <LiveActivityLine messages={messages} running={liveTurnActive} />}
            {trailing}
          </div>
        </div>
        {selectionOpen && (
          <div className="cs-context-selection-footer shrink-0 border-t border-border/60 bg-card/50 px-4 py-3">
            <div className="mx-auto max-w-3xl">
              {selectionError && (
                <div
                  className="mb-3 max-h-20 overflow-y-auto rounded-xl border border-status-err/20 bg-status-err/5 px-3 py-2 text-xs leading-5 text-status-err [overflow-wrap:anywhere]"
                  role="alert"
                >
                  {t("chat.contextPackage.failed", { error: selectionError })}
                </div>
              )}
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 basis-48">
                  <div
                    className="flex items-center gap-2 text-xs font-medium text-foreground"
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                  >
                    <MessageSquare
                      size={14}
                      className="shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    {t("chat.contextPackage.selected", { count: selectedTurnCount })}
                    {selectionStatus === "packaging" && (
                      <span className="sr-only">{t("chat.contextPackage.packaging")}</span>
                    )}
                  </div>
                  <p className="mt-1 text-[11px] leading-4 text-muted-foreground">
                    {t(
                      selectedTurns.size === 0 && onSummarizeToNewSession
                        ? "chat.contextPackage.summaryHint"
                        : "chat.contextPackage.selectionHint",
                    )}
                  </p>
                  {selectedTurnCount > 0 && (
                    <label className="mt-2 flex w-fit cursor-pointer items-center gap-2 text-xs text-foreground">
                      <input
                        type="checkbox"
                        className="size-3.5 shrink-0 accent-primary"
                        checked={includeToolHistory}
                        disabled={selectionStatus !== "idle"}
                        onChange={(event) => setIncludeToolHistory(event.currentTarget.checked)}
                      />
                      {t("chat.contextPackage.includeToolHistory")}
                    </label>
                  )}
                  {handoffOverLimit && (
                    <p className="mt-1 text-[11px] leading-4 text-amber-600" role="alert">
                      {t("chat.contextPackage.overLimit", {
                        selected: Math.ceil(selectedHandoffChars / 1000),
                        limit: Math.floor(handoffCharLimit / 1000),
                      })}
                    </p>
                  )}
                </div>
                <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
                  <Button type="button" variant="ghost" size="sm" onClick={closeContextSelection}>
                    {t("chat.contextPackage.cancel")}
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    className="gap-1.5 rounded-lg bg-primary/5"
                    data-context-action="merge"
                    aria-busy={selectionStatus === "packaging"}
                    disabled={
                      selectionStatus !== "idle" ||
                      (selectedTurns.size === 0 ? !onSummarizeToNewSession : !selectionAligned)
                    }
                    onClick={() => {
                      if (selectedTurns.size > 0) return void createContextPackage();
                      closeContextSelection();
                      onSummarizeToNewSession?.();
                    }}
                  >
                    {selectionStatus === "packaging" ? (
                      <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                    ) : (
                      <Forward size={14} aria-hidden="true" />
                    )}
                    {selectionStatus === "packaging"
                      ? t("chat.contextPackage.packaging")
                      : selectedTurns.size === 0 && onSummarizeToNewSession
                        ? t("chat.contextPackage.summarize")
                        : t("chat.contextPackage.create")}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}
        {!selectionOpen && showJump && (
          <Button
            type="button"
            variant="solid"
            size="icon"
            onClick={scrollToBottom}
            aria-label={t("chat.stream.jumpToBottomAria")}
            title={t("chat.stream.jumpToBottomTitle")}
            className="absolute bottom-4 right-4 h-9 w-9 rounded-full shadow-md"
          >
            <ChevronDown className="h-4 w-4" />
          </Button>
        )}
        {zoomed && (
          <Lightbox
            items={zoomed.items}
            index={zoomed.index}
            src={zoomed.items[zoomed.index]?.src ?? ""}
            alt={zoomed.items[zoomed.index]?.alt ?? "image"}
            name={zoomed.items[zoomed.index]?.name}
            onClose={() => setZoomed(null)}
          />
        )}
      </div>
    </DriveAgentJobsLoader>
  );
  return (
    <SubagentNavigationContext.Provider value={subagentNavigation}>
      <TranscriptScrollContext.Provider value={preserveScrollOnChange}>
        <ChatFilePathsContext.Provider value={filePaths}>{stream}</ChatFilePathsContext.Provider>
      </TranscriptScrollContext.Provider>
    </SubagentNavigationContext.Provider>
  );
}
