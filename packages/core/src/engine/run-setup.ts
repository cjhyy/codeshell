import type { ComposerOptions } from "../prompt/composer.js";
import type { EffectiveDisabledLists } from "../capability-control/disabled-lists.js";
import { scanSkills } from "../skills/scanner.js";
import { profileOverridesFromDefinition } from "../profile/activation.js";
import { resolveActiveWorkspaceProfileSelection } from "../profile/resolve.js";
import { workspaceProfileDir } from "../profile/store.js";
import type { WorkspaceProfile } from "../profile/types.js";
import { readSessionProfileChoice, type ProfileChoice } from "../session/profile-choice.js";
import type { SessionState } from "../types.js";
import type { SettingsManager } from "../settings/manager.js";
import { buildSourcesContextSummary } from "../sources/context-summary.js";
import type { ToolContext } from "../tool-system/context.js";

/**
 * Build ScanOptions.compatFileNames from the user's instruction compat toggles.
 * Primary file name stays hard-wired to CODESHELL.md (not exposed). Turning a
 * compat flag off only drops the same-named .md (CLAUDE.md / AGENTS.md); the
 * .claude/ subdir, *.local.md and rules/ are intentionally NOT linked.
 * undefined (instructions omitted) means both stay on — backward compatible.
 */
export function compatFileNamesFrom(instructions?: {
  compatClaude?: boolean;
  compatCodex?: boolean;
}): string[] {
  const names: string[] = [];
  if (instructions?.compatClaude !== false) names.push("CLAUDE.md");
  if (instructions?.compatCodex !== false) names.push("AGENTS.md");
  return names;
}

export interface RunProfileState {
  workspaceProfile: WorkspaceProfile | undefined;
  sessionProfileOverrides: ReturnType<typeof profileOverridesFromDefinition> | undefined;
  profileMemoryDir: string | undefined;
}

/** The parent run's resolved Profile and capability restrictions for its native Agent. */
export interface ChildProfileScope {
  cwd: string;
  choice: ProfileChoice | undefined;
  overrides: RunProfileState["sessionProfileOverrides"];
  disabledLists: EffectiveDisabledLists;
  skillAllowlist?: readonly string[];
  toolAllowlist?: readonly string[];
}

export function captureChildProfileScope(
  parent: SessionState,
  cwd: string,
  name: string | undefined,
  overrides: ChildProfileScope["overrides"],
  disableWorkspaceProfile: boolean | undefined,
  toolCtx: ToolContext,
  disabledLists: () => EffectiveDisabledLists,
): ChildProfileScope {
  // The parent run is already resolved. Its kind's eligibility to select a
  // profile does not change the scope its native children must inherit.
  const parentChoice = readSessionProfileChoice(parent);
  const choice: ProfileChoice | undefined = name
    ? { kind: "profile", name }
    : parentChoice?.kind === "none" || disableWorkspaceProfile
      ? { kind: "none" }
      : parentChoice?.kind === "inherit"
        ? parentChoice
        : undefined;
  return {
    cwd,
    choice,
    overrides,
    disabledLists: disabledLists(),
    skillAllowlist: toolCtx.allowedToolNames?.has("Skill") === false ? [] : toolCtx.skillAllowlist,
    toolAllowlist: toolCtx.allowedToolNames && [...toolCtx.allowedToolNames],
  };
}

/** Resolve the digital-human profile bound to this run (session pin wins). */
export function resolveRunProfileState(args: {
  sessionWorkspaceProfile?: string;
  profileChoice?: ProfileChoice;
  cwd: string;
  settings: SettingsManager;
}): RunProfileState {
  const { sessionWorkspaceProfile, profileChoice, cwd, settings } = args;
  const { name, profile: workspaceProfile } = resolveActiveWorkspaceProfileSelection({
    sessionProfile: sessionWorkspaceProfile || undefined,
    profileChoice,
    cwd,
    settings,
  });
  if ((profileChoice || sessionWorkspaceProfile) && name && !workspaceProfile) {
    throw new Error(`Workspace profile "${name}" is unavailable`);
  }
  const named = profileChoice ? profileChoice.kind === "profile" : Boolean(sessionWorkspaceProfile);
  const sessionProfileOverrides =
    profileChoice?.kind === "none"
      ? {} // An empty overlay bypasses the Profile snapshot while retaining direct project settings.
      : named && workspaceProfile
        ? profileOverridesFromDefinition(
            workspaceProfile,
            workspaceProfile.exclusiveCapabilities
              ? { skills: scanSkills(cwd).map((skill) => skill.name) }
              : undefined,
          )
        : undefined;
  const profileMemoryDir = workspaceProfile?.portableMemory
    ? workspaceProfileDir(workspaceProfile.name)
    : undefined;
  return { workspaceProfile, sessionProfileOverrides, profileMemoryDir };
}

export function isRunSourceProfileCurrent(
  state: SessionState | undefined,
  cwd: string,
  settings: SettingsManager,
  name: string | undefined,
): boolean {
  if (!state) return false;
  try {
    return (
      resolveActiveWorkspaceProfileSelection({
        cwd,
        settings,
        profileChoice: readSessionProfileChoice(state),
      }).name === name
    );
  } catch {
    return false;
  }
}

