/**
 * What survives a positional cut (snip, window, dropping old rounds).
 *
 * Those cuts go by position alone, so a few tool rounds after a message are
 * enough to push it out — including the request being worked on, and the summary
 * that stands for everything compacted before.
 */
import { contextMessageMark } from "../session/context-messages.js";
import { truncateHeadTail } from "../runtime/truncate-output.js";
import type { Message } from "../types.js";
import { estimateTokens, isAnchoredSummary } from "./compaction.js";

/** Text submitted to the session, as opposed to tool results and engine context. */
function isSubmitted(message: Message): boolean {
  return (
    message.role === "user" &&
    contextMessageMark(message) === undefined &&
    !isAnchoredSummary(message) &&
    (typeof message.content === "string" ||
      !message.content.some((block) => block.type === "tool_result"))
  );
}

/** Text the engine itself writes as a user message carries this wrapper. */
function isReminder(message: Message): boolean {
  return typeof message.content === "string" && message.content.startsWith("<system-reminder>");
}

/** `message` cut down to roughly `share` of its size: less text, and media only named. */
function shorten(message: Message, share: number): Message {
  const cut = (text: string): string => {
    const short = truncateHeadTail(text, { cap: Math.max(1, Math.floor(text.length * share)) });
    return short.length < text.length ? short : text;
  };
  return {
    ...message,
    content:
      typeof message.content === "string"
        ? cut(message.content)
        : message.content.map((block) => ({
            type: "text",
            text: block.type === "text" ? cut(block.text ?? "") : `[${block.type} omitted]`,
          })),
  };
}

/**
 * The messages a cut must carry over, each mapped to the form it keeps.
 *
 * Whole: every summary, the request this run is working on with the reminder in
 * front of it (`runStart`, see assembleRunMessages), and the latest thing the
 * user said. Within `budgetTokens`: the first request, then other user
 * messages, newest first. The one that overflows the budget is shortened, so an
 * old oversized paste cannot keep the history from ever fitting again.
 */
export function messagesToKeep(
  messages: readonly Message[],
  options: { runStart?: Message; budgetTokens: number },
): Map<Message, Message> {
  const keep = new Map<Message, Message>();
  const keepWhole = (message: Message | undefined): void => {
    if (message) keep.set(message, message);
  };
  messages.filter(isAnchoredSummary).forEach(keepWhole);
  const runStart = options.runStart ? messages.indexOf(options.runStart) : -1;
  if (runStart >= 0) {
    keepWhole(messages[runStart]);
    keepWhole(messages.slice(runStart).find(isSubmitted));
  }
  const requests = messages.filter((message) => isSubmitted(message) && !isReminder(message));
  keepWhole(requests.at(-1));

  const older = [...requests].reverse();
  // Once a summary stands for the beginning, what follows it is not the first request.
  const first = messages.find((message) => isAnchoredSummary(message) || message === requests[0]);
  if (first && first === requests[0]) older.unshift(first);
  let budget = options.budgetTokens;
  for (const message of older) {
    if (budget <= 0) break;
    if (keep.has(message)) continue;
    const size = estimateTokens([message]);
    keep.set(message, size <= budget ? message : shorten(message, budget / size));
    budget -= size;
  }
  // A second, harder cut meets the forms the first one left.
  for (const form of [...keep.values()]) keep.set(form, form);
  return keep;
}
