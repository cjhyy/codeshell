/** Digital-human selection for the canonical business Session of an external runtime. */
import {
  SessionManager,
  SettingsManager,
  type PermissionMode,
} from "@cjhyy/code-shell-core/extension";
import {
  WORKSPACE_PROFILE_NAME_RE,
  type SessionState,
  type SettingsScope,
  profileOverridesFromDefinition,
  readWorkspaceProfile,
  resolveActiveWorkspaceProfileSelection,
  workspaceProfileDir,
} from "@cjhyy/code-shell-core/extension/host";
import {
  parseExternalRuntimeProfileChoice,
  persistedProfileChoice,
  profileChoiceKey,
  profileContinuationBasis,
  requestedProfileChoice,
} from "./external-runtime-profile-choice.js";
import { assertExternalPermissionCeiling } from "./external-runtime-permission-ceiling.js";

export interface ExternalRuntimeProfile {
  /** The Session's named pin, when it has one. */
  pinned?: string;
  /** Effective Profile name, including a project default. */
  name?: string;
  mainInstruction?: string;
  /** Portable memory directory exposed to Memory tools as location "profile". */
  profileMemoryDir?: string;
}

export function assertWorkspaceProfileName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !WORKSPACE_PROFILE_NAME_RE.test(value)) {
    throw new Error("invalid workspace profile name");
  }
  return value;
}

/** Resolve one durable snapshot using the Core chooser and the entry's legacy-name policy. */
export function resolveExternalRuntimeSessionProfile(
  state: SessionState,
  cwd: string,
  settings: SettingsManager,
  legacy: "strict" | "start" = "strict",
) {
  const sessionProfile =
    state.profileChoice !== undefined
      ? undefined
      : legacy === "strict"
        ? assertWorkspaceProfileName(state.workspaceProfile)
        : typeof state.workspaceProfile === "string" && state.workspaceProfile
          ? state.workspaceProfile
          : undefined;
  const selection = resolveActiveWorkspaceProfileSelection({
    cwd,
    settings,
    sessionProfile,
    profileChoice: state.profileChoice,
  });
  const choice: SessionState["profileChoice"] =
    state.profileChoice ?? (sessionProfile ? { kind: "profile", name: sessionProfile } : undefined);
  return { ...selection, choice };
}

type Choice = SessionState["profileChoice"];
type ProfileRequest = { sessionId: string; profileChoice?: Choice; workspaceProfile?: string };

/** Comparable choice of a start request: its explicit choice, else the persisted one. */
export function requestedExternalRuntimeProfile(
  request: ProfileRequest,
  sessions: Pick<SessionManager, "readSessionState"> = new SessionManager(),
): string {
  return profileChoiceKey(
    requestedProfileChoice(request) ??
      persistedProfileChoice(sessions.readSessionState(request.sessionId)),
  );
}

/** Comparable persisted choice, read again at turn boundaries. */
export function persistedExternalRuntimeProfile(
  sessionId: string,
  sessions: Pick<SessionManager, "readSessionState"> = new SessionManager(),
): string {
  return profileChoiceKey(persistedProfileChoice(sessions.readSessionState(sessionId)));
}

function normalizeRequested(requested: string | Choice | undefined): Choice {
  if (typeof requested !== "string" && requested !== undefined)
    return parseExternalRuntimeProfileChoice(requested);
  const name = assertWorkspaceProfileName(requested);
  return name ? { kind: "profile", name } : undefined;
}

/** Validate a change without writing. Returns whether the persisted choice must change. */
function choiceChanges(state: Partial<SessionState>, requested: Choice): boolean {
  if (!requested || profileChoiceKey(persistedProfileChoice(state)) === profileChoiceKey(requested))
    return false;
  if (state.kind !== undefined && state.kind !== "work") {
    throw new Error(`session kind ${state.kind} cannot bind a workspace profile`);
  }
  if (
    requested.kind === "profile" &&
    readWorkspaceProfile(requested.name)?.name !== requested.name
  ) {
    throw new Error(`Workspace profile "${requested.name}" is unavailable`);
  }
  return true;
}

