import { describe, expect, it } from "bun:test";

import type {
  ProtocolModelEntry as _InternalProtocolModelEntry,
  TaskInfo as _InternalTaskInfo,
} from "@cjhyy/code-shell-core/internal";
import type {
  BuildSourcesContextSummaryInput as _BuildSourcesContextSummaryInput,
  ConnectorAdapter as _ConnectorAdapter,
  EffectiveDisabledLists as _EffectiveDisabledLists,
  EffectiveSourceAccess as _EffectiveSourceAccess,
  ResolveActiveWorkspaceProfileInput as _ResolveActiveWorkspaceProfileInput,
  WorkspaceProfile as _WorkspaceProfile,
  WorkspaceProfileSubtree as _WorkspaceProfileSubtree,
} from "./index.js";
import * as publicApi from "./index.js";
import { CONTRACTS } from "./contracts.js";

// The full pinned runtime surface of the /internal host entry. /internal is the
// ONLY entry for these host-facing exports — index.ts no longer re-exports them
// (export-surface convergence, 2026-07-15). Keep this list in sync with
// index.internal.ts. Host-assembly surfaces (installer/marketplace/onboarding/
// updater) moved here in 0.8.
const expectedRuntimeExportsByPartition = {
  pluginAuthoring: [],
  externalFileProvenance: ["sanitizeExternalChangedFilesProvenance", "sanitizeGitBlobRef"],
  configuredTextModels: [
    "nativeProfileModel",
    "unavailableDirectoryModels",
    "configuredTextModelSnapshot",
    "readConfiguredTextModelSource",
    "resolveConfiguredTextModel",
  ],
  hostSharedServices: [
    "McpProbeConnectionError",
    "createMcpProbeConnection",
    "listSessionEntries",
    "openRegularSessionListFile",
    "readTranscriptLastMessage",
  ],
  sessionMessagePlan: ["validSessionMessagePlan"],
  sessionUsageStorage: ["descendantSessionIds", "detachSessionUsage", "reconcileUsageIndex"],
  processIdentity: [
    "currentProcessMark",
    "parseLinuxProcessStat",
    "parseProcessMark",
    "processGroupMembers",
    "processMarkStatus",
    "readProcessMark",
  ],
  modelTraces: [
    "ModelTraceStore",
    "DEFAULT_MODEL_TRACE_CONFIG",
    "MODEL_TRACE_CALL_TYPES",
    "isModelTraceCallType",
    "configureModelTracing",
    "withModelTraceContext",
    "recordModelTraceEvent",
    "recordExternalModelTrace",
    "clearModelTracingConfiguration",
    "createNativeModelTraceFrameDecoder",
  ],
  mcpCredentialBinding: [
    "McpResponseTooLargeError",
    "parseMcpElicitationUrl",
    "assertMcpOAuthCredentialBinding",
    "assertMcpResourceTarget",
    "normalizeMcpServerUrl",
  ],
  linkHostServices: [
    "executeFigmaMcpLinkAction",
    "isFigmaMcpCredential",
    "McpLinkActionError",
    "isLegacyLinkConnection",
    "previewLegacyLinkCleanup",
    "cleanupLegacyLinkConnections",
    "cleanupLegacyLinkConnectionsOnline",
    "disableLegacyLinks",
    "linkExecutionFence",
  ],
  "model-request-boundary": [
    "ModelRequestKeyStore",
    "assertDurableRequestOwner",
    "createIpcModelRequestSigner",
    "setDefaultModelRequestSigner",
  ],
  utils: [
    "getGraphemeSegmenter",
    "firstGrapheme",
    "lastGrapheme",
    "getWordSegmenter",
    "getRelativeTimeFormat",
    "getTimeZone",
    "getSystemLocaleLanguage",
    "env",
    "sliceAnsi",
    "execFileNoThrow",
    "findExecutable",
    "resolveExecutable",
    "setGitPathOverride",
    "resolveGit",
    "isGitAvailable",
    "resolveGitPath",
    "gte",
    "lock",
    "lockSync",
    "unlock",
    "check",
    "acquireFileLock",
    "acquireLockOnPath",
    "acquireWorkspaceWriteLock",
    "mutateJsonFile",
    "readBoundedJsonFile",
    "readBoundedJsonFileAsync",
    "DamagedFileError",
    "keepDamagedFile",
    "logForDebugging",
    "isEnvTruthy",
    "isEnvDefinedFalsy",
    "getClaudeConfigHomeDir",
    "isBareMode",
    "parseEnvVars",
    "shouldMaintainProjectWorkingDir",
    "getAWSRegion",
    "getDefaultVertexRegion",
    "getVertexRegionForModel",
    "startCapturingEarlyInput",
    "stopCapturingEarlyInput",
    "consumeEarlyInput",
    "hasEarlyInput",
    "seedEarlyInput",
    "isCapturingEarlyInput",
    "formatBytes",
    "formatToolArgs",
    "singleLine",
    "MAX_LINE_WIDTH",
    "TOOL_DOT_COLORS",
    "classifyBashLines",
    "formatDuration",
    "formatTokens",
    "getTheme",
    "resolveThemeSetting",
  ],
  workspaceAuthority: [
    "canonicalKey",
    "canonicalPath",
    "computeWorkspaceRootsDigest",
    "createWorkspaceContext",
    "legacySingleRootWorkspace",
    "validateWorkspaceContext",
    "workspacePrimaryRoot",
  ],
  panelRuntime: [
    "inspectRuntimePanelApp",
    "panelStartupApproval",
    "panelWorkspaceIdentity",
    "readPanelStartup",
    "writePanelStartup",
  ],
  settingsRecovery: [
    "inspectProjectSettingsRecovery",
    "repairProjectSettings",
    "restoreProjectSettings",
  ],
  projectTrust: [
    "setProjectTrustResolver",
    "registeredProjectTrust",
    "repositoryCheckout",
    "isProjectTrusted",
    "summarizeProjectTrust",
  ],
  repositoryGit: [
    "HARDENED_GIT_OPTIONS",
    "hardenedGitEnvironment",
    "repositoryGit",
    "repositoryGitSync",
    "RepositoryProgramsError",
  ],
  sessionUsageAccounting: ["normalizeCumulativeUsageCounters"],
  // Desktop's external runtime reports turn outcomes with the native rules.
  turnOutcomes: ["createTurnOutcomeTracker", "withOutcomeTrigger"],
  memoryMaintenance: [
    "MemoryOrchestrator",
    "runDueDream",
    "MEMORY_CLOSURE_IDLE_MS",
    "planMemoryClosure",
    "withMemoryClosureLease",
    "auxCachedRequest",
    "isEphemeralSessionState",
    "isQuickChatSessionId",
    "isExecutionEventQuery",
    "sanitizeContent",
  ],
  // Hosts strip engine context text from what leaves the machine.
  sessionContextPrivacy: ["isContextEvent", "withoutContextEvents", "withoutLocalContextState"],
  sessionOutputRecovery: [
    "OutputHistoryRecovery",
    "SessionOutputJournal",
    "SessionOutputPublisher",
    "OUTPUT_SESSION_REPLACED",
    "OutputDeltaJournal",
    "OUTPUT_DELTA_FLUSH_MS",
    "isStreamDelta",
    "needsIndependentOutput",
    "backupOutputJournal",
    "restoreOutputJournalBackup",
    "inspectOutputJournalRepair",
    "reclaimSessionOutput",
    "verifyOutputJournalForRecovery",
    "clearOutputRecoveryBarrier",
    "discardUnpublishedOutputTail",
    "isRetriableOutputFailure",
    "outputFailureMessage",
    "SessionOutputCoverageStore",
    "outputCoverageIncarnation",
    "outputHistoryEvents",
    "readOutputJournal",
    "readOutputJournalLegacyBase",
    "readPublishedOutputStream",
    "restoreOutputHistoryArchive",
    "applyHistoryArchiveOps",
    "displayHistoryFile",
    "foldHistoryEvent",
    "historyBlockIndex",
    "historyDetailField",
    "itemHistoryAttachments",
    "outputUserMessage",
    "historyAttachmentInput",
    "parseHistoryAttachmentInput",
    "attachmentReferenceDisplay",
    "formatAttachmentReferences",
    "splitAttachmentReferences",
    "createRunTiming",
  ],
  logging: ["rotateLogs", "recordUIEvent"],
  // Native approval and private worker RPC stay on the Host-only entry.
  nativeOperationBatches: [
    "DESKTOP_OPERATION_BATCH_METHOD",
    "allowsLinkAction",
    "createGithubIssueBatch",
    "githubIssueBatchPolicy",
    "isOperationBatchAuthorityFrame",
    "linkAuthoritySnapshot",
    "normalizeGithubIssueBatch",
    "readOperationSessionOwner",
    "createSessionOperationServices",
  ],
  managedRuntimes: [
    "createConstrainedDockerProcessHost",
    "createManagedRuntimeProvider",
    "ManagedRuntimeError",
    "createManagedDocumentParserResolver",
  ],
  toolSystemAndHostServices: [
    "createOperationHookHost",
    "createLinkOperationReviewStore",
    "getInteractiveApprovalBackend",
    "rememberedCommand",
    "defaultSandboxConfig",
    "buildNotificationMessage",
    "buildNotificationSummary",
    "notificationQueue",
    "agentNotificationBus",
    "notificationItemToStreamEvent",
    "startAutomation",
    "CronScheduler",
    "cronScheduler",
    "CronStore",
    "defaultCronStorePath",
    "bindCronToEngine",
    "cronRunOutcome",
    "isCronExpression",
    "parseCronExpression",
    "parsePluginAutomationInput",
    "nextCronTime",
    "validateSchedule",
    "validateJobTiming",
    "resolveWritePolicy",
    "wrapUntrustedInput",
    "runWriteJobInWorktree",
    "createOffBackend",
    "createFakeToolContext",
    "createToolRegistryHarness",
    "fileCache",
    "validateToolArgs",
    "asyncAgentRegistry",
    "backgroundJobRegistry",
    "backgroundShellManager",
    "endedShell",
    "readShellTail",
    "listBackgroundWorkForUI",
    "isBackgroundWorkChange",
    "observeBackgroundWorkChange",
    "reportBackgroundWorkChange",
    "cancelBackgroundWorkForUI",
    "findActiveBackgroundJobForExternalSession",
    "markBackgroundJobInterruptedForUI",
    "dropBackgroundJobHistoryForSession",
    "BackgroundContinuationController",
    "BackgroundResultDelivery",
    "BackgroundShellManager",
    "ENV_DENY_REGEX",
    "ENV_ALLOWLIST",
    "getImageProvider",
    "DEFAULT_IMAGE_MODEL",
    "transcribe",
    "resolveTranscribeProvider",
    "resolveSpeechConfiguration",
    "isTranscribeAvailable",
    "describeTranscribe",
    "BUILTIN_CATALOG",
    "getMergedCatalog",
    "resolveInstance",
    "loadUserCatalog",
    "userCatalogPath",
    "findCatalogEntry",
    "saveCatalogEntry",
    "deleteUserCatalogEntry",
    "catalogEntryOrigins",
  ],
  protocolExtensions: [
    "createInProcessClient",
    "browserActionBridge",
    "parseBrowserActionRequest",
    "USER_DECISION_TIMEOUT_MS",
    "recommendedAnswer",
    "goalGetPayload",
    "goalProgressSnapshot",
    "isGoalCutOff",
    "isGoalWaitAbandoned",
    "releaseGoalDriver",
  ],
  llmHostExtensions: [
    "defaultCacheDir",
    "fetchModelList",
    "sanitizeApiKey",
    "hasNonAsciiPrintable",
    "PROVIDER_KINDS",
    "capabilitiesFor",
    "reasoningControlFor",
    "REASONING_EFFORTS",
  ],
  extendedHostTypes: [],
  sourcesProfilesCapabilityControl: [
    "sourceCatalogPath",
    "sourceCredentialQuestion",
    "decideSourceCredential",
    "collectionConfig",
    "captureCollectionLocalFile",
    "readCollectionLocalFile",
    "normalizeCollectionUrl",
    "downloadCollectionUrl",
    "collectionUrlDocumentName",
    "listSourceDefinitions",
    "readSourceDefinition",
    "saveSourceDefinition",
    "insertSourceDefinitionsIfAbsent",
    "deleteSourceDefinition",
    "registerConnectorAdapter",
    "connectorAdapterFor",
    "mockAdapter",
    "LOCAL_FILES_SOURCE_ID",
    "uploadsDir",
    "localFilesSourceFor",
    "resolveUploadTarget",
    "localFilesAdapter",
    "listLocalFiles",
    "invalidateUploadedDocumentIndex",
    "createMcpResourceAdapter",
    "defaultMcpResourceAdapter",
    "listBindings",
    "bindSource",
    "unbindSource",
    "resolveEffectiveSourceAccess",
    "defaultCredentialStatus",
    "buildSessionTitle",
    "creationMount",
    "matchesStoredCreationMount",
    "persistentMacFileKey",
    "buildSourcesContextSummary",
    "deleteWorkspaceProfile",
    "listWorkspaceProfiles",
    "readWorkspaceProfile",
    "saveWorkspaceProfile",
    "workspaceProfileDir",
    "workspaceProfilesRoot",
    "activateWorkspaceProfile",
    "deactivateWorkspaceProfile",
    "workspaceProfileActivationSubtree",
    "planWorkspaceProfileSwitch",
    "previewProfilePluginExport",
    "validateProfilePluginExportSelection",
    "safeExportRelativePath",
    "PROFILE_PLUGIN_EXPORT_LIMITS",
    "effectiveProjectOverrides",
    "presetToolNames",
    "profileOverridesFromDefinition",
    "resolveActiveWorkspaceProfile",
    "resolveActiveWorkspaceProfileSelection",
    "workspaceProfilePresetFor",
    // Digital-human repos: a distribution channel parallel to the plugin
    // marketplace (profile/catalog-store.ts).
    "addHumanRepo",
    "listHumanRepoDetails",
    "listHumanRepos",
    "readAllHumanRepoEntries",
    "removeHumanRepo",
    "CapabilityService",
    "CapabilityNotFoundError",
    "projectBuiltin",
    "projectMcp",
    "projectSkills",
    "projectPlugins",
    "computeEffectiveDisabledLists",
  ],
  hostAssembly: [
    "composeRunSystemPrompt",
    "validatePluginComposerSvg",
    "pluginHookDiagnostics",
    "installPluginFromPath",
    "installPluginFromSource",
    "installPluginFromNpm",
    "resolveNpmPlugin",
    "downloadVerifiedNpmTarball",
    "NPM_PUBLIC_REGISTRY",
    "MAX_NPM_METADATA_BYTES",
    "extractNpmTar",
    "gunzipNpmTarball",
    "MAX_NPM_TARBALL_BYTES",
    "MAX_NPM_TAR_EXTRACTED_BYTES",
    "MAX_NPM_TAR_FILE_BYTES",
    "MAX_NPM_TAR_ENTRIES",
    "MAX_NPM_TAR_PATH_BYTES",
    "MAX_NPM_TAR_DEPTH",
    "installLocalPlugin",
    "installPluginFromArchive",
    "installReviewedLocalPlugin",
    "previewLocalPlugin",
    "LocalPluginReviewChangedError",
    "parseSource",
    "parseNpmPluginSource",
    "detectPluginFormat",
    "uninstallPluginByName",
    "uninstallPluginByNameAsync",
    "listInstalledPlugins",
    "updatePluginByName",
    "recoverInterruptedUpdates",
    "removeOldPluginVersions",
    "checkPluginUpdate",
    "claimBusinessCommit",
    "resolveNoRepoCwd",
    "runDetachedMemoryClosure",
    "usageOwnerFor",
    "withSessionHelperTrace",
    "installPlugin",
    "uninstallPlugin",
    "uninstallPluginAsync",
    "listInstalled",
    "addMarketplace",
    "createMarketplaceLifetime",
    "refreshMarketplace",
    "removeMarketplace",
    "listMarketplaces",
    "loadMarketplace",
    "parseMarketplaceInput",
    "deriveMarketplaceName",
    "hasApiKey",
    "resolveApiKey",
    "appendOnboardingResult",
    "detectEnvKeys",
    "getCurrentVersion",
    "checkForUpdate",
    "scheduleAutoInstallOnExit",
    "getUpdateAvailable",
    "getAutoUpdateDisabledReason",
  ],
} as const;

