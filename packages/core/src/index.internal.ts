/**
 * Internal host API for the in-repo TUI and desktop applications.
 *
 * This subpath is published so repository hosts can avoid private deep imports,
 * but it is not a stable SDK or semver compatibility contract. External SDK
 * consumers should import from `@cjhyy/code-shell-core` instead.
 */

export { composeRunSystemPrompt } from "./engine/run-context.js";
export {
  ModelTraceStore,
  isExecutionEventQuery,
  DEFAULT_MODEL_TRACE_CONFIG,
  MODEL_TRACE_CALL_TYPES,
  isModelTraceCallType,
  configureModelTracing,
  withModelTraceContext,
  recordModelTraceEvent,
  recordExternalModelTrace,
  clearModelTracingConfiguration,
  type ModelTraceContentState,
  type ModelTraceStatus,
  type ModelTraceCallType,
  type ModelTraceConfig,
  type ModelTraceConfigPatch,
  type ModelTraceOutput,
  type ModelTraceAttempt,
  type ModelTraceRecord,
  type ModelTraceSummary,
  type ModelTraceListQuery,
  type ModelTracePage,
  type ModelTraceSessionSummary,
  type ExecutionEventQuery,
  type ExecutionEventSummary,
  type ExecutionEventPage,
  type ModelTraceSessionPage,
  type ModelTraceEvent,
  type ModelTraceEventInput,
  type ModelTraceContext,
  type ExternalModelTraceInput,
} from "./model-traces/index.js";
export { createNativeModelTraceFrameDecoder } from "./model-traces/native-frames.js";

import { persistentMacFileKey } from "./session/persistent-file-identity.js";
import { creationMount, matchesStoredCreationMount } from "./session/creation.js";
import { buildSessionTitle } from "./engine/session-title.js";
export { buildSessionTitle, creationMount, matchesStoredCreationMount, persistentMacFileKey };
export {
  SessionOutputCoverageStore,
  outputCoverageIncarnation,
  type SessionOutputCoverageProof,
} from "./session/output-coverage-state.js";

export {
  nativeProfileModel,
  unavailableDirectoryModels,
  configuredTextModelSnapshot,
  readConfiguredTextModelSource,
  resolveConfiguredTextModel,
  type ConfiguredTextModelIntent,
} from "./engine/configured-text-model.js";

export {
  outputUserMessage,
  attachmentReferenceDisplay,
  formatAttachmentReferences,
  splitAttachmentReferences,
  type AttachmentReference,
} from "./engine/run-output-user-message.js";
export {
  OutputHistoryRecovery,
  type OutputHistoryRecoveryAuthority,
  type OutputHistoryRecoveryEvidence,
} from "./session/output-history-recovery.js";
export { createRunTiming } from "./session/stream-timing.js";
export { createTurnOutcomeTracker, withOutcomeTrigger } from "./engine/turn-outcome.js";
export { normalizeCumulativeUsageCounters } from "./session/usage.js";
export {
  MemoryOrchestrator,
  runDueDream,
  type MemoryOrchestratorOptions,
} from "./services/memory-orchestrator.js";
export { auxCachedRequest } from "./llm/aux-prompt-cache.js";
export {
  MEMORY_CLOSURE_IDLE_MS,
  planMemoryClosure,
  withMemoryClosureLease,
} from "./services/memory-closure.js";
// Engine context stays on local disk; remote clients and exports leave it out.
export {
  isContextEvent,
  withoutContextEvents,
  withoutLocalContextState,
} from "./session/context-messages.js";
export {
  isEphemeralSessionState,
  isQuickChatSessionId,
  listSessionEntries,
} from "./session/session-manager.js";
export {
  openRegularSessionListFile,
  readTranscriptLastMessage,
  type TranscriptLastMessage,
} from "./session/session-list.js";
export { outputHistoryEvents } from "./session/output-history-events.js";
// Session usage storage for Hosts: keep billed usage when a Session is deleted,
// resolve child rollups without the index, and keep the state database index current.
export { descendantSessionIds, detachSessionUsage } from "./cost-ledger/receipt-files.js";
export { reconcileUsageIndex } from "./cost-ledger/usage-index.js";
export { sanitizeContent } from "./logging/sanitize-messages.js";
export { McpResponseTooLargeError } from "./tool-system/mcp-results.js";
export {
  assertMcpOAuthCredentialBinding,
  assertMcpResourceTarget,
  normalizeMcpServerUrl,
} from "./credentials/mcp-binding.js";

