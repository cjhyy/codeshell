import type { SessionSummary } from "../shared/workbench-session";

/** Core's three-state Session choice, carried as-is by the catalog and run DTOs. */
export type SessionProfileChoice = NonNullable<SessionSummary["profileChoice"]>;

/** Legacy rows: a name is a named choice; no field means project inheritance (undefined). */
export function sessionProfileChoice(
  summary: Pick<SessionSummary, "profileChoice" | "workspaceProfile"> | null | undefined,
): SessionProfileChoice | undefined {
  if (summary?.profileChoice) return summary.profileChoice;
  return summary?.workspaceProfile
    ? { kind: "profile", name: summary.workspaceProfile }
    : undefined;
}

/** Stable comparison key; inherit and none never collapse into each other. */
export function sessionProfileChoiceKey(choice: SessionProfileChoice | undefined): string {
  return choice?.kind === "profile" ? `profile:${choice.name}` : (choice?.kind ?? "inherit");
}

/**
 * Catalog fields for a choice. Named choices keep the legacy name for older
 * readers; inherit and none remove it so no stale name can resurrect a binding.
 */
export function sessionProfileChoiceFields(choice: SessionProfileChoice): {
  profileChoice: SessionProfileChoice;
  workspaceProfile?: string;
} {
  return choice.kind === "profile"
    ? { profileChoice: choice, workspaceProfile: choice.name }
    : { profileChoice: choice };
}

/** Run DTO fields: an explicit choice wins; legacy rows still send only their name. */
export function sessionProfileRunFields(
  summary: Pick<SessionSummary, "profileChoice" | "workspaceProfile"> | null | undefined,
): { profileChoice?: SessionProfileChoice; workspaceProfile?: string } {
  if (summary?.profileChoice) {
    return {
      profileChoice: summary.profileChoice,
      ...(summary.profileChoice.kind === "profile"
        ? { workspaceProfile: summary.profileChoice.name }
        : {}),
    };
  }
  return summary?.workspaceProfile ? { workspaceProfile: summary.workspaceProfile } : {};
}