function resolveBound(state: SessionState, cwd: string, scope: SettingsScope | undefined) {
  const { choice, name, profile } = resolveExternalRuntimeSessionProfile(
    state,
    cwd,
    new SettingsManager(cwd, scope ?? "full"),
    "start",
  );
  if (choice && name && !profile) throw new Error(`Workspace profile "${name}" is unavailable`);
  const pinned = choice?.kind === "profile" ? choice.name : undefined;
  const bound: ExternalRuntimeProfile = {
    ...(pinned ? { pinned } : {}),
    ...(profile ? { name: profile.name } : {}),
    ...(profile?.mainInstruction ? { mainInstruction: profile.mainInstruction } : {}),
    ...(profile?.portableMemory ? { profileMemoryDir: workspaceProfileDir(profile.name) } : {}),
  };
  const basis = profileContinuationBasis(choice, externalRuntimeProfileInstructions(bound));
  return { choice, bound, basis, ceiling: profile?.permissionCeiling };
}

/**
 * Read-only continuation evidence for a start, computed before deciding to
 * resume a provider thread. A Session the recorder has yet to create reads as
 * an ordinary new work Session. Unavailable selections fail here, unwritten.
 */
export function previewExternalRuntimeProfileBasis(input: {
  sessionId: string;
  cwd: string;
  requested?: string | Choice;
  settingsScope?: SettingsScope;
  sessions?: Pick<SessionManager, "readSessionState">;
}): string {
  const sessions = input.sessions ?? new SessionManager();
  const state = sessions.readSessionState(input.sessionId) ?? ({} as SessionState);
  const requested = normalizeRequested(input.requested);
  const view = choiceChanges(state, requested) ? { ...state, profileChoice: requested } : state;
  return resolveBound(view, input.cwd, input.settingsScope).basis;
}

/** Built-in runtimes record persona evidence with their binding; described runtimes do not. */
export function externalRuntimeProfileTarget(
  request: ProfileRequest,
  cwd: string,
  described: boolean,
): { profileBasis?: string } {
  if (described) return {};
  const requested = requestedProfileChoice(request);
  return {
    profileBasis: previewExternalRuntimeProfileBasis({
      sessionId: request.sessionId,
      cwd,
      requested,
    }),
  };
}

/**
 * Whether a live runtime may take the next turn with the identity it was
 * started with. Between turns the effective choice AND its static instruction
 * basis are recomputed, so an inherited project-default switch or an edited
 * instruction replaces the instance. A run already in progress keeps its
 * identity until its boundary; only an explicit choice change is compared then.
 * An unavailable selection reads as stale so the restart reports it.
 */
export function liveExternalRuntimeProfileCurrent(
  entry: {
    profileKey: string;
    profileBasis?: string;
    authority: { mainRoot: string };
    recorder: { hasOpenRun: boolean };
  },
  request: ProfileRequest,
  sessions: Pick<SessionManager, "readSessionState"> = new SessionManager(),
): boolean {
  if (entry.profileKey !== requestedExternalRuntimeProfile(request, sessions)) return false;
  if (entry.profileBasis === undefined || entry.recorder.hasOpenRun) return true;
  try {
    return (
      previewExternalRuntimeProfileBasis({
        sessionId: request.sessionId,
        cwd: entry.authority.mainRoot,
        requested: requestedProfileChoice(request),
        sessions,
      }) === entry.profileBasis
    );
  } catch {
    return false;
  }
}

/** {@link bindExternalRuntimeProfile} plus the basis the started identity was built from. */
export function bindExternalRuntimeProfileWithBasis(
  input: Parameters<typeof bindExternalRuntimeProfile>[0],
): { profile: ExternalRuntimeProfile; basis: string } {
  let basis = "";
  const profile = bindExternalRuntimeProfile(input, (value) => (basis = value));
  return { profile, basis };
}

/**
 * Persist `requested` on an already materialized canonical Session (as the
 * native first run does), then resolve the effective Profile. An omitted
 * choice keeps the persisted one. An unavailable explicit selection fails the
 * start without writing; a basis that moved since the preview fails as well.
 */
