import type {
  AskUserMessage,
  AskUserOption,
  Message,
  ToolMessage,
  UserMessage,
} from "../messageTypes";
import type { TFunction } from "../i18n/I18nProvider";
import { answerEnvelopePrefix, answerRequestId } from "./askUserAnswerProjection";

/** The blocking tool waits for and records its answer. */
const BLOCKING_QUESTION_TOOL = "AskUserQuestion";
/** The asynchronous tool records only its request; the answer is a later user message. */
const ASYNC_QUESTION_TOOL = "AskUserQuestionAsync";

/**
 * Presentation only: draw model questions from their recorded calls, so a
 * reload or eviction that dropped the live card loses neither the question
 * nor its place.
 *
 * - A blocking question is drawn at its call, before the reply that used the
 *   answer. The live card and the recorded call are one question when the
 *   card names the call.
 * - An answered asynchronous question is rebuilt from its call and the later
 *   answer message (paired by request id); `projectAskUserAnswers` then draws
 *   it at that answer, exactly as it does for a live card.
 *
 * A call recorded without an outcome (older history, hosts that do not report
 * one) stays an ordinary tool row; model-facing text is never parsed.
 */
export function projectAskUserToolCards(
  messages: readonly Message[],
  t: TFunction,
): readonly Message[] {
  let blockingTools: Set<string> | undefined;
  let asyncRequests: Set<string> | undefined;
  for (const message of messages) {
    if (message.kind !== "tool") continue;
    if (message.toolName === BLOCKING_QUESTION_TOOL) (blockingTools ??= new Set()).add(message.id);
    else if (message.toolName === ASYNC_QUESTION_TOOL && message.question?.status === "asked")
      (asyncRequests ??= new Set()).add(message.question.requestId);
  }
  if (!blockingTools && !asyncRequests) return messages;

  const live = new Map<string, AskUserMessage | null>();
  const askedRequests = new Set<string>();
  const answers = new Map<string, UserMessage | null>();
  for (const message of messages) {
    if (message.kind === "ask_user") {
      askedRequests.add(message.requestId);
      if (!message.toolCallId || !blockingTools?.has(message.toolCallId)) continue;
      // Two cards naming one call are ambiguous; keep both where they are.
      live.set(message.toolCallId, live.has(message.toolCallId) ? null : message);
    } else if (asyncRequests && message.kind === "user" && !message.pending) {
      const requestId = answerRequestId(message);
      if (requestId && asyncRequests.has(requestId))
        answers.set(requestId, answers.has(requestId) ? null : message);
    }
  }

  const out: Message[] = [];
  let changed = false;
  for (const message of messages) {
    if (message.kind === "ask_user" && message.toolCallId && live.get(message.toolCallId)) {
      changed = true;
      continue;
    }
    if (message.kind === "tool" && message.toolName === BLOCKING_QUESTION_TOOL) {
      const card = live.get(message.id);
      const recorded = recordedQuestion(message, t);
      // An unanswered live card whose call already ended missed its resolution;
      // the recorded outcome is authoritative.
      const shown = card && (card.answer !== undefined || !recorded) ? card : recorded;
      if (shown) {
        out.push(shown);
        changed = true;
        continue;
      }
    }
    out.push(message);
    if (message.kind === "tool" && message.question?.status === "asked") {
      const { requestId } = message.question;
      // A live or restored card for this request already carries its answer.
      if (askedRequests.has(requestId)) continue;
      const answer = answers.get(requestId);
      const card = answer ? answeredAsyncQuestion(message, requestId, answer) : undefined;
      if (card) {
        out.push(card);
        changed = true;
      }
    }
  }
  return changed ? out : messages;
}

// Reducer messages are immutable, so a rebuilt card can be reused while its
// sources are unchanged. That keeps stream group memoization effective.
const recordedCards = new WeakMap<TFunction, WeakMap<ToolMessage, AskUserMessage | null>>();
const asyncCards = new WeakMap<ToolMessage, { answer: UserMessage; card: AskUserMessage | null }>();

function recordedQuestion(tool: ToolMessage, t: TFunction): AskUserMessage | undefined {
  let cache = recordedCards.get(t);
  if (!cache) recordedCards.set(t, (cache = new WeakMap()));
  if (cache.has(tool)) return cache.get(tool) ?? undefined;
  const card = buildRecordedQuestion(tool, t);
  cache.set(tool, card ?? null);
  return card;
}

function buildRecordedQuestion(tool: ToolMessage, t: TFunction): AskUserMessage | undefined {
  const outcome = tool.question;
  if (!outcome || outcome.status === "asked") return undefined;
  const base = questionFromCall(tool);
  if (!base) return undefined;
  const recommended = base.options?.find((option) => option.recommended)?.label;
  const answer =
    outcome.status === "answered"
      ? outcome.answer
      : outcome.status === "skipped"
        ? t("msg.ask.skipped")
        : outcome.status === "cancelled"
          ? t("msg.ask.cancelled")
          : recommended !== undefined
            ? t("msg.ask.timedOutChose", { label: recommended })
            : t("msg.ask.timedOutSkipped");
  return { ...base, requestId: `tool:${tool.id}`, skippable: true, answer };
}

function answeredAsyncQuestion(
  tool: ToolMessage,
  requestId: string,
  answer: UserMessage,
): AskUserMessage | undefined {
  const cached = asyncCards.get(tool);
  if (cached?.answer === answer) return cached.card ?? undefined;
  const base = questionFromCall(tool);
  // Core's exact answer envelope for this question; anything else is not this answer.
  const prefix = base ? answerEnvelopePrefix(base.question) : undefined;
  const card =
    base && prefix && answer.text.startsWith(prefix)
      ? {
          ...base,
          requestId,
          asynchronous: true,
          skippable: true,
          answer: answer.text.slice(prefix.length),
        }
      : undefined;
  asyncCards.set(tool, { answer, card: card ?? null });
  return card;
}

function questionFromCall(
  tool: ToolMessage,
): Omit<AskUserMessage, "requestId" | "answer"> | undefined {
  const args = toolArgs(tool);
  const question = typeof args.question === "string" ? args.question : "";
  if (!question.trim()) return undefined;
  const options = Array.isArray(args.options)
    ? args.options.flatMap((option): AskUserOption[] => {
        if (!option || typeof option !== "object") return [];
        const { label, description, recommended } = option as Record<string, unknown>;
        if (typeof label !== "string" || typeof description !== "string") return [];
        return [{ label, description, ...(recommended === true ? { recommended: true } : {}) }];
      })
    : [];
  return {
    kind: "ask_user",
    id: `ask-tool-${tool.id}`,
    toolCallId: tool.id,
    question,
    ...(typeof args.header === "string" && args.header ? { header: args.header } : {}),
    ...(options.length ? { options } : {}),
    multiSelect: args.multiSelect === true,
  };
}

/** The start snapshot is often empty; streamed argument deltas complete it. */
function toolArgs(tool: ToolMessage): Record<string, unknown> {
  let started: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(tool.args);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      started = parsed as Record<string, unknown>;
  } catch {
    // Keep the streamed arguments below.
  }
  return { ...started, ...tool.argsLive };
}
