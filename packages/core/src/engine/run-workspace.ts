/**
 * Run-workspace resolution — the pre-session phase of Engine.runExclusive:
 * pins session kind, resolves the switchable work-Session profile binding,
 * behavior profile / permission mode / plan mode, workspace resume (with its
 * two early-return shapes), and the effective cwd. Pure of Engine — everything
 * arrives via the args object (run-setup.ts / run-image-input.ts style).
 */
import type { SessionKind } from "../types.js";
import { isDeepStrictEqual } from "node:util";
import type { SessionManager } from "../session/session-manager.js";
import {
  parseProfileChoice,
  type ProfileChoice,
  type SessionRunProfileBinding,
} from "../session/profile-choice.js";
import { sessionPermissions } from "../session/run-permission-profile.js";
import { newSessionPermission, type PermissionMode } from "../permission-mode.js";
import type { SettingsManager } from "../settings/manager.js";
import type { EngineConfig, EngineResult } from "./types.js";
import type { EngineRunOptions, RunBehaviorProfile } from "./run-types.js";
import { resolveRunProfileState, type RunProfileState } from "./run-setup.js";
import {
  assertProfilePermissionCeiling,
  continuationPermission,
} from "../profile/permission-ceiling.js";
import type { ChildProfileScope } from "./run-setup.js";
import { canonicalKey } from "../workspace/canonical-key.js";
import {
  legacySingleRootWorkspace,
  validateWorkspaceContext,
  workspacePrimaryRoot,
  type WorkspaceContext,
} from "../workspace/workspace-context.js";

/**
 * Resolve the working directory for a run. Precedence for legacy sessions:
 *   options.cwd  >  resumed session's state.cwd  >  config.cwd  >  process.cwd()
 * (Moved verbatim from engine.ts; engine.ts re-exports it for compatibility.)
 */
export function resolveRunCwd(args: {
  optionCwd?: string;
  sessionCwd?: string;
  configCwd?: string;
  processCwd: string;
}): string {
  return args.optionCwd ?? args.sessionCwd ?? args.configCwd ?? args.processCwd;
}

/**
 * What a run gets when nothing names a permission: its Session's own, at most
 * the built-in default. A run that nobody sent also keeps to the one before it.
 * The records are no grant, so they only narrow.
 */
export function unnamedRunPermission(
  sessions: Pick<SessionManager, "exists" | "readSessionState"> | undefined,
  sessionId: string | undefined,
  unsent = false,
): PermissionMode {
  const { own, lastRun } = sessionPermissions(sessions, sessionId);
  const held = continuationPermission(own, newSessionPermission);
  return unsent ? continuationPermission(lastRun, held) : held;
}

export interface RunWorkspaceResolution {
  sessionKind: SessionKind;
  profileBinding: SessionRunProfileBinding & { choice?: ProfileChoice };
  profile: RunBehaviorProfile | undefined;
  profileParams: Readonly<Record<string, unknown>>;
  runPermissionMode: NonNullable<EngineConfig["permissionMode"]>;
  runPlanMode: boolean;
  /** Plan mode that only the Session's record asks for. */
  carriedPlan: boolean;
  /** What the Session's next run starts from when it names no permission. */
  ownPermission: PermissionMode;
  cwd: string;
  workspaceContext: WorkspaceContext;
  /** False only for the compatibility context synthesized from a lone cwd. */
  authoritativeWorkspaceContext: boolean;
  profileState: RunProfileState;
}

export type ResolveRunWorkspaceResult =
  | { ok: true; resolution: RunWorkspaceResolution }
  | { ok: false; result: EngineResult };

