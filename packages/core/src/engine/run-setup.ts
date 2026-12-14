import type { ComposerOptions } from "../prompt/composer.js";
import { profileOverridesFromDefinition } from "../profile/activation.js";
import { resolveActiveWorkspaceProfile } from "../profile/resolve.js";
import { workspaceProfileDir } from "../profile/store.js";
import type { WorkspaceProfile } from "../profile/types.js";
import type { SettingsManager } from "../settings/manager.js";
import { buildSourcesContextSummary } from "../sources/context-summary.js";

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
  workspaceProfile: ReturnType<typeof resolveActiveWorkspaceProfile>;
  sessionProfileOverrides: ReturnType<typeof profileOverridesFromDefinition> | undefined;
  profileMemoryDir: string | undefined;
}

/** Resolve the digital-human profile bound to this run (session pin wins). */
export function resolveRunProfileState(args: {
  sessionWorkspaceProfile: string | undefined;
  cwd: string;
  settings: SettingsManager;
}): RunProfileState {
  const { sessionWorkspaceProfile, cwd, settings } = args;
  const workspaceProfile = resolveActiveWorkspaceProfile({
    ...(sessionWorkspaceProfile ? { sessionProfile: sessionWorkspaceProfile } : {}),
    cwd,
    settings,
  });
  if (sessionWorkspaceProfile && !workspaceProfile) {
    throw new Error(`Workspace profile "${sessionWorkspaceProfile}" is unavailable`);
  }
  const sessionProfileOverrides =
    sessionWorkspaceProfile && workspaceProfile
      ? profileOverridesFromDefinition(workspaceProfile)
      : undefined;
  const profileMemoryDir = workspaceProfile?.portableMemory
    ? workspaceProfileDir(workspaceProfile.name)
    : undefined;
  return { workspaceProfile, sessionProfileOverrides, profileMemoryDir };
}

export interface RunPromptComposerConfigInput {
  cwd: ComposerOptions["cwd"];
  workspace: ComposerOptions["workspace"];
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