// ─── Utils (shared primitives used by TUI) ───────────────────────

export {
  clearOutputRecoveryBarrier,
  discardUnpublishedOutputTail,
  isRetriableOutputFailure,
  outputFailureMessage,
  readOutputJournal,
  verifyOutputJournalForRecovery,
  type OutputJournalRecoveryProof,
  readOutputJournalLegacyBase,
  SessionOutputJournal,
  SessionOutputPublisher,
  OUTPUT_SESSION_REPLACED,
  OutputDeltaJournal,
  OUTPUT_DELTA_FLUSH_MS,
  isStreamDelta,
  needsIndependentOutput,
  backupOutputJournal,
  restoreOutputJournalBackup,
  inspectOutputJournalRepair,
  reclaimSessionOutput,
  readPublishedOutputStream,
  restoreOutputHistoryArchive,
  applyHistoryArchiveOps,
  foldHistoryEvent,
  type OutputStreamEvent,
  type OutputStreamIdentity,
  type OutputStreamOptions,
  type OutputStreamPosition,
  type OutputStreamRead,
  type OutputHistoryArchiveRestore,
  type ArchivedFoldOp,
  type HistoryArchiveBatch,
  type HistoryAttachmentRef,
  type OutputJournalPage,
  type OutputJournalOptions,
  type OutputJournalFrame,
  type OutputJournalProducer,
} from "./session/output-publisher.js";

export {
  getGraphemeSegmenter,
  firstGrapheme,
  lastGrapheme,
  getWordSegmenter,
  getRelativeTimeFormat,
  getTimeZone,
  getSystemLocaleLanguage,
} from "./utils/intl.js";

export { env } from "./utils/env.js";
export {
  canonicalKey,
  canonicalPath,
  computeWorkspaceRootsDigest,
  createWorkspaceContext,
  legacySingleRootWorkspace,
  validateWorkspaceContext,
  workspacePrimaryRoot,
  type ProjectId,
  type ProjectRootContext,
  type ProjectRootId,
  type WorkspaceContext,
  type WorkspaceContextInput,
} from "./workspace/workspace-context.js";
export { default as sliceAnsi } from "./utils/sliceAnsi.js";
export { execFileNoThrow } from "./utils/execFileNoThrow.js";
export {
  createManagedRuntimeProvider,
  ManagedRuntimeError,
  type ManagedRuntimeDescriptor,
  type ManagedRuntimeProvider,
  type ResolvedManagedRuntime,
} from "./runtime/managed-runtime.js";
export {
  findExecutable,
  resolveExecutable,
  setGitPathOverride,
  resolveGit,
  isGitAvailable,
  resolveGitPath,
} from "./utils/exec.js";
export { gte } from "./utils/semver.js";
export { lock, lockSync, unlock, check } from "./utils/lockfile.js";
export {
  acquireFileLock,
  acquireLockOnPath,
  mutateJsonFile,
  readBoundedJsonFile,
  readBoundedJsonFileAsync,
} from "./utils/file-mutex.js";
export { DamagedFileError, keepDamagedFile } from "./utils/damaged-file.js";
export { acquireWorkspaceWriteLock } from "./utils/workspace-write-lock.js";
export {
  currentProcessMark,
  parseLinuxProcessStat,
  parseProcessMark,
  processGroupMembers,
  processMarkStatus,
  readProcessMark,
  type ProcessMark,
  type ProcessMarkStatus,
} from "./utils/process-identity.js";
export { logForDebugging } from "./utils/debug.js";
export {
  isEnvTruthy,
  isEnvDefinedFalsy,
  getClaudeConfigHomeDir,
  isBareMode,
  parseEnvVars,
  shouldMaintainProjectWorkingDir,
  getAWSRegion,
  getDefaultVertexRegion,
  getVertexRegionForModel,
} from "./utils/envUtils.js";
export {
  startCapturingEarlyInput,
  stopCapturingEarlyInput,
  consumeEarlyInput,
  hasEarlyInput,
  seedEarlyInput,
  isCapturingEarlyInput,
} from "./utils/earlyInput.js";
export {
  formatBytes,
  formatToolArgs,
  singleLine,
  MAX_LINE_WIDTH,
  TOOL_DOT_COLORS,
} from "./utils/toolDisplay.js";
export {
  classifyBashLines,
  type BashLineKind,
  type ClassifiedBashLine,
} from "./tool-system/builtin/bash-output-style.js";
export { formatDuration, formatTokens } from "./utils/format.js";
export { getTheme, type Theme, type ThemeName, type ThemeSetting } from "./utils/theme.js";
export { resolveThemeSetting, type SystemTheme } from "./utils/systemTheme.js";

