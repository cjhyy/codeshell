/** Wire validation, comparison keys and continuation evidence for an external Session's ProfileChoice. */
import { createHash } from "node:crypto";
import {
  WORKSPACE_PROFILE_NAME_RE,
  type SessionState,
} from "@cjhyy/code-shell-core/extension/host";

type Choice = SessionState["profileChoice"];

/** Strict renderer/Host DTO check. `undefined` means "keep the persisted choice". */
export function parseExternalRuntimeProfileChoice(value: unknown): Choice {
  if (value === undefined) return undefined;
  const raw = value as Record<string, unknown>;
  const keys =
    raw && typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw).sort().join() : "";
  if (keys === "kind" && (raw.kind === "inherit" || raw.kind === "none")) return { kind: raw.kind };
  if (
    keys === "kind,name" &&
    raw.kind === "profile" &&
    typeof raw.name === "string" &&
    WORKSPACE_PROFILE_NAME_RE.test(raw.name)
  )
    return { kind: "profile", name: raw.name };
  throw new Error("invalid workspace profile choice");
}

/** Legacy names read as a named choice; missing fields read as project inheritance. */
export function persistedProfileChoice(
  state: Pick<SessionState, "profileChoice" | "workspaceProfile"> | null | undefined,
): Choice {
  if (state?.profileChoice !== undefined) return state.profileChoice;
  const name = state?.workspaceProfile;
  return typeof name === "string" && name ? { kind: "profile", name } : undefined;
}

/** A start request's choice: the three-state field wins over the legacy name. */
export function requestedProfileChoice(request: {
  profileChoice?: Choice;
  workspaceProfile?: string;
}): Choice {
  return (
    request.profileChoice ??
    (request.workspaceProfile ? { kind: "profile", name: request.workspaceProfile } : undefined)
  );
}

/** Comparable identity of a choice; inherit and none never collapse into each other. */
export function profileChoiceKey(choice: Choice): string {
  return choice?.kind === "profile" ? `profile:${choice.name}` : (choice?.kind ?? "inherit");
}

/**
 * Digest of what a provider thread was instructed with: the choice, the
 * effective persona and its static instruction section. Per-turn data is never
 * part of this evidence.
 */
export function profileContinuationBasis(choice: Choice, staticInstructions?: string): string {
  return createHash("sha256")
    .update(JSON.stringify([profileChoiceKey(choice), staticInstructions ?? null]))
    .digest("hex");
}

/** The only selection an older binding without evidence may resume. */
export const NO_PERSONA_PROFILE_BASIS = profileContinuationBasis(undefined);
