import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { PetChatAttachment } from "../shared/pet-chat-attachments";
import { timePhase } from "./perf";
import { applyTranscriptStreamEvent } from "./transcripts";
import type { SequencedStreamEvent } from "./streamCoalescer";
import {
  INITIAL_STATE,
  appendAskUserMessage,
  appendTurnEndMessage,
  appendUserMessage,
  markAskUserAnswered,
  type AskUserOption,
  type MessagesReducerState,
} from "./types";

/** Quick-chat transcripts by bucket. The main chat reads its history from the Session client. */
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
  | { type: "hydrate"; bucket: string; state: MessagesReducerState }
  | { type: "evict"; bucket: string }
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
  | {
      type: "turn_end";
      bucket: string;
      reason: "stopped" | "timeout" | "error";
      elapsedMs?: number;
      detail?: string;
    };

export function transcriptsReducer(map: TranscriptsMap, action: TranscriptsAction): TranscriptsMap {
  if (action.type === "evict") {
    if (!(action.bucket in map)) return map;
    const next = { ...map };
    delete next[action.bucket];
    return next;
  }
  if (action.type === "hydrate") return { ...map, [action.bucket]: action.state };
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
    default:
      next = current;
  }
  if (next === current) return map;
  return { ...map, [action.bucket]: next };
}
