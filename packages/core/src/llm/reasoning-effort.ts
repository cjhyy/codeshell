import type { LLMConfig } from "./types.js";
import type { ProviderKindName } from "./provider-kinds.js";
import { reasoningControlFor } from "./capabilities/reasoning-control.js";

export class ReasoningEffortUnsupportedError extends Error {
  readonly code = "REASONING_EFFORT_UNSUPPORTED";
  constructor(
    readonly model: string,
    readonly effort: string,
    readonly supported: readonly string[],
  ) {
    super(
      supported.length
        ? `Model "${model}" does not offer reasoning effort "${effort}" (available: ${supported.join(", ")}).`
        : `Model "${model}" has no reasoning-effort control, so "${effort}" cannot be applied.`,
    );
  }
}

/**
 * Apply an explicitly selected reasoning effort to a model identity. A level the
 * model cannot take is refused with the exact reason; it is never dropped or
 * replaced by another level.
 */
export function withReasoningEffort(llm: LLMConfig, effort: string | undefined): LLMConfig {
  if (effort === undefined) return llm;
  const kind = (llm.providerKind ?? llm.provider) as ProviderKindName;
  const control = reasoningControlFor(kind, llm.model);
  const supported: readonly string[] = control.kind === "effort" ? control.options : [];
  if (!supported.includes(effort))
    throw new ReasoningEffortUnsupportedError(llm.model, effort, supported);
  const applied: LLMConfig = { ...llm, reasoning: { mode: "effort", effort } };
  explicitEffort.add(applied);
  return applied;
}

/** Identities whose effort was explicitly selected, as opposed to a catalog default. */
const explicitEffort = new WeakSet<LLMConfig>();

export function selectedReasoningEffort(llm: LLMConfig) {
  return explicitEffort.has(llm) && llm.reasoning?.mode === "effort"
    ? llm.reasoning.effort
    : undefined;
}

/**
 * Rebinding the same model connection from its definition (a run boundary or a
 * pool reload) must keep an explicitly selected effort; another model drops it.
 */
export function keepExplicitEffort(previous: LLMConfig, next: LLMConfig): LLMConfig {
  if (!explicitEffort.has(previous) || !previous.modelKey || previous.modelKey !== next.modelKey)
    return next;
  const kept: LLMConfig = { ...next, reasoning: previous.reasoning };
  explicitEffort.add(kept);
  return kept;
}