const expectedRuntimeExports = Object.values(expectedRuntimeExportsByPartition).flat();

// Host-only symbols that must NOT leak back onto the public root barrel.
// (Representative sample across the removed @internal partitions.)
const hostOnlySamples = [
  ...expectedRuntimeExportsByPartition.configuredTextModels,
  ...expectedRuntimeExportsByPartition.panelRuntime,
  ...expectedRuntimeExportsByPartition.processIdentity,
  "USER_DECISION_TIMEOUT_MS",
  "McpProbeConnectionError",
  "createMcpProbeConnection",
  "listSessionEntries",
  "openRegularSessionListFile",
  ...expectedRuntimeExportsByPartition.modelTraces,
  ...expectedRuntimeExportsByPartition.mcpCredentialBinding,
  ...expectedRuntimeExportsByPartition.linkHostServices,
  ...expectedRuntimeExportsByPartition.sessionUsageAccounting,
  ...expectedRuntimeExportsByPartition.sessionContextPrivacy,
  ...expectedRuntimeExportsByPartition.projectTrust,
  "composeRunSystemPrompt",
  "acquireWorkspaceWriteLock",
  "backupOutputJournal",
  "restoreOutputJournalBackup",
  "inspectOutputJournalRepair",
  "reclaimSessionOutput",
  "SessionOutputCoverageStore",
  "outputCoverageIncarnation",
  "outputHistoryEvents",
  "historyAttachmentInput",
  "parseHistoryAttachmentInput",
  "OutputHistoryRecovery",
  "collectionConfig",
  "captureCollectionLocalFile",
  "readCollectionLocalFile",
  "downloadCollectionUrl",
  "normalizeCollectionUrl",
  "collectionUrlDocumentName",
  "createConstrainedDockerProcessHost",
  "createOperationHookHost",
  "ModelRequestKeyStore",
  "assertDurableRequestOwner",
  "createIpcModelRequestSigner",
  "setDefaultModelRequestSigner",
  "createEphemeralModelRequestSigner",
  "currentModelRequestCall",
  "currentUsageAttempt",
  "inspectProjectSettingsRecovery",
  "repairProjectSettings",
  "restoreProjectSettings",
  "createManagedRuntimeProvider",
  "createManagedDocumentParserResolver",
  "invalidateUploadedDocumentIndex",
  "ManagedRuntimeError",
  "sliceAnsi",
  "getGraphemeSegmenter",
  "logForDebugging",
  "getTheme",
  "rotateLogs",
  "recordUIEvent",
  "notificationQueue",
  "cronScheduler",
  "asyncAgentRegistry",
  "backgroundShellManager",
  "listBackgroundWorkForUI",
  "isBackgroundWorkChange",
  "observeBackgroundWorkChange",
  "reportBackgroundWorkChange",
  "cancelBackgroundWorkForUI",
  "findActiveBackgroundJobForExternalSession",
  "markBackgroundJobInterruptedForUI",
  "dropBackgroundJobHistoryForSession",
  "ENV_DENY_REGEX",
  "transcribe",
  "getMergedCatalog",
  "resolveInstance",
  "createInProcessClient",
  "fetchModelList",
  "PROVIDER_KINDS",
  "listSourceDefinitions",
  "LOCAL_FILES_SOURCE_ID",
  "resolveUploadTarget",
  "activateWorkspaceProfile",
  "workspaceProfileActivationSubtree",
  "planWorkspaceProfileSwitch",
  "previewProfilePluginExport",
  "validateProfilePluginExportSelection",
  "safeExportRelativePath",
  "PROFILE_PLUGIN_EXPORT_LIMITS",
  "effectiveProjectOverrides",
  "CapabilityService",
  "computeEffectiveDisabledLists",
  "installPluginFromPath",
  "validatePluginComposerSvg",
  "pluginHookDiagnostics",
  "installPlugin",
  "previewLocalPlugin",
  "uninstallPluginByName",
  "uninstallPluginByNameAsync",
  "uninstallPluginAsync",
  "addMarketplace",
  "createMarketplaceLifetime",
  "parseMarketplaceInput",
  "resolveApiKey",
  "detectEnvKeys",
  "getCurrentVersion",
  "checkForUpdate",
  "canonicalKey",
  "canonicalPath",
  "computeWorkspaceRootsDigest",
  "createWorkspaceContext",
  "legacySingleRootWorkspace",
  "validateWorkspaceContext",
  "workspacePrimaryRoot",
] as const;