// ─── Logging (host lifecycle) ────────────────────────────────────

export { rotateLogs } from "./logging/logger.js";
export { recordUIEvent } from "./logging/session-recorder.js";
export { ModelRequestKeyStore } from "./model-request-boundary/custody.js";
export { assertDurableRequestOwner } from "./model-request-boundary/session-owner.js";
export {
  createIpcModelRequestSigner,
  setDefaultModelRequestSigner,
} from "./model-request-boundary/access.js";
export type {
  ModelRequestSubject,
  ModelRequestSignInput,
  ModelRequestSignatures,
  ModelRequestSigner,
} from "./model-request-boundary/types.js";

// ─── Tool system and host services ───────────────────────────────

export { createLinkOperationReviewStore } from "./links/operation-review.js";
export {
  isLegacyLinkConnection,
  previewLegacyLinkCleanup,
  cleanupLegacyLinkConnections,
  cleanupLegacyLinkConnectionsOnline,
  disableLegacyLinks,
  linkExecutionFence,
  type LegacyLinkCleanupEntry,
} from "./links/legacy-cleanup.js";
export { createOperationHookHost } from "./links/operation-hook-host.js";
export { createConstrainedDockerProcessHost } from "./runtime/constrained-process/docker.js";
export type {
  ConstrainedDockerRuntime,
  ConstrainedProcessHost,
  ConstrainedProcessPermit,
  ConstrainedProcessResources,
  ConstrainedProcessScope,
  ConstrainedReadableResource,
  ConstrainedProcessReceipt,
  ConstrainedProcessOutput,
  ConstrainedProcessLaunch,
} from "./runtime/constrained-process/types.js";

