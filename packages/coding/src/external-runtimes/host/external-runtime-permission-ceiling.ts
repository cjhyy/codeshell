import type { PermissionMode } from "@cjhyy/code-shell-core/extension";

/**
 * Host-side copy of Core's profile/permission-ceiling.ts table (Core keeps it
 * off its entry exports). A parity test compares both over every mode pair.
 */
const WITHIN: Record<PermissionMode, readonly PermissionMode[]> = {
  plan: ["plan"],
  dontAsk: ["dontAsk"],
  default: ["default", "plan", "dontAsk"],
  acceptEdits: ["acceptEdits"],
  auto: ["auto", "default", "plan", "dontAsk"],
  bypassPermissions: ["bypassPermissions", "auto", "acceptEdits", "default", "plan", "dontAsk"],
};

/** Plan travels as a flag beside "default"; a ceiling judges the plan mode it is. */
export function ceilingPermissionMode(request: {
  permissionMode?: PermissionMode;
  planMode?: boolean;
}): PermissionMode {
  const mode = request.permissionMode ?? "default";
  return request.planMode === true && mode === "default" ? "plan" : mode;
}

/** Refuse an external start the profile's ceiling cannot honour; never rewrites the mode. */
export function assertExternalPermissionCeiling(
  mode: PermissionMode | undefined,
  ceiling: PermissionMode | undefined,
): void {
  const requested = mode ?? "default";
  if (ceiling !== undefined && !WITHIN[ceiling].includes(requested)) {
    throw Object.assign(
      new Error(
        `The digital human allows at most "${ceiling}" permissions; this run asked for "${requested}". ` +
          "Choose a narrower permission mode or another digital human.",
      ),
      { code: "PROFILE_PERMISSION_CEILING" as const },
    );
  }
}
