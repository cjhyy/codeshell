import {
  effectiveProfileRuntime,
  ExecutionSelectionError,
  resolveExecutionSelection,
  type ProfileRuntimePreference,
} from "../../shared/session-execution-model";
import type { SessionProfileChoice } from "../sessionProfileChoice";
import { hasDesktopModelChoice, type WorkbenchModelRoute } from "./useSessionModelReconcile";

/**
 * Model route for a Session that has not run yet. Only a model the user picked
 * for this bucket counts as explicit; a system-filled override ranks with the
 * default. An unavailable profile base is a specific error, never a substitute.
 */
export function draftExecutionRoute(input: {
  bucket: string;
  override: string | undefined;
  fallback: string | null | undefined;
  choice: SessionProfileChoice | undefined;
  profiles: ReadonlyArray<{ name: string; active?: boolean; runtime?: ProfileRuntimePreference }>;
  availableKeys: readonly string[];
  explicit?: (bucket: string, key: string | undefined) => boolean;
}): WorkbenchModelRoute {
  const explicit = (input.explicit ?? hasDesktopModelChoice)(input.bucket, input.override);
  try {
    const selection = resolveExecutionSelection({
      explicit: explicit ? input.override : undefined,
      profileRuntime: effectiveProfileRuntime(input.choice, input.profiles),
      fallback: input.fallback,
      availableKeys: input.availableKeys,
    });
    return { key: selection.modelKey, source: selection.source };
  } catch (error) {
    if (error instanceof ExecutionSelectionError && error.code === "NO_EXECUTION_MODEL")
      return { key: null };
    return { reason: "reselect", message: error instanceof Error ? error.message : String(error) };
  }
}