// Runtime members of the /extension capability contract (coding/arena imports).
const extensionRuntimeContract = [
  "sanitizeExternalChangedFilesProvenance",
  "sanitizeGitBlobRef",
  "createEphemeralModelRequestSigner",
  "currentModelRequestCall",
  "currentUsageAttempt",
  "SessionManager",
  "SettingsManager",
  "codeShellHome",
  "notificationQueue",
  "backgroundJobRegistry",
  "safeSpawnShell",
  "buildSandboxEnv",
  "resolveExecutable",
  "resolveGit",
  "isProjectTrusted",
  "projectTrustDecision",
  "repositoryCheckout",
  "readUserProjectRecords",
  "HARDENED_GIT_OPTIONS",
  "hardenedGitEnvironment",
  "repositoryGit",
  "repositoryGitSync",
  "invalidateFileCache",
  "BUILTIN_AGENT_PRESETS",
  "BUILTIN_TOOLS",
  "derivePresetExposure",
  "logger",
  "readSkillSnapshot",
  "InstructionBindingStore",
  "instructionHash",
  "runIsolatedInstruction",
  "acquireLockOnPath",
  "mutateJsonFile",
  "decodeUserText",
  "followFileLink",
  "writeUserFile",
  "editText",
  "toLf",
  "rememberFileEdit",
  "resolveLLMConfigForTag",
] as const;

