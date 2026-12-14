import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { PetChatAttachment } from "../shared/pet-chat-attachments";
import { carryGoalClock } from "./goalClock";
import { timePhase } from "./perf";
import { applyTranscriptStreamEvent } from "./transcripts";
import { mergeHistoryIntoLive } from "./automation/hydrateOrder";
import { reduceTranscriptHydration } from "./transcriptHydration";
import type { SequencedStreamEvent } from "./streamCoalescer";
import {
  INITIAL_STATE,
  appendAskUserMessage,
  appendTurnEndMessage,
  appendUserMessage,
  markAskUserAnswered,
  removePendingSteerMessages,
  type ActiveGoal,
  type AskUserOption,
  type MessagesReducerState,
} from "./types";

export type TranscriptsMap = Record<string, MessagesReducerState>;

export type TranscriptsAction =
  | {
      type: "user_message";
      bucket: string;
      text: string;
      isGoal?: boolean;
      injected?: boolean;
      steerId?: string;
      clientMessageId?: string;
      pending?: boolean;
      attachments?: PetChatAttachment[];
    }
  | { type: "stream"; bucket: string; event: StreamEvent }
  | {
      type: "stream_batch";
      bucket: string;
      events: StreamEvent[];
      maxSeq?: number;
      epoch?: string;
      raw?: SequencedStreamEvent[];
    }
  | {
      type: "hydrate_begin";
      bucket: string;
      token: number;
      sessionId?: string;
      reset?: boolean;
      suspended?: boolean;
    }
  | { type: "hydrate_cancel"; bucket: string; token: number }
  | {
      /** Apply an authoritative goalGet result after an optimistic RPC failed.
       *  `expected` fences this rollback against a newer local/stream update. */
      type: "goal_reconcile";
      bucket: string;
      expected: Pick<ActiveGoal, "goalId" | "revision"> | null;
      goal: ActiveGoal | null;
      /** Hydration lookups pin identity; optimistic UI mutations leave these absent. */
      sessionId?: string;
      epoch?: string | null;
    }
  | { type: "hydrate"; bucket: string; state: MessagesReducerState }
  | {
      type: "hydrate_history";
      bucket: string;
      state: MessagesReducerState;
      history: MessagesReducerState;
      /** Original cache prefix for snapshot replay; history is then merged afterwards. */
      replayBase?: MessagesReducerState;
      goalAtStart: ActiveGoal | null;
      token?: number;
      snapshot?: SequencedStreamEvent[];
      epoch?: string;
      sessionId?: string;
      /** Exact v2 prefix; its cursor also fences buffered live output. */
      outputCursor?: string;
      /** Display-only fallback; cancellation must not make it a saveable cache. */
      incomplete?: boolean;
    }
  | { type: "evict"; bucket: string }
  | { type: "evict_if_unchanged"; bucket: string; state: MessagesReducerState }
  | { type: "remove_pending_steers"; bucket: string; steerIds: string[] }
  | {
      type: "ask_user";
      bucket: string;
      requestId: string;
      toolCallId?: string;
      engineSessionId?: string;
      source?: "external-runtime";
      expiresAt?: number;
      question: string;
      header?: string;
      options?: AskUserOption[];
      multiSelect: boolean;
      optionsOnly?: boolean;
      maxAnswerLength?: number;
      asynchronous?: boolean;
      keepWaitable?: boolean;
      skippable?: boolean;
    }
  | { type: "ask_user_answered"; bucket: string; requestId: string; answer: string }
  /** Local system line in one bucket; a repeated id is ignored, never duplicated. */
  | { type: "system_notice"; bucket: string; id: string; text: string }
  | {
      type: "turn_end";
      bucket: string;
      reason: "stopped" | "timeout" | "error";
      elapsedMs?: number;
      detail?: string;
    };

export function transcriptsReducer(map: TranscriptsMap, action: TranscriptsAction): TranscriptsMap {
  return reduceTranscriptHydration(map, action, reduceTranscriptAction);
}