export { getInteractiveApprovalBackend, rememberedCommand } from "./tool-system/permission.js";
export { defaultSandboxConfig, type SandboxConfig } from "./tool-system/sandbox/index.js";
export {
  buildNotificationMessage,
  buildNotificationSummary,
  notificationQueue,
  agentNotificationBus,
  notificationItemToStreamEvent,
  type NotificationItem,
  type NotificationResultClaim,
} from "./tool-system/builtin/agent-notifications.js";
export {
  BackgroundContinuationController,
  BackgroundResultDelivery,
  type BackgroundResultMailbox,
} from "./session/background-continuation.js";
export { backgroundJobRegistry } from "./tool-system/builtin/background-jobs.js";
export {
  observeBackgroundWorkChange,
  reportBackgroundWorkChange,
  isBackgroundWorkChange,
  type BackgroundWorkChange,
  cancelBackgroundWorkForUI,
  dropBackgroundJobHistoryForSession,
  findActiveBackgroundJobForExternalSession,
  listBackgroundWorkForUI,
  markBackgroundJobInterruptedForUI,
  type BackgroundWorkEntry,
} from "./tool-system/builtin/background-work.js";
export {
  startAutomation,
  type StartAutomationDeps,
  type AutomationHandle,
  CronScheduler,
  cronScheduler,
  type CronExecutionOutcome,
  type CronJob,
  type CronJobLifecycleEvent,
  type CronPermissionLevel,
  type CronMissedPolicy,
  type CronTemplateSource,
  type CreateJobOptions,
  type UpdateJobPatch,
  CronStore,
  defaultCronStorePath,
  bindCronToEngine,
  cronRunOutcome,
  type CronRunner,
  type CronRunRequest,
  type CronRunResult,
  isCronExpression,
  parseCronExpression,
  parsePluginAutomationInput,
  nextCronTime,
  validateSchedule,
  validateJobTiming,
  type ParsedCron,
  resolveWritePolicy,
  wrapUntrustedInput,
  type WritePolicy,
  runWriteJobInWorktree,
  type WriteJobGitOps,
  type RunWriteJobInput,
  type RunWriteJobResult,
} from "./automation/index.js";
export { asyncAgentRegistry, type AsyncAgentEntry } from "./tool-system/builtin/agent-registry.js";
export {
  backgroundShellManager,
  BackgroundShellManager,
  type BgShell,
  type BgShellStatus,
  endedShell,
  readShellTail,
} from "./runtime/background-shell.js";
export { ENV_DENY_REGEX, ENV_ALLOWLIST } from "./runtime/spawn-common.js";
export {
  getImageProvider,
  DEFAULT_IMAGE_MODEL,
  type ImageProvider,
  type ImageProviderCreds,
  type ImageGenerateRequest,
  type ImageGenerateResult,
} from "./tool-system/builtin/image-providers.js";
export {
  transcribe,
  type TranscribeCreds,
  type TranscribeRequest,
  type TranscribeResult,
} from "./stt/transcribe.js";
export {
  resolveTranscribeProvider,
  isTranscribeAvailable,
  describeTranscribe,
  type ResolvedTranscribeProvider,
  type TranscribeDescription,
} from "./stt/resolve-transcribe.js";
export {
  resolveSpeechConfiguration,
  type SpeechConfiguration,
  type SpeechModelDescription,
  type ResolvedSpeechModel,
} from "./speech/resolve-speech.js";
export {
  BUILTIN_CATALOG,
  getMergedCatalog,
  loadUserCatalog,
  userCatalogPath,
  findCatalogEntry,
  saveCatalogEntry,
  deleteUserCatalogEntry,
  catalogEntryOrigins,
  type CatalogEntry,
} from "./model-catalog/index.js";

// ─── Protocol extensions ─────────────────────────────────────────

export { createInProcessClient } from "./protocol/helpers.js";
export {
  browserActionBridge,
  parseBrowserActionRequest,
  type BrowserActionRequest,
} from "./protocol/browser-action.js";
export { USER_DECISION_TIMEOUT_MS, type ProtocolModelEntry } from "./protocol/types.js";
export { recommendedAnswer } from "./protocol/user-decision-lifecycle.js";
export {
  goalGetPayload,
  goalProgressSnapshot,
  isGoalCutOff,
  isGoalWaitAbandoned,
  releaseGoalDriver,
} from "./protocol/goal-rpc.js";

// ─── LLM host extensions ─────────────────────────────────────────

export { type CachedModel, defaultCacheDir } from "./llm/model-cache.js";
export { fetchModelList, type FetchResult } from "./llm/model-fetcher.js";
export { sanitizeApiKey, hasNonAsciiPrintable } from "./llm/api-key-sanitize.js";
export { PROVIDER_KINDS, type ProviderKindName } from "./llm/provider-kinds.js";
export { capabilitiesFor, type Capability } from "./llm/capabilities/index.js";
export {
  reasoningControlFor,
  type ReasoningControl,
} from "./llm/capabilities/reasoning-control.js";
export { REASONING_EFFORTS, type ReasoningSetting } from "./llm/reasoning-setting.js";
export { type ProviderConfig } from "./llm/provider-catalog.js";