export interface RunPromptComposerConfigInput {
  cwd: ComposerOptions["cwd"];
  workspace: ComposerOptions["workspace"];
  projectTrusted?: ComposerOptions["projectTrusted"];
  /** Standing brief persisted on the Session (see SessionState.sessionBrief). */
  sessionBrief?: ComposerOptions["sessionBrief"];
  /** SessionState.startedAt: the date the head context message states. */
  sessionStartedAt?: ComposerOptions["sessionStartedAt"];
  model: ComposerOptions["model"];
  preset: ComposerOptions["preset"];
  customSystemPrompt: ComposerOptions["customSystemPrompt"];
  appendSystemPrompt: ComposerOptions["appendSystemPrompt"];
  responseLanguage: ComposerOptions["responseLanguage"];
  userProfile: ComposerOptions["userProfile"];
  workspaceProfile: WorkspaceProfile | undefined;
  sourceSettingsScope?: import("../settings/manager.js").SettingsScope;
  isSourceProfileCurrent?(): boolean;
  profileMemoryDir: ComposerOptions["profileMemoryDir"];
  instructionCompatFileNames: NonNullable<
    NonNullable<ComposerOptions["instructionOptions"]>["compatFileNames"]
  >;
  instructionBoundaryFinder: NonNullable<
    NonNullable<ComposerOptions["instructionOptions"]>["boundaryFinder"]
  >;
  disabledSkills: ComposerOptions["disabledSkills"];
  disabledPlugins: ComposerOptions["disabledPlugins"];
  skillAllowlist: ComposerOptions["skillAllowlist"];
  skillListing?: ComposerOptions["skillListing"];
  memoriesMaxAgeDays: ComposerOptions["memoriesMaxAgeDays"];
  memoryCurrentProjectOnly?: ComposerOptions["memoryCurrentProjectOnly"];
  disableInstructions?: ComposerOptions["disableInstructions"];
  disableMemoryContext?: ComposerOptions["disableMemoryContext"];
  disableCapabilityContext?: ComposerOptions["disableCapabilityContext"];
  disableSourcesContext?: ComposerOptions["disableSourcesContext"];
  goalToolState: ComposerOptions["goalToolState"];
  capabilityPromptSections: ComposerOptions["capabilityPromptSections"];
  dynamicContextProviders: ComposerOptions["dynamicContextProviders"];
  providerSession?: ComposerOptions["providerSession"];
  providerRunParams?: ComposerOptions["providerRunParams"];
  getSettingsManager: () => SettingsManager;
  toolCatalog: ComposerOptions["toolCatalog"];
  toolDiscovery?: ComposerOptions["toolDiscovery"];
  behaviorToolNames?: ComposerOptions["behaviorToolNames"];
}

/** Build the prompt-composer options for a run without capturing the Engine facade. */
export function buildPromptComposerConfig(args: RunPromptComposerConfigInput): ComposerOptions {
  const {
    cwd,
    workspace,
    projectTrusted,
    model,
    preset,
    customSystemPrompt,
    appendSystemPrompt,
    responseLanguage,
    userProfile,
    workspaceProfile,
    sessionBrief,
    profileMemoryDir,
    instructionCompatFileNames,
    instructionBoundaryFinder,
    disabledSkills,
    disabledPlugins,
    skillAllowlist,
    skillListing,
    memoriesMaxAgeDays,
    memoryCurrentProjectOnly,
    disableInstructions,
    disableMemoryContext,
    disableCapabilityContext,
    disableSourcesContext,
    goalToolState,
    capabilityPromptSections,
    dynamicContextProviders,
    providerSession,
    providerRunParams,
    getSettingsManager,
    toolCatalog,
    toolDiscovery,
    behaviorToolNames,
  } = args;

  return {
    cwd,
    workspace,
    projectTrusted,
    model,
    preset,
    customSystemPrompt,
    appendSystemPrompt,
    responseLanguage,
    userProfile,
    // WorkspaceProfile（数字人）：mainInstruction 从库活读（settings 只记名字）。
    // 命名注意：engine 的局部变量 `profile` 已被 RunBehaviorProfile 占用。
    profileMainInstruction: workspaceProfile?.mainInstruction,
    // Also prioritizes installed profile skills in the bounded listing. `requires` installs per project,
    // so a profile summoned where the install never ran would otherwise instruct
    // the model to call skills that do not exist here.
    profileDeclaredSkills: workspaceProfile?.skills,
    skillListing,
    sessionBrief,
    sessionStartedAt: args.sessionStartedAt,
    profileMemoryDir,
    instructionOptions: {
      compatFileNames: instructionCompatFileNames,
      boundaryFinder: instructionBoundaryFinder,
    },
    disabledSkills,
    disabledPlugins,
    skillAllowlist,
    memoriesMaxAgeDays,
    memoryCurrentProjectOnly,
    disableInstructions,
    disableMemoryContext,
    disableCapabilityContext,
    disableSourcesContext,
    goalToolState,
    capabilityPromptSections,
    dynamicContextProviders,
    ...(providerSession ? { providerSession } : {}),
    ...(providerRunParams ? { providerRunParams } : {}),
    sourcesContextProvider: () =>
      buildSourcesContextSummary({
        cwd,
        settings: getSettingsManager(),
        settingsScope: args.sourceSettingsScope,
        workspaceProfileName: workspaceProfile?.name,
        isSourceProfileCurrent: args.isSourceProfileCurrent,
      }),
    toolCatalog,
    toolDiscovery,
    behaviorToolNames,
  };
}