// Stable workspace data-source schema/constants surface. Host runtime belongs
// to /internal; renderer/preload consumers only need these values and types.
const sourcePublicRuntimeContract = [
  "MAX_COLLECTION_ENTRIES",
  "CollectionConfigSchema",
  "CollectionEntrySchema",
  "CollectionLocalEntrySchema",
  "CollectionUrlEntrySchema",
  "SOURCE_ID_RE",
  "SOURCE_KINDS",
  "SourceDefinitionSchema",
  "WorkspaceSourceBindingSchema",
] as const;

describe("core public/internal export contract", () => {
  it("keeps plugin authoring on its CLI tooling entry", async () => {
    const authoring = await import("@cjhyy/code-shell-core/internal/plugin-authoring");
    expect(Object.keys(authoring).sort()).toEqual([
      "developAuthorPlugin",
      "initNativePlugin",
      "replayAuthorPluginHook",
      "validateAuthorPlugin",
    ]);
  });
  it("keeps the stable public API without host process state", () => {
    expect(publicApi.Engine).toBeDefined();
    expect(publicApi.createServer).toBeDefined();
    expect(publicApi.WorkspaceProfileSchema).toBeDefined();
    expect(publicApi.WORKSPACE_PROFILE_NAME_RE).toBeDefined();
    for (const name of sourcePublicRuntimeContract) {
      expect(publicApi[name], `public root must export ${name}`).toBeDefined();
    }

    // CONTRACTS: read-only contract version table, public and host-state free.
    expect(publicApi.CONTRACTS).toBe(CONTRACTS);

    expect(publicApi).not.toHaveProperty("getSessionId");
    expect(publicApi).not.toHaveProperty("markScrollActivity");
    expect(publicApi).not.toHaveProperty("Arena");
    expect(publicApi).not.toHaveProperty("formatArenaResult");

    // Host-only surface has moved to /internal (or /extension); the public
    // barrel must not re-grow it.
    for (const name of hostOnlySamples) {
      expect(publicApi, `${name} must stay off the public root barrel`).not.toHaveProperty(name);
    }
  });

  it("exposes the complete host-only runtime surface from the source internal entry", async () => {
    const internalApi = await import("./index.internal.js");
    const panelApi = await import("./index.panel-console.js");
    expect(panelApi.readPanelStartup).toBe(internalApi.readPanelStartup);
    for (const name of ["readPanelStartupState", "desktopConsoleSelection"]) {
      expect(panelApi).toHaveProperty(name);
      expect(publicApi).not.toHaveProperty(name);
      expect(internalApi).not.toHaveProperty(name);
    }
    expect(panelApi.writePanelStartup).toBe(internalApi.writePanelStartup);
    expect(panelApi.inspectProjectPanelApps).toBe(publicApi.inspectProjectPanelApps);
    expect(panelApi).not.toHaveProperty("Engine");
    const internalExports = internalApi as Record<string, unknown>;
    const publicExports = publicApi as Record<string, unknown>;

    expect(new Set(expectedRuntimeExports).size).toBe(expectedRuntimeExports.length);
    expect(Object.keys(internalApi).sort()).toEqual([...expectedRuntimeExports].sort());
    expect(internalApi.USER_DECISION_TIMEOUT_MS).toBe(600_000);

    // Where a symbol is intentionally shared with the public barrel (process
    // singletons and helpers that SDK users legitimately need too), the two
    // entries must resolve to the same reference.
    for (const exportName of expectedRuntimeExports) {
      if (exportName in publicExports) {
        expect(internalExports[exportName], `${exportName} identity across entries`).toBe(
          publicExports[exportName],
        );
      }
    }

    // /internal is a focused host barrel rather than a duplicate of index.ts.
    expect(internalApi).not.toHaveProperty("Engine");
    expect(internalApi).not.toHaveProperty("Arena");
  });

  it("exposes the capability contract from the extension entry with singleton identity", async () => {
    const extensionApi = (await import("./index.extension.js")) as Record<string, unknown>;
    const internalApi = (await import("./index.internal.js")) as Record<string, unknown>;

    for (const name of extensionRuntimeContract) {
      expect(extensionApi[name], `/extension must export ${name}`).toBeDefined();
    }

    // Process singletons shared by hosts (via /internal) and capability
    // packages (via /extension) must be the same instance.
    expect(extensionApi.notificationQueue).toBe(internalApi.notificationQueue);
    for (const name of ["sanitizeExternalChangedFilesProvenance", "sanitizeGitBlobRef"]) {
      expect(extensionApi[name]).toBe(internalApi[name]);
      expect(publicApi).not.toHaveProperty(name);
    }

    // Shared host helpers must retain their identity across supported entries.
    expect(extensionApi.acquireLockOnPath).toBe(internalApi.acquireLockOnPath);
    expect(extensionApi.mutateJsonFile).toBe(internalApi.mutateJsonFile);
    expect(extensionApi.resolveLLMConfigForTag).toBe(publicApi.resolveLLMConfigForTag);

    // The extension entry stays narrow: no Engine, no host UI utilities.
    for (const name of [
      "McpProbeConnectionError",
      "createMcpProbeConnection",
      "listSessionEntries",
    ])
      expect(extensionApi).not.toHaveProperty(name);
    expect(extensionApi).not.toHaveProperty("Engine");
    expect(extensionApi).not.toHaveProperty("sliceAnsi");
    expect(extensionApi).not.toHaveProperty("acquireWorkspaceWriteLock");
    expect(extensionApi).not.toHaveProperty("OutputHistoryRecovery");
    for (const name of [
      ...expectedRuntimeExportsByPartition.modelTraces,
      ...expectedRuntimeExportsByPartition.mcpCredentialBinding,
      ...expectedRuntimeExportsByPartition.linkHostServices,
      ...expectedRuntimeExportsByPartition.sessionUsageAccounting,
    ]) {
      expect(extensionApi, `${name} belongs to the host-only contract`).not.toHaveProperty(name);
    }
    for (const name of [
      "InstructionBindingStore",
      "InstructionSnapshotSchema",
      "instructionHash",
      "runIsolatedInstruction",
    ]) {
      expect(publicApi, `${name} belongs to the trusted capability contract`).not.toHaveProperty(
        name,
      );
    }
    for (const name of [
      "canonicalKey",
      "canonicalPath",
      "computeWorkspaceRootsDigest",
      "createWorkspaceContext",
      "legacySingleRootWorkspace",
      "validateWorkspaceContext",
      "workspacePrimaryRoot",
    ]) {
      expect(extensionApi, `${name} is host-only workspace authority`).not.toHaveProperty(name);
    }
  });

  it("limits ledger custody to the dedicated Host operations entry", async () => {
    const operations = await import("./index.operations.js");
    const expected = [
      "GITHUB_OPERATION_CONFLICT_SCOPE",
      "OperationErrorBudget",
      "ScopedRunLedger",
      "isOperationLedgerRequest",
      "readProtectedOperationKey",
    ];
    expect(Object.keys(operations).sort()).toEqual(expected);
    const extension = await import("./index.extension.js");
    const internal = await import("./index.internal.js");
    for (const name of expected) {
      for (const entry of [publicApi, extension, internal]) expect(entry).not.toHaveProperty(name);
    }
  });

  it("keeps the one-shot runner on the public SDK", () => {
    expect(publicApi.EngineRunner).toBeFunction();
  });

  it("declares the internal package subpath and an exact source alias", async () => {
    const packageJson = await Bun.file(new URL("../package.json", import.meta.url)).json();
    const rootTsconfig = await Bun.file(new URL("../../../tsconfig.json", import.meta.url)).json();

    expect(packageJson.exports["./internal"]).toEqual({
      types: "./dist/index.internal.d.ts",
      import: "./dist/index.internal.js",
    });
    expect(rootTsconfig.compilerOptions.paths["@cjhyy/code-shell-core/internal"]).toEqual([
      "packages/core/src/index.internal.ts",
    ]);
    expect(packageJson.exports["./internal/operations"]).toEqual({
      types: "./dist/index.operations.d.ts",
      import: "./dist/index.operations.js",
    });
    expect(packageJson.exports["./internal/panel-console"]).toEqual({
      types: "./dist/index.panel-console.d.ts",
      import: "./dist/index.panel-console.js",
    });
    expect(
      rootTsconfig.compilerOptions.paths["@cjhyy/code-shell-core/internal/panel-console"],
    ).toEqual(["packages/core/src/index.panel-console.ts"]);
    expect(
      rootTsconfig.compilerOptions.paths["@cjhyy/code-shell-core/internal/operations"],
    ).toEqual(["packages/core/src/index.operations.ts"]);
    expect(packageJson.exports["./extension"]).toEqual({
      types: "./dist/index.extension.d.ts",
      import: "./dist/index.extension.js",
    });
    expect(rootTsconfig.compilerOptions.paths["@cjhyy/code-shell-core/extension"]).toEqual([
      "packages/core/src/index.extension.ts",
    ]);
  });

  it("gives native plugin authors an SDK entry that loads nothing else", async () => {
    const packageJson = await Bun.file(new URL("../package.json", import.meta.url)).json();
    expect(packageJson.exports["./plugin"]).toEqual({
      types: "./dist/plugin-sdk.d.ts",
      import: "./dist/plugin-sdk.js",
    });
    const sdk = await import("./plugin-sdk.js");
    expect(Object.keys(sdk).sort()).toEqual(["PLUGIN_API_VERSION", "definePlugin"]);
    expect(sdk.PLUGIN_API_VERSION).toBe(CONTRACTS.pluginApi);
    // A plugin that bundles definePlugin must not drag core along.
    const source = await Bun.file(new URL("./plugin-sdk.ts", import.meta.url)).text();
    expect(source).not.toMatch(/^\s*import\s/m);

    // Hosts approve, review and watch native plugins through the public root.
    for (const name of [
      "approvePlugin",
      "revokePlugin",
      "listNativePlugins",
      "nativePluginNotificationsGranted",
      "nativePluginHostCapabilityGranted",
      "nativePluginCoreCapabilityGranted",
      "reviewNativePlugin",
      "setNativePluginNotifications",
      "setNativePluginHostCapability",
      "setNativePluginCoreCapability",
      "NATIVE_PLUGINS_STATUS_QUERY",
      "NATIVE_PLUGINS_RESTART_QUERY",
      "NATIVE_PLUGINS_LOG_QUERY",
    ]) {
      expect((publicApi as Record<string, unknown>)[name], name).toBeDefined();
    }
  });
});