export function bindExternalRuntimeProfile(
  input: {
    sessionId: string;
    cwd: string;
    requested?: string | Choice;
    expectedBasis?: string;
    /** Checked against the effective profile's narrow-only permission ceiling. */
    permissionMode?: PermissionMode;
    settingsScope?: SettingsScope;
    sessions?: Pick<SessionManager, "readSessionState" | "saveStateOrUpdateFields">;
  },
  onBasis?: (basis: string) => void,
): ExternalRuntimeProfile {
  const sessions = input.sessions ?? new SessionManager();
  const read = () => {
    const state = sessions.readSessionState(input.sessionId);
    if (!state) throw new Error(`external runtime Session is not materialized: ${input.sessionId}`);
    return state;
  };
  let state = read();
  const requested = normalizeRequested(input.requested);
  const changes = choiceChanges(state, requested);
  // A ceiling the run cannot honour is refused before any write.
  const view = changes ? { ...state, profileChoice: requested } : state;
  assertExternalPermissionCeiling(
    input.permissionMode,
    resolveBound(view, input.cwd, input.settingsScope).ceiling,
  );
  if (changes) {
    // A legacy name keeps its legacy patch; a three-state choice writes the Core field.
    const patch =
      typeof input.requested === "string"
        ? { workspaceProfile: input.requested }
        : { profileChoice: requested };
    if (!sessions.saveStateOrUpdateFields(state, patch)) {
      throw new Error(`Could not bind workspace profile for Session ${input.sessionId}`);
    }
    state = read();
  }
  const { choice, bound, basis } = resolveBound(state, input.cwd, input.settingsScope);
  if (
    (requested && profileChoiceKey(choice) !== profileChoiceKey(requested)) ||
    (input.expectedBasis !== undefined && basis !== input.expectedBasis)
  ) {
    throw new Error(`Workspace profile binding changed for Session ${input.sessionId}`);
  }
  onBasis?.(basis);
  return bound;
}

interface ProfileLookup {
  sessionId: string;
  cwd: string;
  settingsScope?: SettingsScope;
  projectTrusted: boolean;
}

function currentProfile(input: ProfileLookup) {
  const state = new SessionManager().readSessionState(input.sessionId);
  if (!state || state.sessionId !== input.sessionId) {
    throw new Error("External runtime Session is unavailable");
  }
  const { choice, name, profile } = resolveExternalRuntimeSessionProfile(
    state,
    input.cwd,
    new SettingsManager(input.cwd, input.settingsScope ?? "full", input.projectTrusted),
  );
  if (name && !profile) throw new Error(`Workspace profile "${name}" is unavailable`);
  return { choice, profile };
}

/** A changed or unreadable selection cannot lift a running Profile's restrictions. */
export function externalApprovalCeiling(input: ProfileLookup, boundName?: string) {
  const { profile } = currentProfile(input);
  if (profile?.name !== boundName) throw new Error("External runtime profile changed");
  return profile?.permissionCeiling;
}

/**
 * Read capability overrides at the tool boundary, not from the startup role
 * snapshot. Named and no-Profile choices replace the saved project Profile
 * overlay. An empty override keeps the ordinary user and project settings.
 */
export function readExternalRuntimeProfileOverrides(
  input: ProfileLookup,
): ReturnType<typeof profileOverridesFromDefinition> | undefined {
  const { choice, profile } = currentProfile(input);
  if (choice?.kind === "none") return {};
  return choice?.kind === "profile" && profile
    ? profileOverridesFromDefinition(profile)
    : undefined;
}

/** Developer-instruction section mirroring the native "Digital-Human Main Instruction". */
export function externalRuntimeProfileInstructions(
  profile: ExternalRuntimeProfile,
): string | undefined {
  if (!profile.name) return undefined;
  return [
    `Active CodeShell digital human (workspace profile): ${profile.name}`,
    profile.mainInstruction && `# Digital-Human Main Instruction\n\n${profile.mainInstruction}`,
    profile.profileMemoryDir &&
      'This digital human has portable memory: use the CodeShell Memory tools with location "profile" to read or save it.',
  ]
    .filter(Boolean)
    .join("\n\n");
}
