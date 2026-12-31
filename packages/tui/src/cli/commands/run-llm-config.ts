import type { LLMConfig } from "@cjhyy/code-shell-core";

export const EFFORT_LEVELS = ["low", "medium", "high", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export interface RunLlmFlags {
  effort?: EffortLevel;
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export function hasConnectionOverride(flags: RunLlmFlags): boolean {
  return !!(flags.model || flags.provider || flags.apiKey || flags.baseUrl);
}

/**
 * Apply `code-shell run` connection and effort flags on top of the
 * catalog-resolved connection. The result is an explicit config with no
 * ModelPool binding: a `modelKey` would make the session Engine re-resolve the
 * saved connection at the next run boundary and silently drop the flags.
 */
export function applyRunLlmOverrides(base: LLMConfig, flags: RunLlmFlags): LLMConfig {
  const { provider, model, baseUrl, apiKey, effort } = flags;
  if (!provider && !model && !baseUrl && !apiKey && !effort) return base;
  const { modelKey: _modelKey, ...llm } = base;
  if (model) {
    // Limits and capabilities of the saved model don't describe another model.
    delete llm.maxTokens;
    delete llm.maxContextTokens;
    delete llm.supportsVision;
    delete llm.promptCaching;
    delete llm.reasoning;
    llm.model = model;
  }
  if (effort) llm.reasoning = { mode: "effort", effort };
  if (provider === "openrouter") {
    llm.provider = "openai";
    llm.providerKind = "openrouter";
  } else if (provider) llm.provider = provider;
  if (baseUrl) {
    // Never send the saved connection's key to a host it was not saved for.
    if (!apiKey && llm.apiKey && !sameOrigin(baseUrl, llm.baseUrl)) {
      throw new Error(
        "--base-url points to a different host than the saved connection; pass --api-key for it",
      );
    }
    llm.baseUrl = baseUrl;
  }
  if (apiKey) llm.apiKey = apiKey;
  return llm;
}

function sameOrigin(a: string, b: string | undefined): boolean {
  if (!b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