// ─── Extended host types ─────────────────────────────────────────

export type {
  ApprovalRequest,
  ApprovalResult,
  ApprovalScope,
  ArchiveAnchors,
  ArchiveRangeResult,
  BackgroundAgentCompletedEvent,
  InputAttachmentMeta,
  TaskInfo,
} from "./types.js";
export { fileCache } from "./tool-system/builtin/file-cache.js";
export { validateToolArgs } from "./tool-system/validation.js";
export { createOffBackend } from "./tool-system/sandbox/off.js";
export {
  createFakeToolContext,
  createToolRegistryHarness,
  type FakeToolContextOptions,
  type ToolRegistryHarness,
  type ToolRegistryHarnessOptions,
} from "./tool-system/testing/tool-registry-harness.js";

// ─── Sources / WorkspaceProfile host surface (desktop main) ─────

export {
  sourceCatalogPath,
  listSourceDefinitions,
  readSourceDefinition,
  saveSourceDefinition,
  insertSourceDefinitionsIfAbsent,
  deleteSourceDefinition,
} from "./sources/catalog.js";
export { registerConnectorAdapter, connectorAdapterFor } from "./sources/adapter.js";
export { collectionConfig } from "./sources/collection.js";
export { captureCollectionLocalFile, readCollectionLocalFile } from "./sources/collection-local.js";
export {
  normalizeCollectionUrl,
  downloadCollectionUrl,
  collectionUrlDocumentName,
} from "./sources/collection-url.js";
export { mockAdapter } from "./sources/adapters/mock.js";
export {
  LOCAL_FILES_SOURCE_ID,
  uploadsDir,
  localFilesSourceFor,
  resolveUploadTarget,
  localFilesAdapter,
  listLocalFiles,
} from "./sources/adapters/local-files.js";
export {
  createMcpResourceAdapter,
  defaultMcpResourceAdapter,
} from "./sources/adapters/mcp-resource.js";
export { listBindings, bindSource, unbindSource } from "./sources/binding.js";
export { invalidateUploadedDocumentIndex } from "./sources/documents/index-store.js";
export { createManagedDocumentParserResolver } from "./sources/documents/runtime.js";
export { resolveEffectiveSourceAccess } from "./sources/resolve.js";
export {
  defaultCredentialStatus,
  sourceCredentialQuestion,
  decideSourceCredential,
  type SourceCredentialQuestion,
} from "./sources/credential-status.js";
export { buildSourcesContextSummary } from "./sources/context-summary.js";
export {
  deleteWorkspaceProfile,
  listWorkspaceProfiles,
  readWorkspaceProfile,
  saveWorkspaceProfile,
  workspaceProfileDir,
  workspaceProfilesRoot,
} from "./profile/store.js";
export {
  activateWorkspaceProfile,
  deactivateWorkspaceProfile,
  profileOverridesFromDefinition,
  workspaceProfileActivationSubtree,
} from "./profile/activation.js";
export { planWorkspaceProfileSwitch, type ProfileSwitchImpact } from "./profile/switch-plan.js";
export { effectiveProjectOverrides } from "./capability-control/overlay.js";
export {
  resolveActiveWorkspaceProfile,
  resolveActiveWorkspaceProfileSelection,
  workspaceProfilePresetFor,
} from "./profile/resolve.js";
export {
  addHumanRepo,
  listHumanRepoDetails,
  listHumanRepos,
  readAllHumanRepoEntries,
  removeHumanRepo,
  type HumanRepoListEntry,
} from "./profile/catalog-store.js";
export {
  type CatalogEntry as DigitalHumanCatalogSourceEntry,
  type CatalogTeam as DigitalHumanCatalogTeam,
} from "./profile/catalog.js";
export { presetToolNames } from "./engine/engine-tool-registry.js";
export { CapabilityService } from "./capability-control/service.js";
export { CapabilityNotFoundError } from "./capability-control/types.js";
export {
  projectBuiltin,
  projectMcp,
  projectSkills,
  projectPlugins,
} from "./capability-control/project.js";
export { computeEffectiveDisabledLists } from "./capability-control/disabled-lists.js";

