import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { SessionError } from "../exceptions.js";

/** Machine identifier shared by the library directory and session bindings. */
export const WORKSPACE_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const profileChoiceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("inherit") }),
  z.strictObject({ kind: z.literal("none") }),
  z.strictObject({ kind: z.literal("profile"), name: z.string().regex(WORKSPACE_PROFILE_NAME_RE) }),
]);

export type ProfileChoice = z.infer<typeof profileChoiceSchema>;

export interface SessionRunProfileBinding {
  expected: ProfileChoice | undefined;
  requested?: ProfileChoice;
  assertAvailable?: () => void;
}

export function parseProfileChoice(value: unknown): ProfileChoice {
  const choice = profileChoiceSchema.safeParse(value);
  if (!choice.success) throw new Error("Invalid workspace profile choice");
  return choice.data;
}

interface ProfileFields {
  profileChoice?: unknown;
  workspaceProfile?: unknown;
}

/** Missing fields retain the legacy project-inheritance behavior. */
export function readSessionProfileChoice(
  state: ProfileFields | undefined,
): ProfileChoice | undefined {
  if (state?.profileChoice !== undefined) return parseProfileChoice(state.profileChoice);
  const name = state?.workspaceProfile;
  if (typeof name === "string" && name) return { kind: "profile", name };
}

export function sessionProfileName(state: ProfileFields | undefined): string | undefined {
  const choice = readSessionProfileChoice(state);
  return choice?.kind === "profile" ? choice.name : undefined;
}

export function assertSessionProfileCurrent(
  state: ProfileFields,
  binding: SessionRunProfileBinding,
): void {
  if (!isDeepStrictEqual(readSessionProfileChoice(state), binding.expected)) {
    throw new SessionError("Session profile choice changed before the run started");
  }
}

/** Keep the legacy name available to readers of a named binding. */
export function sessionProfileChoiceFields(value: unknown) {
  const profileChoice = parseProfileChoice(value);
  return {
    profileChoice,
    workspaceProfile: profileChoice.kind === "profile" ? profileChoice.name : undefined,
  };
}

export function normalizeSessionProfilePatch<T extends ProfileFields>(patch: T) {
  if (patch.profileChoice !== undefined) {
    return { ...patch, ...sessionProfileChoiceFields(patch.profileChoice) };
  }
  const { profileChoice: _omitted, ...fields } = patch;
  // A legacy patch can replace or clear its binding. A patch with neither
  // field leaves the latest selection in place.
  return Object.hasOwn(fields, "workspaceProfile")
    ? { ...fields, profileChoice: undefined }
    : fields;
}
