import type { AskUserMessage, AskUserOption, Message, ToolMessage } from "../messageTypes";
import type { TFunction } from "../i18n/I18nProvider";

/** Only the blocking tool waits for and records its answer. */
const BLOCKING_QUESTION_TOOL = "AskUserQuestion";

/**
 * Presentation only. A blocking question is one recorded tool call, so draw
 * its card at that call: before the reply that used the answer, and after a
 * reload or eviction that dropped the live card. The live card and the
 * recorded call are one question when the card names the call.
 *
 * A recorded call without a structured outcome (older history, hosts that do
 * not report one) stays an ordinary tool row; its model-facing text is never
 * parsed into an answer.
 */
export function projectAskUserToolCards(
  messages: readonly Message[],
  t: TFunction,
): readonly Message[] {
  let questionTools: Set<string> | undefined;
  for (const message of messages) {
    if (message.kind === "tool" && message.toolName === BLOCKING_QUESTION_TOOL)
      (questionTools ??= new Set()).add(message.id);
  }
  if (!questionTools) return messages;

  const live = new Map<string, AskUserMessage | null>();
  for (const message of messages) {
    if (message.kind !== "ask_user" || !message.toolCallId) continue;
    if (!questionTools.has(message.toolCallId)) continue;
    // Two cards naming one call are ambiguous; keep both where they are.
    live.set(message.toolCallId, live.has(message.toolCallId) ? null : message);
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
  }
  return changed ? out : messages;
}

// Reducer messages are immutable, so a recorded card can be reused while its
// call is unchanged. That keeps stream group memoization effective.
const recordedCards = new WeakMap<TFunction, WeakMap<ToolMessage, AskUserMessage | null>>();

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
  if (!outcome) return undefined;
  const args = toolArgs(tool);
  const question = typeof args.question === "string" ? args.question.trim() : "";
  if (!question) return undefined;
  const options = Array.isArray(args.options)
    ? args.options.flatMap((option): AskUserOption[] => {
        if (!option || typeof option !== "object") return [];
        const { label, description, recommended } = option as Record<string, unknown>;
        if (typeof label !== "string" || typeof description !== "string") return [];
        return [{ label, description, ...(recommended === true ? { recommended: true } : {}) }];
      })
    : [];
  const recommended = options.find((option) => option.recommended)?.label;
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
  return {
    kind: "ask_user",
    id: `ask-tool-${tool.id}`,
    requestId: `tool:${tool.id}`,
    toolCallId: tool.id,
    question,
    ...(typeof args.header === "string" && args.header ? { header: args.header } : {}),
    ...(options.length ? { options } : {}),
    multiSelect: args.multiSelect === true,
    skippable: true,
    answer,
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