// ─── Host assembly: plugin installer / marketplace / onboarding / updater ──
// Moved off the public root barrel in 0.8 (breaking): these are host
// assembly surfaces (TUI/desktop install flows, self-update, first-run
// onboarding), not part of the embeddable agent SDK. External embedders
// should drive installs through their own host layer.

export {
  installPluginFromPath,
  type InstallPluginFromPathOptions,
} from "./plugins/installer/install.js";
export { installPluginFromSource } from "./plugins/installer/installFromSource.js";
export {
  installPluginFromNpm,
  resolveNpmPlugin,
  downloadVerifiedNpmTarball,
  NPM_PUBLIC_REGISTRY,
  MAX_NPM_METADATA_BYTES,
  type NpmPluginFetch,
  type NpmPluginInstallOptions,
  type ResolvedNpmPlugin,
} from "./plugins/installer/installFromNpm.js";
export {
  extractNpmTar,
  gunzipNpmTarball,
  MAX_NPM_TARBALL_BYTES,
  MAX_NPM_TAR_EXTRACTED_BYTES,
  MAX_NPM_TAR_FILE_BYTES,
  MAX_NPM_TAR_ENTRIES,
  MAX_NPM_TAR_PATH_BYTES,
  MAX_NPM_TAR_DEPTH,
} from "./plugins/installer/npmTar.js";
export {
  installLocalPlugin,
  installPluginFromArchive,
} from "./plugins/installer/installFromArchive.js";
export {
  installReviewedLocalPlugin,
  previewLocalPlugin,
  LocalPluginReviewChangedError,
  type LocalPluginHookPreview,
  type LocalPluginAutomationTemplatePreview,
  type LocalPluginInterfacePreview,
  type LocalPluginMcpPreview,
  type LocalPluginPreview,
  type LocalPluginPreviewWarning,
  type LocalPluginPreviewWarningKind,
} from "./plugins/installer/preview.js";
export {
  parseSource,
  parseNpmPluginSource,
  type ParsedSource,
} from "./plugins/installer/parseSource.js";
export { detectPluginFormat } from "./plugins/installer/detectFormat.js";
export { validatePluginComposerSvg } from "./plugins/static-svg.js";
export {
  uninstallPluginByName,
  uninstallPluginByNameAsync,
} from "./plugins/installer/uninstall.js";
export { listInstalledPlugins, type PluginListRow } from "./plugins/installer/list.js";
export { updatePluginByName, type UpdateResult } from "./plugins/installer/update.js";
export {
  recoverInterruptedUpdates,
  removeOldPluginVersions,
} from "./plugins/installer/maintenance.js";
export { checkPluginUpdate, type UpdateCheck } from "./plugins/installer/checkUpdate.js";
export {
  installPlugin,
  uninstallPlugin,
  uninstallPluginAsync,
  listInstalled,
} from "./plugins/pluginInstaller.js";
export {
  createMarketplaceLifetime,
  addMarketplace,
  refreshMarketplace,
  removeMarketplace,
  listMarketplaces,
  loadMarketplace,
} from "./plugins/marketplaceManager.js";
export { parseMarketplaceInput, deriveMarketplaceName } from "./plugins/parseMarketplaceInput.js";
export {
  hasApiKey,
  resolveApiKey,
  appendOnboardingResult,
  detectEnvKeys,
  type OnboardingResult,
} from "./onboarding.js";
export {
  getCurrentVersion,
  checkForUpdate,
  scheduleAutoInstallOnExit,
  getUpdateAvailable,
  getAutoUpdateDisabledReason,
  type UpdateInfo,
} from "./updater.js";

