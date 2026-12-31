import type { ContextManager } from "../context/manager.js";
import { ContextLimitError } from "../exceptions.js";
import type { LLMResponse, Message } from "../types.js";

const ATTEMPTS = 3;

export interface ContextLimitRecovery {
  /** The history to go on with. Only a request that went through leaves it cut. */
  messages: Message[];
  response?: LLMResponse;
  /** What ended the recovery without a response; absent when the run may not continue. */
  error?: unknown;
}

/**
 * The provider refused a request as too long. Summarize the history once; where
 * that is impossible or not enough, drop its oldest rounds, more on each retry.
 */
export async function recoverFromContextLimit(options: {
  messages: Message[];
  refusal: ContextLimitError;
  contextManager: Pick<ContextManager, "summarizeRefused" | "dropRefused">;
  runStartMessage: Message | undefined;
  signal: AbortSignal | undefined;
  /** False once the run must not send another request. */
  mayContinue: () => boolean;
  /** Re-attach what the rewrite dropped but every request needs. */
  prepare: (messages: Message[]) => Promise<Message[]>;
  callModel: (messages: Message[]) => Promise<LLMResponse>;
}): Promise<ContextLimitRecovery> {
  const { contextManager, mayContinue, prepare, callModel } = options;
  let error: unknown = options.refusal;
  let base = options.messages;
  if (mayContinue())
    base = await contextManager.summarizeRefused(base, options.signal, options.runStartMessage);
  const summarized = base !== options.messages;
  if (summarized) base = await prepare(base);
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (!mayContinue()) return { messages: base };
    let messages = base;
    if (attempt > 1 || !summarized) {
      const cut = contextManager.dropRefused(base, attempt / ATTEMPTS, options.runStartMessage);
      if (cut !== base) messages = await prepare(cut);
    }
    try {
      return { messages, response: await callModel(messages) };
    } catch (err) {
      error = err;
      if (!(err instanceof ContextLimitError)) break;
    }
  }
  return { messages: base, error };
}