export async function resolveRunWorkspace(args: {
  options: EngineRunOptions | undefined;
  sessionManager: Pick<
    SessionManager,
    | "exists"
    | "readSessionKind"
    | "readSessionProfileChoice"
    | "resolveSessionWorkspaceForResume"
    | "readSessionMainRoot"
    | "readSessionProjectBinding"
    | "readSessionState"
  >;
  resolveBehaviorProfile: (
    sessionKind: string,
    behaviorMode: string | undefined,
  ) => RunBehaviorProfile | undefined;
  configPermissionMode: EngineConfig["permissionMode"];
  configCwd: string | undefined;
  configWorkspaceContext: WorkspaceContext | undefined;
  childProfileScope?: ChildProfileScope;
  settings: SettingsManager;
  processCwd: string;
}): Promise<ResolveRunWorkspaceResult> {
  const { options } = args;
  const persistedSessionKind =
    options?.sessionId && args.sessionManager.exists(options.sessionId)
      ? args.sessionManager.readSessionKind(options.sessionId)
      : undefined;
  if (
    persistedSessionKind !== undefined &&
    options?.kind !== undefined &&
    persistedSessionKind !== options.kind
  ) {
    throw new Error(
      `session kind mismatch: persisted ${persistedSessionKind}, requested ${options.kind}`,
    );
  }
  const sessionKind = persistedSessionKind ?? options?.kind ?? "work";
  const expected =
    options?.sessionId && args.sessionManager.exists(options.sessionId)
      ? args.sessionManager.readSessionProfileChoice(options.sessionId)
      : undefined;
  const explicit =
    options?.profileChoice !== undefined
      ? parseProfileChoice(options.profileChoice)
      : options?.workspaceProfile
        ? parseProfileChoice({ kind: "profile", name: options.workspaceProfile })
        : undefined;
  const childScope = args.childProfileScope;
  const scopedChoice = childScope?.choice;
  if (
    childScope &&
    [explicit, expected].some(
      (value) =>
        value &&
        !isDeepStrictEqual(value, scopedChoice) &&
        !(value.kind === "inherit" && !scopedChoice),
    )
  ) {
    throw new Error("Child Session does not match the parent workspace profile");
  }
  const requested = childScope ? (expected ? undefined : childScope.choice) : explicit;
  const choice = requested ?? expected;
  if (sessionKind !== "work" && choice) {
    throw new Error(`session kind ${sessionKind} cannot bind a workspace profile`);
  }
  const profile = args.resolveBehaviorProfile(sessionKind, options?.behaviorMode);
  // Normalize per-run profile parameters. The legacy pet-named run options
  // fold into the generic bag (runtimeContext / workspaces) so existing
  // hosts keep working; an explicit profileParams entry wins on key clash.
  const profileParams: Readonly<Record<string, unknown>> = {
    ...(options?.petRuntimeContext !== undefined
      ? { runtimeContext: options.petRuntimeContext }
      : {}),
    ...(options?.petWorkspaces !== undefined ? { workspaces: options.petWorkspaces } : {}),
    ...(options?.profileParams ?? {}),
  };
  const planModeDisabled = profile?.disablePlanMode === true;
  const namedPermissionMode =
    profile?.forcePermissionMode ?? options?.permissionMode ?? args.configPermissionMode;
  // Only a run somebody sent says what they want of the Session.
  const unsent =
    options?.injected === true ||
    options?.continues === true ||
    (options?.trigger ?? "user") !== "user";
  let runPermissionMode =
    namedPermissionMode ?? unnamedRunPermission(args.sessionManager, options?.sessionId, unsent);
  if (!planModeDisabled && options?.planMode === true) {
    runPermissionMode = "plan";
  } else if (!planModeDisabled && options?.planMode === false && runPermissionMode === "plan") {
    runPermissionMode = namedPermissionMode ? "acceptEdits" : "default";
  }
  const runPlanMode = runPermissionMode === "plan";
  const ownPermission = unsent
    ? sessionPermissions(args.sessionManager, options?.sessionId).own
    : runPermissionMode;
  const workspaceResume =
    options?.sessionId && args.sessionManager.exists(options.sessionId)
      ? await args.sessionManager.resolveSessionWorkspaceForResume(options.sessionId)
      : undefined;
  if (workspaceResume && !workspaceResume.ok) {
    return workspaceError(options?.sessionId, workspaceResume.message);
  }
  if (
    workspaceResume?.ok &&
    workspaceResume.reason === "worktree_missing_branch_gone" &&
    workspaceResume.message
  ) {
    return workspaceError(options?.sessionId, workspaceResume.message);
  }

  // Existing P1 sessions resolve cwd from SessionWorkspace, even if the host
  // passes a stale cwd. Legacy sessions without workspace keep the historical
  // explicit-cwd precedence for backward compatibility.
  const workspaceCwd =
    workspaceResume?.ok && workspaceResume.reason !== "legacy" ? workspaceResume.cwd : undefined;
  const sessionCwd =
    workspaceCwd === undefined && options?.cwd === undefined && options?.sessionId
      ? workspaceResume?.ok
        ? workspaceResume.cwd
        : args.sessionManager.readSessionMainRoot(options.sessionId)
      : undefined;
  const cwd =
    workspaceCwd ??
    resolveRunCwd({
      optionCwd: options?.cwd,
      sessionCwd,
      configCwd: args.configCwd,
      processCwd: args.processCwd,
    });
  if (childScope && canonicalKey(childScope.cwd) !== canonicalKey(cwd)) {
    throw new Error("Child workspace cannot honor the parent workspace profile");
  }
  const rawWorkspaceContext = options?.workspaceContext ?? args.configWorkspaceContext;
  let workspaceContext: WorkspaceContext;
  try {
    workspaceContext = rawWorkspaceContext
      ? validateWorkspaceContext(rawWorkspaceContext)
      : legacySingleRootWorkspace(cwd);
  } catch (error) {
    return workspaceError(
      options?.sessionId,
      error instanceof Error ? error.message : String(error),
    );
  }
  const authoritativeWorkspaceContext = rawWorkspaceContext !== undefined;
  const primary = workspacePrimaryRoot(workspaceContext);
  if (canonicalKey(primary.path) !== canonicalKey(cwd)) {
    return workspaceError(
      options?.sessionId,
      `WorkspaceContext primary does not match effective cwd: ${primary.path} != ${cwd}`,
    );
  }
  if (
    workspaceResume?.ok &&
    workspaceResume.reason !== "legacy" &&
    canonicalKey(workspaceResume.workspace.root) !== canonicalKey(primary.path)
  ) {
    return workspaceError(
      options?.sessionId,
      "WorkspaceContext primary does not match SessionWorkspace",
    );
  }
  const binding = options?.sessionId
    ? args.sessionManager.readSessionProjectBinding(options.sessionId)
    : undefined;
  if (binding && !authoritativeWorkspaceContext) {
    return workspaceError(
      options?.sessionId,
      "bound Session requires an authoritative WorkspaceContext",
    );
  }
  if (
    binding &&
    (binding.projectId !== workspaceContext.projectId ||
      binding.mainRootId !== workspaceContext.sessionMainRootId)
  ) {
    return workspaceError(
      options?.sessionId,
      "WorkspaceContext does not match persisted project binding",
    );
  }
  const profileState =
    profile?.disableWorkspaceProfile && !choice
      ? {
          workspaceProfile: undefined,
          sessionProfileOverrides: undefined,
          profileMemoryDir: undefined,
        }
      : resolveRunProfileState({
          profileChoice: choice,
          cwd,
          settings: args.settings,
        });
  if (profile?.disableWorkspaceProfile && profileState.workspaceProfile) {
    throw new Error("This run behavior cannot use the selected workspace profile");
  }
  assertProfilePermissionCeiling(
    runPermissionMode,
    profileState.workspaceProfile?.permissionCeiling,
  );
  if (childScope) {
    if (scopedChoice?.kind !== "profile" && profileState.workspaceProfile) {
      throw new Error("Child workspace cannot honor the parent workspace profile");
    }
    profileState.sessionProfileOverrides = childScope.overrides;
  }
  const assertAvailable =
    (childScope || choice) && choice?.kind !== "none"
      ? () => {
          const current = resolveRunProfileState({
            profileChoice: choice,
            cwd,
            settings: args.settings,
          });
          if (!isDeepStrictEqual(current.workspaceProfile, profileState.workspaceProfile)) {
            throw new Error("Selected workspace profile changed before the run started");
          }
        }
      : undefined;

  return {
    ok: true,
    resolution: {
      sessionKind,
      profileBinding: { expected, requested, choice, assertAvailable },
      profile,
      profileParams,
      runPermissionMode,
      runPlanMode,
      carriedPlan: runPlanMode && !namedPermissionMode && !options?.planMode,
      ownPermission,
      cwd,
      workspaceContext,
      authoritativeWorkspaceContext,
      profileState,
    },
  };
}

function workspaceError(sessionId: string | undefined, message: string): ResolveRunWorkspaceResult {
  return {
    ok: false,
    result: {
      text: `ERROR: ${message}`,
      // Like other initialization failures, this run never reached a model
      // turn. Hosts must see a failure rather than report a completed delivery.
      reason: "model_error",
      sessionId: sessionId ?? "workspace-invalid",
      turnCount: 0,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    },
  };
}
