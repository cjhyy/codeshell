import {
  boundProfileEffort,
  effectiveProfileRuntime,
  ExecutionSelectionError,
  type ExecutionModelSource,
  resolveExecutionSelection,
  type ProfileRuntimePreference,
} from "../../shared/session-execution-model";
import type { SessionProfileChoice } from "../sessionProfileChoice";
import { hasDesktopModelChoice, type WorkbenchModelRoute } from "./useSessionModelReconcile";

type RoutingProfile = { name: string; active?: boolean; runtime?: ProfileRuntimePreference };

/** The identity list a draft route may consult; see `SessionProfileRouting`. */
export type DraftProfileRouting =
  | { status: "loading" }
  | { status: "failed"; message?: string }
  | { status: "unavailable" }
  | { status: "ready"; profiles: ReadonlyArray<RoutingProfile> };

/**
 * Model route for a Session that has not run yet. Only a model the user picked
 * for this bucket counts as explicit; a system-filled override ranks with the
 * default. An unavailable profile base is a specific error, never a substitute.
 * When the choice depends on a profile, a list that is still loading or failed
 * to load is never read as "no preference": the route waits or asks instead.
 */
export function draftExecutionRoute(input: {
  bucket: string;
  override: string | undefined;
  fallback: string | null | undefined;
  choice: SessionProfileChoice | undefined;
  profiles: DraftProfileRouting;
  availableKeys: readonly string[];
  explicit?: (bucket: string, key: string | undefined) => boolean;
  /** User-facing texts for a profile list that is not ready yet / failed. */
  messages?: { loading?: string; failed?: string };
}): WorkbenchModelRoute {
  const explicit = (input.explicit ?? hasDesktopModelChoice)(input.bucket, input.override);
  const profiles = input.profiles;
  if (!explicit && input.choice?.kind !== "none") {
    if (profiles.status === "loading")
      return {
        reason: "loading",
        ...(input.messages?.loading ? { message: input.messages.loading } : {}),
      };
    if (profiles.status === "failed")
      return {
        reason: "reselect",
        ...(input.messages?.failed ? { message: input.messages.failed } : {}),
      };
  }
  try {
    const selection = resolveExecutionSelection({
      explicit: explicit ? input.override : undefined,
      profileRuntime: effectiveProfileRuntime(
        input.choice,
        profiles.status === "ready" ? profiles.profiles : [],
      ),
      fallback: input.fallback,
      availableKeys: input.availableKeys,
    });
    return {
      key: selection.modelKey,
      source: selection.source,
      ...(selection.effort ? { effort: selection.effort } : {}),
    };
  } catch (error) {
    if (error instanceof ExecutionSelectionError && error.code === "NO_EXECUTION_MODEL")
      return { key: null };
    return { reason: "reselect", message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Next-turn route for a Session that has already run. Its model is settled
 * (`bound`); a Session whose model came from its digital human also carries
 * that profile's effort, so the list must be proven for this bucket first:
 * still loading waits, a failed read asks, and neither drops the effort. A
 * model the user picked for this bucket, a Session without a profile-sourced
 * model, `none`, or a host without the list never depends on it. `held` keeps
 * the settled model visible while the effort is unconfirmed.
 */
export function boundExecutionRoute(input: {
  bucket: string;
  bound: WorkbenchModelRoute;
  override: string | undefined;
  modelSource: ExecutionModelSource | undefined;
  choice: SessionProfileChoice | undefined;
  profiles: DraftProfileRouting;
  availableKeys: readonly string[];
  explicit?: (bucket: string, key: string | undefined) => boolean;
  messages?: { loading?: string; failed?: string };
}): WorkbenchModelRoute {
  const { bound, profiles } = input;
  if (!("key" in bound) || !bound.key || input.modelSource !== "profile") return bound;
  if (input.choice?.kind === "none") return bound;
  if (
    bound.key === input.override &&
    (input.explicit ?? hasDesktopModelChoice)(input.bucket, input.override)
  )
    return bound;
  const held = {
    key: bound.key,
    ...(bound.confirmation ? { confirmation: bound.confirmation } : {}),
  };
  if (profiles.status === "loading")
    return {
      reason: "loading",
      held,
      ...(input.messages?.loading ? { message: input.messages.loading } : {}),
    };
  if (profiles.status === "failed")
    return {
      reason: "reselect",
      held,
      ...(input.messages?.failed ? { message: input.messages.failed } : {}),
    };
  if (profiles.status !== "ready") return bound;
  const effort = boundProfileEffort({
    modelKey: bound.key,
    modelSource: input.modelSource,
    choice: input.choice,
    profiles: profiles.profiles,
    availableKeys: input.availableKeys,
  });
  return effort ? { ...bound, effort } : bound;
}
