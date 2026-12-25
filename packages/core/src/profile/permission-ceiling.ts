import type { PermissionMode } from "../permission-mode.js";

/**
 * Modes whose every per-operation decision is provably no more permissive than
 * the ceiling's under the current classifier (permission.ts): plan classifies
 * like default and only adds plan-time restrictions; dontAsk turns default's
 * asks into denials; auto adds safe-write shell allows on top of default;
 * acceptEdits asks for every shell call, so default/plan/dontAsk (which allow
 * safe-read shell) are NOT within it. Anything not listed is refused.
 */
const WITHIN: Record<PermissionMode, readonly PermissionMode[]> = {
  plan: ["plan"],
  dontAsk: ["dontAsk"],
  default: ["default", "plan", "dontAsk"],
  acceptEdits: ["acceptEdits"],
  auto: ["auto", "default", "plan", "dontAsk"],
  bypassPermissions: ["bypassPermissions", "auto", "acceptEdits", "default", "plan", "dontAsk"],
};

/**
 * What an automatic continuation runs with: the permission of the run it
 * continues, held to what the Session allows now. Neither side is ever
 * exceeded, so a turn that ran below its Session is not raised, and a Session
 * narrowed in the meantime applies at once.
 */
export function continuationPermission(run: PermissionMode, session: PermissionMode) {
  if (WITHIN[session].includes(run)) return run;
  if (WITHIN[run].includes(session)) return session;
  // Neither contains the other: keep a mode that never asks for more, plan mode first, else ask.
  return (
    (["plan", "dontAsk"] as const).find((mode) => mode === run || mode === session) ?? "default"
  );
}

export class ProfilePermissionCeilingError extends Error {
  readonly code = "PROFILE_PERMISSION_CEILING";
  constructor(
    readonly mode: PermissionMode,
    readonly ceiling: PermissionMode,
  ) {
    super(
      `The digital human allows at most "${ceiling}" permissions; this run asked for "${mode}". ` +
        "Choose a narrower permission mode or another digital human.",
    );
  }
}

/** Refuse a run the profile's ceiling cannot honour; never widens or rewrites the mode. */
export function assertProfilePermissionCeiling(
  mode: PermissionMode,
  ceiling: PermissionMode | undefined,
): void {
  if (ceiling !== undefined && !WITHIN[ceiling].includes(mode)) {
    throw new ProfilePermissionCeilingError(mode, ceiling);
  }
}

/**
 * Live ceiling source for one run's classifier: the ceiling pinned when the
 * profile was first seen plus the definition's current one. A narrowed
 * definition applies to the very next tool decision; a widened one cannot
 * exceed what the turn started with. A missing definition keeps the pin.
 */
export function liveProfileCeilings(
  profileName: () => string | undefined,
  read: (name: string) => { permissionCeiling?: PermissionMode } | undefined,
): () => readonly PermissionMode[] {
  let pinned: { name: string; ceiling: PermissionMode | undefined } | undefined;
  return () => {
    const name = profileName();
    if (!name) return [];
    const current = read(name);
    if (pinned?.name !== name) pinned = { name, ceiling: current?.permissionCeiling };
    const ceilings = new Set<PermissionMode>();
    if (pinned.ceiling) ceilings.add(pinned.ceiling);
    if (current?.permissionCeiling) ceilings.add(current.permissionCeiling);
    return [...ceilings];
  };
}