export { resolveInstance, type ResolvedInstance } from "./model-catalog/resolve.js";
export {
  previewProfilePluginExport,
  validateProfilePluginExportSelection,
  safeExportRelativePath,
  PROFILE_PLUGIN_EXPORT_LIMITS,
  type ProfilePluginExportSelection,
  type ProfilePluginExportSnapshot,
} from "./profile/plugin-export.js";

// Trusted administrator recovery; deliberately absent from protocol config setters.
export {
  inspectProjectSettingsRecovery,
  repairProjectSettings,
  restoreProjectSettings,
  type RecoveryScope,
  type SettingsRecoveryInspection,
  type SettingsRecoveryResult,
} from "./settings/recovery.js";

// The host's workspace trust decides which project settings take effect.
export {
  setProjectTrustResolver,
  registeredProjectTrust,
  repositoryCheckout,
  isProjectTrusted,
} from "./settings/project-trust.js";
export {
  HARDENED_GIT_OPTIONS,
  hardenedGitEnvironment,
  repositoryGit,
  repositoryGitSync,
  RepositoryProgramsError,
} from "./workspace/repository-git.js";

// What trusting a project switches on, for a host that asks the user.
export {
  summarizeProjectTrust,
  type ProjectAgentConfig,
  type ProjectTrustSummary,
} from "./capability-control/project-trust-summary.js";

export {
  createGithubIssueBatch,
  normalizeGithubIssueBatch,
  githubIssueBatchPolicy,
} from "./links/github-issue-batch.js";
export { readOperationSessionOwner } from "./operations/session-owner.js";
export { createSessionOperationServices } from "./operations/session-services.js";
export { allowsLinkAction, linkAuthoritySnapshot } from "./links/authority.js";
export {
  executeFigmaMcpLinkAction,
  isFigmaMcpCredential,
  McpLinkActionError,
  type McpLinkActionRequest,
  type McpLinkActionOptions,
} from "./links/figma-mcp.js";
export {
  isOperationBatchAuthorityFrame,
  DESKTOP_OPERATION_BATCH_METHOD,
  type DesktopOperationBatchAuthorityInput,
  type DesktopOperationBatchAuthorityResult,
} from "./operations/desktop-batch-authority-client.js";

export {
  createMcpProbeConnection,
  McpProbeConnectionError,
  parseMcpElicitationUrl,
} from "./tool-system/mcp-probe-connection.js";

export type * from "./protocol/output-history-recovery-types.js";

export {
  sanitizeExternalChangedFilesProvenance,
  sanitizeGitBlobRef,
} from "./session/external-file-provenance.js";

export {
  pluginHookDiagnostics,
  type PluginHookDiagnostic,
  type PluginHookDiagnostics,
} from "./plugins/pluginHookIntegrity.js";

export { inspectRuntimePanelApp } from "./panel-apps/installer.js";
export {
  panelStartupApproval,
  panelWorkspaceIdentity,
  readPanelStartup,
  writePanelStartup,
  type PanelStartupSelection,
} from "./panel-apps/console-startup.js";

export {
  historyBlockIndex,
  historyDetailField,
  displayHistoryFile,
  historyAttachmentInput,
  itemHistoryAttachments,
  parseHistoryAttachmentInput,
  type HistoryAttachmentInput,
} from "./session/output-history-attachments.js";
export { usageOwnerFor, withSessionHelperTrace } from "./model-traces/helper-trace.js";
export { claimBusinessCommit } from "./runtime/commit-permit.js";
export { resolveNoRepoCwd } from "./session/no-repo-cwd.js";
export { runDetachedMemoryClosure } from "./engine/detached-memory-closure.js";
export { validSessionMessagePlan } from "./session/session-message-plan.js";
