import type { WorkspaceProfile } from "@cjhyy/code-shell-core";
import { parseExternalRuntimeModelKey } from "./external-runtime-models.js";

export type ProfileRuntimePreference = NonNullable<WorkspaceProfile["runtime"]>;
export type ExecutionModelSource = "session" | "profile" | "default";

export interface ExecutionSelection {
  modelKey: string;
  effort?: ProfileRuntimePreference["effort"];
  source: ExecutionModelSource;
}

export type ExecutionSelectionErrorCode =
  | "PROFILE_RUNTIME_UNAVAILABLE"
  | "PROFILE_RUNTIME_AMBIGUOUS"
  | "NO_EXECUTION_MODEL";

export class ExecutionSelectionError extends Error {
  constructor(
    readonly code: ExecutionSelectionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Runtime id of a directory model key: its external runtime, or "native" for the Engine. */
export function executionRuntimeId(modelKey: string): string {
  const parsed = parseExternalRuntimeModelKey(modelKey);
  return parsed ? (parsed.runtimeId ?? parsed.kind) : "native";
}

function executionModelId(modelKey: string): string | undefined {
  const parsed = parseExternalRuntimeModelKey(modelKey);
  return parsed ? parsed.model : modelKey;
}

/**
 * The directory entry a profile preference names, from the same snapshot the
 * model picker shows. An omitted model is accepted only when the runtime offers
 * exactly one entry; anything else is a specific error, never a substitution.
 */
export function profileRuntimeModelKey(
  runtime: ProfileRuntimePreference,
  availableKeys: readonly string[],
): string {
  const candidates = availableKeys.filter((key) => executionRuntimeId(key) === runtime.id);
  const matches = runtime.model
    ? candidates.filter((key) => executionModelId(key) === runtime.model || key === runtime.model)
    : candidates;
  const label = runtime.model ? `${runtime.id} / ${runtime.model}` : runtime.id;
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0)
    throw new ExecutionSelectionError(
      "PROFILE_RUNTIME_UNAVAILABLE",
      `数字人偏好的执行底座 ${label} 当前不可用；请改选可用的模型，或在数字人里换一个底座。`,
    );
  throw new ExecutionSelectionError(
    "PROFILE_RUNTIME_AMBIGUOUS",
    `数字人偏好的执行底座 ${label} 对应多个模型；请在数字人里指定具体模型。`,
  );
}

/**
 * Execution selection for a Session that has not run yet: a user-explicit
 * Session model wins, then the effective profile's approved preference, then
 * the project/host default (including system-filled values). Bound Sessions
 * keep their persisted model, so editing a preference never moves them.
 */
export function resolveExecutionSelection(input: {
  /** Only a model the user picked for THIS Session; system-filled values go in `fallback`. */
  explicit?: string | null;
  profileRuntime?: ProfileRuntimePreference;
  fallback?: string | null;
  availableKeys: readonly string[];
}): ExecutionSelection {
  if (input.explicit) return { modelKey: input.explicit, source: "session" };
  if (input.profileRuntime) {
    return {
      modelKey: profileRuntimeModelKey(input.profileRuntime, input.availableKeys),
      ...(input.profileRuntime.effort ? { effort: input.profileRuntime.effort } : {}),
      source: "profile",
    };
  }
  if (input.fallback) return { modelKey: input.fallback, source: "default" };
  throw new ExecutionSelectionError("NO_EXECUTION_MODEL", "没有可用的模型，请先选择一个模型。");
}

/**
 * The profile whose preference applies to a choice: named → that profile,
 * inherit → the project default, none → no preference at all.
 */
export function effectiveProfileRuntime<
  P extends { name: string; active?: boolean; runtime?: ProfileRuntimePreference },
>(
  choice: { kind: "inherit" } | { kind: "none" } | { kind: "profile"; name: string } | undefined,
  profiles: readonly P[],
): ProfileRuntimePreference | undefined {
  if (choice?.kind === "none") return undefined;
  const profile =
    choice?.kind === "profile"
      ? profiles.find((candidate) => candidate.name === choice.name)
      : profiles.find((candidate) => candidate.active);
  return profile?.runtime;
}

/** Changing the base runtime drops a model/effort the new base may not offer. */
export function switchProfileRuntimeBase(
  current: ProfileRuntimePreference | undefined,
  id: string | undefined,
): ProfileRuntimePreference | undefined {
  if (!id) return undefined;
  if (current?.id === id) return current;
  return { id };
}

/**
 * Effort for a bound Session whose model came from its digital human: carried
 * on every run while the bound model is still the profile's preference. An
 * explicit Session model (source "session") never inherits a profile effort.
 */
export function boundProfileEffort<
  P extends { name: string; active?: boolean; runtime?: ProfileRuntimePreference },
>(input: {
  modelKey: string | null | undefined;
  modelSource: ExecutionModelSource | undefined;
  choice: Parameters<typeof effectiveProfileRuntime>[0];
  profiles: readonly P[];
  availableKeys: readonly string[];
}): string | undefined {
  if (input.modelSource !== "profile" || !input.modelKey) return undefined;
  const runtime = effectiveProfileRuntime(input.choice, input.profiles);
  if (!runtime?.effort) return undefined;
  try {
    return profileRuntimeModelKey(runtime, input.availableKeys) === input.modelKey
      ? runtime.effort
      : undefined;
  } catch {
    return undefined;
  }
}