function reduceTranscriptAction(map: TranscriptsMap, action: TranscriptsAction): TranscriptsMap {
  if (action.type === "evict" || action.type === "evict_if_unchanged") {
    if (action.type === "evict_if_unchanged" && map[action.bucket] !== action.state) return map;
    if (!(action.bucket in map)) return map;
    const next = { ...map };
    delete next[action.bucket];
    return next;
  }
  if (action.type === "hydrate_history") {
    const current = map[action.bucket];
    const state = current ? mergeHistoryIntoLive(action.history, current) : action.state;
    return {
      ...map,
      [action.bucket]:
        current && current.activeGoal === action.goalAtStart
          ? { ...state, activeGoal: action.state.activeGoal }
          : state,
    };
  }
  if (action.type === "hydrate") {
    const current = map[action.bucket];
    // Protect ALL local steer bubbles (not just still-pending ones) from a
    // lagging snapshot. A steer that steer_injected already confirmed
    // (pending:false) can still be missing from a hydrate whose disk read
    // happened before core appended it — the old pending-only guard let that
    // wholesale-replace wipe it (session s-mr8s3w5i loss bug). Now core
    // persists the steerId (plan A), so the snapshot replays the same bubble
    // with the same id → we keep the server copy and drop the local one
    // (no dup); only a steer the snapshot still LACKS is re-appended (no loss).
    const localUserIntents = (current?.messages ?? []).flatMap((m) =>
      m.kind === "user" && (m.steerId || m.clientMessageId) ? [m] : [],
    );
    if (localUserIntents.length === 0) return { ...map, [action.bucket]: action.state };
    const existingSteerIds = new Set(
      action.state.messages.flatMap((m) => (m.kind === "user" && m.steerId ? [m.steerId] : [])),
    );
    const existingClientIds = new Set(
      action.state.messages.flatMap((m) =>
        m.kind === "user" && m.clientMessageId ? [m.clientMessageId] : [],
      ),
    );
    const missing = localUserIntents.filter((m) => {
      if (m.clientMessageId && existingClientIds.has(m.clientMessageId)) return false;
      if (m.steerId && existingSteerIds.has(m.steerId)) return false;
      return true;
    });
    return {
      ...map,
      [action.bucket]:
        missing.length === 0
          ? action.state
          : { ...action.state, messages: [...action.state.messages, ...missing] },
    };
  }
  const current = map[action.bucket] ?? INITIAL_STATE;
  let next: MessagesReducerState;
  switch (action.type) {
    case "user_message":
      next = appendUserMessage(
        current,
        action.text,
        Date.now(),
        action.isGoal,
        action.injected,
        action.steerId,
        action.pending,
        action.clientMessageId,
        action.attachments,
      );
      break;
    case "remove_pending_steers":
      next = removePendingSteerMessages(current, action.steerIds);
      break;
    case "ask_user":
      next = appendAskUserMessage(current, {
        requestId: action.requestId,
        ...(action.toolCallId ? { toolCallId: action.toolCallId } : {}),
        engineSessionId: action.engineSessionId,
        source: action.source,
        expiresAt: action.expiresAt,
        question: action.question,
        header: action.header,
        options: action.options,
        multiSelect: action.multiSelect,
        optionsOnly: action.optionsOnly,
        ...(action.maxAnswerLength !== undefined
          ? { maxAnswerLength: action.maxAnswerLength }
          : {}),
        asynchronous: action.asynchronous,
        keepWaitable: action.keepWaitable,
        skippable: action.skippable,
      });
      break;
    case "ask_user_answered":
      next = markAskUserAnswered(current, action.requestId, action.answer);
      break;
    case "system_notice":
      if (current.messages.some((m) => m.kind === "system" && m.id === action.id)) return map;
      next = {
        ...current,
        messages: [...current.messages, { kind: "system", id: action.id, text: action.text }],
      };
      break;
    case "turn_end":
      next = appendTurnEndMessage(current, action.reason, action.elapsedMs, action.detail);
      break;
    case "stream":
      next = applyTranscriptStreamEvent(current, action.event);
      break;
    case "stream_batch": {
      // Fold the whole 50ms batch into one new state so the list re-renders
      // once per window, not once per event. applyStreamEvent returns the
      // same ref when an event is a no-op, so an all-no-op batch leaves
      // `next === current` and the dispatch below bails out.
      next = timePhase(
        "reducer.batch",
        () => {
          let acc =
            action.epoch && action.epoch !== current.snapshotEpoch
              ? {
                  ...current,
                  snapshotSeq: 0,
                  snapshotEpoch: action.epoch,
                  streamingAssistantId: null,
                  streamingThinkingId: null,
                  agentMessageIndex: {},
                  activeAgents: {},
                  streamRuns: undefined,
                  activeStreamRunKey: undefined,
                }
              : current;
          for (const ev of action.events) acc = applyTranscriptStreamEvent(acc, ev);
          if (action.maxSeq !== undefined && action.maxSeq > acc.snapshotSeq) {
            acc = { ...acc, snapshotSeq: action.maxSeq };
          }
          const durableCursor = action.raw?.at(-1)?.event.outputCursor;
          if (durableCursor) acc = { ...acc, outputCursor: durableCursor };
          return acc;
        },
        () => ({ events: action.events.length, msgs: current.messages.length }),
      );
      break;
    }
    case "goal_reconcile": {
      if (
        (action.sessionId !== undefined && current.sessionId !== action.sessionId) ||
        (action.epoch !== undefined && (current.snapshotEpoch ?? null) !== action.epoch)
      )
        return map;
      const active = current.activeGoal;
      const expectedMatches =
        action.expected === null
          ? active === null
          : active !== null &&
            active.goalId === action.expected.goalId &&
            active.revision === action.expected.revision;
      if (!expectedMatches) return map;
      // A control round-trip does not carry goal accounting; keep this goal's clock.
      next = {
        ...current,
        activeGoal: action.goal && carryGoalClock(active, action.goal),
      };
      break;
    }
    default:
      next = current;
  }
  if (next === current) return map;
  return { ...map, [action.bucket]: next };
}
