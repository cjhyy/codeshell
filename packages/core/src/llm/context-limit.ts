/**
 * Whether a provider refused a request because it is longer than the model can
 * take. Automatic recovery and the message for the user go by the same answer.
 */

/** Error codes and types that say so on their own. */
const CONTEXT_LIMIT_CODES = new Set([
  "context_length_exceeded", // OpenAI and most of what speaks its protocols
  "exceed_context_size_error", // llama.cpp
  "1261", // Zhipu
]);

/** What is left to go by where no such code is sent, or a gateway drops it. */
export const CONTEXT_LIMIT_TEXT = new RegExp(
  [
    "context_length_exceeded",
    "context (length|limit|size|window)",
    "maximum context",
    "(prompt|input) is too long", // Anthropic, Bedrock
    "too many tokens",
    "exceeds the maximum number of tokens allowed", // Gemini
    "exceeded model token limit", // Moonshot
    "maximum prompt length", // xAI
  ].join("|"),
  "i",
);

interface ErrorBody {
  code?: unknown;
  type?: unknown;
  /** OpenRouter: its own name for the error, and what the provider behind it sent. */
  metadata?: { error_type?: unknown; raw?: unknown };
}

export function isContextLimitRefusal(
  status: number | undefined,
  body: unknown,
  message: string,
): boolean {
  // Too many bytes rather than tokens, with the same way out: a shorter history.
  if (status === 413) return true;
  const { code, type, metadata } = (body ?? {}) as ErrorBody;
  if ([code, type, metadata?.error_type].some((name) => CONTEXT_LIMIT_CODES.has(String(name))))
    return true;
  return CONTEXT_LIMIT_TEXT.test([message, JSON.stringify(metadata?.raw)].join(" "));
}
