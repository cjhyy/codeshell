/**
 * code-shell — general-purpose agent orchestration framework
 *
 * Public API exports.
 */

export { VERSION } from "./version.js";

// ─── Types ───────────────────────────────────────────────────────

export type {
  ExternalChangedFilesProvenance,
  ExternalChangedFileRef,
  ExternalGitBlobRef,
  Message,
  ContentBlock,
  ToolDefinition,
  ToolCall,
  ToolResult,
  RegisteredTool,
  TranscriptEvent,
  TranscriptEventType,
  SessionState,
  SessionKind,
  SessionWorkspace,
  SessionProjectBinding,
  SessionForkLineage,
  ContextUsageAnchor,
  SessionStatus,
  TokenUsage,
  CompiledInput,
  PermissionDecision,
  PermissionMode,
  PermissionRule,
  RunPermissionProfile,
  TurnPhase,
  TurnResult,
  TerminalReason,
  TurnCompletionKind,
  StreamEvent,
  TurnDiffSnapshot,
  TurnDiffFile,
  StreamCallback,
  LLMConfig,
  ClientDefaults,
  LLMResponse,
  Settings,
  MCPServerConfig,
} from "./types.js";
export type {
  GoalConfig,
  GoalLifecycleConfig,
  GoalLifecyclePhase,
  GoalLifecycleTerminalReason,
  GoalLifecycleV1,
} from "./goal/lifecycle.js";

// ─── Exceptions ──────────────────────────────────────────────────

export {
  FrameworkError,
  LLMError,
  LLMRateLimitError,
  ContextLimitError,
  ToolError,
  ToolNotFoundError,
  ToolExecutionError,
  ToolTimeoutError,
  PermissionDeniedError,
  SessionError,
  TranscriptError,
  ConfigError,
  CompositionError,
  SandboxUnavailableError,
} from "./exceptions.js";

// ─── Composition (AgentModule / ResolvedComposition) ─────────────
export {
  compileComposition,
  toCompositionSnapshot,
  computeCompositionDigest,
  compositionToolCatalog,
  resolvePresetFromComposition,
} from "./composition/index.js";
export type {
  AgentModule,
  AgentEngineContributions,
  AgentProtocolContributions,
  AgentModuleToolContribution,
  ResolvedComposition,
  CompositionSnapshot,
  AgentModulePrivateServiceContribution,
  EngineModuleActivationContext,
  HostModuleActivationContext,
  MaybeDisposable,
  ModuleServiceHost,
} from "./composition/types.js";
export { LifetimeScope } from "./composition/lifetime.js";
export type {
  ModuleScopeKind,
  Disposable,
  DisposableLike,
  Dispose,
} from "./composition/lifetime.js";

// ─── Engine (primary API) ────────────────────────────────────────

export { Engine, loadAgentDefinitionsForCwd } from "./engine/engine.js";
export type { EngineConfig, EngineHookConfig, EngineResult } from "./engine/types.js";
export type { RunBehaviorMode, RunBehaviorProfile } from "./engine/run-types.js";
export { resolveLLMConfigForTag } from "./engine/resolve-llm-config.js";
export { resolveAuxKey } from "./engine/aux-key.js";
export {
  parseAgentDefinition,
  serializeAgentDefinition,
  type AgentDefinition,
} from "./agent/agent-definition.js";
export { AgentDefinitionRegistry, type AgentSourceDir } from "./agent/agent-definition-registry.js";
export type { CostStateStore, CostStateSnapshot } from "./engine/cost-store.js";
export { EngineRuntime } from "./engine/runtime.js";
export type { EngineRuntimeOptions } from "./engine/runtime.js";
export {
  ChatSessionManager,
  createChatSessionManager,
  LOCAL_CHAT_IDENTITY,
} from "./protocol/chat-session-manager.js";
export type {
  ChatSessionManagerOptions,
  LiveChatSessionSnapshot,
} from "./protocol/chat-session-manager.js";

// ─── LLM ─────────────────────────────────────────────────────────

export { LLMClientBase } from "./llm/client-base.js";
export { createLLMClient, registerProvider } from "./llm/client-factory.js";
export type { CreateMessageOptions } from "./llm/types.js";
export { AnthropicClient } from "./llm/providers/anthropic.js";
export { OpenAIClient } from "./llm/providers/openai.js";
export { ModelPool, type ModelEntry } from "./llm/model-pool.js";
export { modelEntriesFromConnections } from "./engine/model-connections-pool.js";

// ─── Tools ───────────────────────────────────────────────────────

export { ToolRegistry } from "./tool-system/registry.js";
export { ToolExecutor } from "./tool-system/executor.js";
export {
  PermissionClassifier,
  HeadlessApprovalBackend,
  AutoApprovalBackend,
} from "./tool-system/permission.js";
export type { ApprovalBackend } from "./tool-system/permission.js";
export { BUILTIN_TOOLS, derivePresetExposure } from "./tool-system/builtin/index.js";
export type { BuiltinTool, BuiltinToolFn } from "./tool-system/builtin/index.js";
export type { ToolContext } from "./tool-system/context.js";
export type {
  AgentPanelDescriptor,
  AgentPanelToolDescriptor,
  NativePluginPanelInvocation,
  PanelHostBridge,
  PanelInvokeResult,
  PanelOpenResult,
} from "./tool-system/panel-bridge.js";
export { nativePluginPanelDeclarationDigest } from "./tool-system/panel-bridge.js";
export { fileCache, invalidateFileCache } from "./tool-system/builtin/file-cache.js";
export { validateToolArgs, validateToolArgsStrict } from "./tool-system/validation.js";
export { createOffBackend } from "./tool-system/sandbox/off.js";

// ─── WorkspaceProfile（数字人）harness 元机制 ─────────────────────
export {
  SKILL_REPO_RE,
  WORKSPACE_PROFILE_NAME_RE,
  WorkspaceProfileSchema,
  WorkspaceProfileRequirementsSchema,
  buildSkillInstallArgs,
  planProfileRequirements,
  summarizeSkillConflicts,
  type WorkspaceProfile,
  type WorkspaceProfileRequirements,
  type WorkspaceProfileSubtree,
  type ResolveActiveWorkspaceProfileInput,
  type SkillRequirement,
  type ToolRequirement,
  type KnownSkill,
  type MissingTool,
  type PlannedSkillInstall,
  type ProfileRequirementPlan,
  type SkillConflict,
  type ToolProbeResult,
} from "./profile/index.js";

// ─── Workspace data sources ─────────────────────────────────────
export {
  SOURCE_ID_RE,
  SOURCE_KINDS,
  SourceDefinitionSchema,
  WorkspaceSourceBindingSchema,
  ProfileSourceAccessSchema,
  type ProfileSourceAccess,
  type SourceKind,
  type SourceDefinition,
  type WorkspaceSourceBinding,
  type SourceScope,
  type SourceResourceMeta,
  type SourceContent,
} from "./sources/types.js";
export type { ConnectorAdapter } from "./sources/adapter.js";
export {
  MAX_COLLECTION_ENTRIES,
  CollectionConfigSchema,
  CollectionEntrySchema,
  CollectionLocalEntrySchema,
  CollectionUrlEntrySchema,
  type CollectionConfig,
  type CollectionEntry,
  type CollectionLocalEntry,
  type CollectionUrlEntry,
  type LocalCollectionEntry,
  type UrlCollectionEntry,
} from "./sources/collection.js";
export type {
  SourceAccessStatus,
  CredentialStatusFn,
  EffectiveSourceAccess,
  ResolveSourceAccessInput,
} from "./sources/resolve.js";
export type { BuildSourcesContextSummaryInput } from "./sources/context-summary.js";

export {
  createFakeToolContext,
  createToolRegistryHarness,
  type FakeToolContextOptions,
  type ToolRegistryHarness,
  type ToolRegistryHarnessOptions,
} from "./tool-system/testing/tool-registry-harness.js";
export type {
  CapabilityArtifact,
  CapabilityArtifactDetectionContext,
  CapabilityArtifactDetector,
  CapabilityDynamicContext,
  CapabilityDynamicContextProvider,
  CapabilityDynamicContextSection,
  CapabilityFileHistoryContribution,
  CapabilityEngineHookContribution,
  CapabilityInstructionBoundaryFinder,
  CapabilityToolServiceHost,
  CapabilityToolSelectionContext,
  SessionWorkspaceCapability,
} from "./capabilities/index.js";
export { makeUpdateAutomationMemoryTool } from "./tool-system/builtin/update-automation-memory.js";
export {
  MCPManager,
  buildHttpHeaders,
  buildStdioEnv,
  createMcpAuthenticatedFetch,
} from "./tool-system/mcp-manager.js";
export type { AskUserFn, AskUserAsyncFn } from "./tool-system/builtin/ask-user.js";
export type {
  ExtensionQueryHandler,
  ExtensionTool,
  ProtocolLiveSession,
  ProtocolObserver,
  ProtocolObserverHost,
} from "./tool-system/capability-module.js";
// taskManager singleton removed in the TodoWrite refactor; task state
// lives in the transcript now. Type re-exports stay for SDK consumers
// that imported the old `Task` shape.
export type { Task, TaskStatus } from "./tool-system/builtin/task.js";

// ─── Hooks ───────────────────────────────────────────────────────

export { HookRegistry } from "./hooks/registry.js";
export type { HookHandler } from "./hooks/registry.js";
export type { HookEventName, HookContext, HookResult } from "./hooks/events.js";
export { wrapHookMessages } from "./hooks/inject.js";

// ─── Trusted Panel App lifecycle ────────────────────────────────

export { PanelAppLifecycleRuntime } from "./panel-apps/runtime.js";
export type {
  PanelAppInstance,
  PanelAppLifecycleError,
  PanelAppLifecycleEvent,
  PanelAppLifecycleEventName,
  PanelAppLifecycleHook,
  PanelAppLifecycleHookContext,
  PanelAppLifecycleHooks,
  PanelAppLifecycleModule,
  PanelAppLifecycleRuntimeOptions,
} from "./panel-apps/runtime.js";

// ─── Protocol (client/server + transports) ──────────────────────

export { AgentServer, type AgentServerOptions } from "./protocol/server.js";
export {
  AgentClient,
  type BackgroundAgentCompletedHandler,
  type ClientToolCall,
  type ClientToolDeclaration,
  type ClientToolGrant,
  type ClientToolHandler,
  type ClientToolResult,
} from "./protocol/client.js";
export { createInProcessTransport, StdioTransport, type Transport } from "./protocol/transport.js";
export { SocketTransport, listenTcp, type TcpListenResult } from "./protocol/tcp-transport.js";
// Recommended public factories — see protocol/factories.ts for the
// stable construction contract referenced by standard §7.
export {
  createServer,
  createClient,
  type CreateServerOptions,
  type CreateClientOptions,
  type ServerHandle,
} from "./protocol/factories.js";
export {
  Methods,
  ErrorCodes,
  type RpcMessage,
  type RunResult,
  type ForkSessionParams,
  type ForkSessionResult as ProtocolForkSessionResult,
  type MigrateSessionMainRootResult,
} from "./protocol/types.js";
export type * from "./protocol/mobile-remote-types.js";
export type * from "./protocol/output-history-recovery-types.js";

// ─── Session ─────────────────────────────────────────────────────

export { Transcript } from "./session/transcript.js";
export {
  SessionManager,
  sessionMainRoot,
  codeShellHome,
  sessionsRoot,
  buildForkState,
  buildForkTranscript,
  type ForkSessionOptions,
  type ForkSessionResult,
} from "./session/session-manager.js";
export {
  FileHistory,
  type FileSnapshot,
  type RedoRecord,
  type TurnUndoPlan,
} from "./session/file-history.js";
export {
  latestUndoTarget,
  earliestSnapshotsPerFile,
  latestTurnUndoTargets,
  latestRedoTargets,
} from "./session/undo-target.js";
export { diffLines, renderDiffPreview, type DiffLine } from "./session/simple-diff.js";
export { MemoryManager } from "./session/memory.js";
export type { MemoryEntry, MemoryOrigin, MemoryScope } from "./session/memory.js";
export type {
  RouteSessionMessageInput,
  SessionMessageRouter,
  SessionMessageReceipt,
  SessionMessageTarget,
  SessionMessageToolService,
} from "./session/session-message.js";
export {
  runDreamConsolidation,
  type DreamConsolidationInput,
  type DreamConsolidationResult,
} from "./services/dream-consolidation.js";
export {
  authorize,
  refreshToken,
  generatePKCE,
  createHardenedOAuthFetch,
  type OAuthConfig,
  type OAuthTokens,
  type OAuthAuthorizeOptions,
  type OAuthRefreshOptions,
  type HardenedOAuthFetchOptions,
} from "./services/oauth.js";
// ─── Prompt ──────────────────────────────────────────────────────

export { PromptComposer } from "./prompt/composer.js";
export { SectionCache } from "./prompt/section-cache.js";
export { scanInstructions, combineInstructions } from "./prompt/instruction-scanner.js";

// ─── Presets ─────────────────────────────────────────────────────

export {
  BUILTIN_AGENT_PRESETS,
  DEFAULT_AGENT_PRESET,
  DEFAULT_CLI_PRESET,
  resolveAgentPreset,
  resolveBuiltinToolNames,
  resolveToolNamesForPreset,
  buildPresetSystemPrompt,
  listPresetNames,
} from "./preset/index.js";
export type { AgentPreset, AgentPresetName } from "./preset/index.js";
export type { TaskToolRoutingPolicy, TaskToolRoutingRule } from "./preset/task-tool-routing.js";
export { loadSection, loadSections, availableSections } from "./prompt/section-loader.js";

// ─── Context ─────────────────────────────────────────────────────

export { ContextManager } from "./context/manager.js";
export {
  estimateTokens,
  microcompact,
  windowCompact,
  truncateToolResult,
  buildSummarizationPrompt,
  applySummaryCompaction,
  COMPACTABLE_TOOL_NAMES,
} from "./context/compaction.js";
export type { MicrocompactOptions } from "./context/compaction.js";
export type {
  SummarizeFn,
  CompactStrategy,
  OnCompactFn,
  ContextManagerConfig,
} from "./context/manager.js";
export {
  applyToolResultPersistence,
  createContentReplacementState,
  reconstructContentReplacementState,
  resolveToolResultsDir,
  isPersistedReplacement,
  DEFAULT_PERSIST_THRESHOLD,
  PER_MESSAGE_AGGREGATE_CAP,
  PREVIEW_SIZE,
} from "./context/tool-result-storage.js";
export type { ContentReplacementState } from "./context/tool-result-storage.js";

// ─── Skills ──────────────────────────────────────────────────────

export { scanSkills, invalidateSkillCache } from "./skills/index.js";
export type { SkillDefinition } from "./skills/index.js";

// ─── Capability control (扩展能力 types) ─────────────────────────
export type {
  CapabilityServiceDeps,
  CapabilityDescriptor,
  CapabilityControl,
} from "./capability-control/index.js";
export { readInstalledPlugins } from "./plugins/installedPlugins.js";
export type { EffectiveDisabledLists } from "./capability-control/disabled-lists.js";
export type { InstalledPluginsV2 } from "./plugins/types.js";

// ─── Plugin manifests, trust & catalog (runtime surface) ────────
export {
  CodexPluginManifest,
  PluginAutomationTemplate,
  PluginAutomationsManifest,
  CanonicalPluginManifest,
  CANONICAL_PLUGIN_MANIFEST_FILE,
  CSMeta,
  PluginInstallError,
  type PluginAutomationTemplate as PluginAutomationTemplateData,
  type PluginAutomationsManifest as PluginAutomationsManifestData,
  type CanonicalPluginManifest as CanonicalPluginManifestData,
} from "./plugins/installer/types.js";
export {
  normalizePluginManifest,
  readCanonicalPluginManifest,
  type NormalizePluginManifestOptions,
} from "./plugins/installer/normalizeManifest.js";
export { mergePluginMcpServers, readPluginMcp } from "./plugins/installer/loadPluginMcp.js";
export {
  approvePluginMcp,
  listPluginMcpTrust,
  revokePluginMcp,
  type PluginMcpApprovalResult,
  type PluginMcpTrustEntry,
} from "./plugins/pluginMcpApproval.js";
export {
  pluginMcpApprovalState,
  type PluginMcpApprovalState,
} from "./plugins/pluginMcpIntegrity.js";
export { pluginsRoot } from "./plugins/installer/paths.js";
export {
  PANEL_APP_ICONS,
  PANEL_APP_MANIFEST_FILE,
  PANEL_APP_PERMISSIONS,
  PanelAppManifest,
  PanelAppAlreadyInstalledError,
  PanelAppInstallError,
  PanelAppReviewChangedError,
  assertSafePanelAppId,
  checkInstalledPanelAppUpdate,
  checkSelectedPanelAppUpdate,
  getInstalledPanelAppUpdateIdentity,
  resolveGitHubPanelAppCommit,
  discoverGitPanelApps,
  installReviewedLocalPanelApp,
  installReviewedPanelAppUpdate,
  listInstalledPanelApps,
  inspectInstalledPanelAppDigest,
  listProjectPanelApps,
  inspectProjectPanelApps,
  type ProjectPanelAppIssue,
  type PanelAppInspectionReads,
  projectPanelAppPackagePins,
  currentPanelAppPackagePins,
  installedPanelAppUpdatedAt,
  migrateProjectPanelAppPackagePins,
  selectProjectPanelAppPackage,
  parsePanelAppPackagePins,
  retainInstalledPanelApp,
  resolvePanelAppPackage,
  listRetainedPanelAppPackages,
  panelAppInstallDir,
  panelAppPackageDir,
  panelAppsRegistryPath,
  panelAppsRoot,
  previewLocalPanelApp,
  previewInstalledPanelAppUpdate,
  isPanelAppBound,
  resolvePanelAppBindingPolicy,
  resolvePanelAppBindingProjectPath,
  uninstallPanelApp,
  type InstalledPanelApp,
  type InstalledPanelAppSource,
  type GitPanelAppDiscovery,
  type GitPanelAppDiscoveryCandidate,
  type GitPanelAppDiscoveryIssue,
  type GitPanelAppSourceInput,
  type LocalPanelAppSourceInput,
  type PanelAppSourceInput,
  type PanelAppManifestData,
  type PanelAppBindingPolicy,
  type PanelAppPackagePin,
  type PanelAppPreview,
  type PanelAppUpdateCheck,
  type InstalledPanelAppUpdateIdentity,
} from "./panel-apps/index.js";
export {
  previewLocalTheme,
  installReviewedLocalTheme,
  listInstalledThemes,
  uninstallTheme,
  themesRoot,
  themeInstallDir,
  assertSafeThemeName,
  ThemeInstallError,
  ThemeReviewChangedError,
  THEME_ASSET_DIR,
  THEME_VAR_NAMES,
  THEME_SURFACE_NAMES,
  THEME_SOUND_EVENTS,
  detectThemeImage,
  detectThemeWav,
  MAX_THEME_SOUND_BYTES,
  MAX_THEME_MUSIC_BYTES,
  type ThemePreview,
  type InstalledTheme,
  type ThemeManifest,
  type ThemeSurfaceName,
  type ThemeSurface,
  type ThemeFrame,
  type ThemeSoundEvent,
  type ThemeMusicTrack,
  type ThemeWavInfo,
} from "./themes/index.js";
export { resolveSafePluginPath } from "./plugins/pluginInstaller.js";
export { listPluginHooks, pluginHookKey, type PluginHookEntry } from "./plugins/loadPluginHooks.js";
export {
  approvePluginHooks,
  reviewPluginHooks,
  revokePluginHooks,
  type PluginHookApprovalResult,
  type PluginHookReview,
  type PluginHookReviewDiffItem,
} from "./plugins/pluginHookApproval.js";
export {
  pluginHookApprovalState,
  type PluginHookApprovalState,
} from "./plugins/pluginHookIntegrity.js";
// Native plugins: one approval for the whole plugin, and the worker's view of them.
export {
  approvePlugin,
  listNativePlugins,
  nativePluginNotificationsGranted,
  nativePluginHostCapabilityGranted,
  nativePluginCoreCapabilityGranted,
  reviewNativePlugin,
  revokePlugin,
  setNativePluginNotifications,
  setNativePluginHostCapability,
  setNativePluginCoreCapability,
  type NativePluginCoreCapability,
  type NativePluginHostCapability,
  type NativePluginReview,
  type NativePluginState,
  type NativePluginSurface,
  type NativeSurfaceDiff,
  type PluginApprovalSummary,
} from "./plugins/native/approval.js";
export {
  NATIVE_PLUGINS_LOG_QUERY,
  NATIVE_PLUGINS_RESTART_QUERY,
  NATIVE_PLUGINS_STATUS_QUERY,
  type NativePluginRuntimeState,
  type NativePluginStatus,
  type NativePluginsLogReply,
  type NativePluginsRestartReply,
  type NativePluginsStatusReply,
} from "./plugin-runtime/queries.js";
export {
  describePluginContent,
  type PluginAutomationTemplateDescriptor,
  type PluginContentInventory,
} from "./plugins/pluginContent.js";
export {
  loadPluginCatalog,
  loadPluginAutomationTemplateContributions,
  pluginAutomationTemplateRevision,
  type LoadPluginCatalogOptions,
  type PluginAutomationTemplateContribution,
  type PluginCatalogEntry,
} from "./plugins/pluginCatalog.js";
export {
  instantiatePluginAutomationTemplate,
  MAX_PLUGIN_AUTOMATIONS,
  type InstantiatePluginAutomationTemplateOptions,
} from "./plugins/pluginAutomationTemplates.js";
export { pluginAgentDirs } from "./plugins/installer/loadPluginAgents.js";
export {
  appendInstallEntry,
  pluginInstallKey,
  removeInstallEntries,
} from "./plugins/installedPlugins.js";

// ─── Run (Managed Agent Lifecycle) ──────────────────────────────

export {
  // Manager
  RunManager,
  type RunManagerConfig,
  // Store
  type RunStore,
  FileRunStore,
  // Queue
  RunQueue,
  // Runner
  EngineRunner,
  AUTOMATION_PROMPT_NOTE,
  AUTOMATION_RUN_SOURCE,
  type EngineRunnerConfig,
  type RunExecutionHandle,
  type RunExecutor,
  type CustomToolEntry,
  // Approval / Input adapters
  RunApprovalBackend,
  createRunAskUserFn,
  type RunLifecycleHooks,
  // Checkpoint & Artifacts
  CheckpointWriter,
  ArtifactTracker,
  // Hardening
  RunLock,
  type RunLockConfig,
  type RunLockAcquireResult,
  Heartbeat,
  // Evaluator
  NoopEvaluator,
  CompositeEvaluator,
  type Evaluator,
  type EvaluatorResult,
  type EvaluatorContext,
  // Types
  type RunStatus,
  type RunSnapshot,
  type RunEvent,
  type RunCheckpoint,
  type RunApproval,
  type RunArtifactRef,
  type SubmitRunInput,
  type ResumeRunInput,
  type ListRunsQuery,
  type RunStreamEvent,
  type RunStreamCallback,
  type DetachFn,
  VALID_TRANSITIONS,
  // Factory
  createRunManager,
  type CreateRunManagerOptions,
} from "./run/index.js";

// ─── Product (Domain-Specific Agents) ────────────────────────────

export {
  defineProduct,
  type ProductDefinition,
  type ProductPreset,
  type ProductAdapter,
  type ProductContract,
  type CustomTool,
  type ProductRuntimeOptions,
  type ProductInstance,
} from "./product/index.js";

// ─── Logging ─────────────────────────────────────────────────────

export { logger } from "./logging/logger.js";

// ─── Settings ────────────────────────────────────────────────────

export { SettingsManager, userHome, type SettingsScope } from "./settings/manager.js";
export type {
  ModelRequestSigner,
  ModelRequestSignInput,
  ModelRequestSignatures,
  ModelRequestSubject,
} from "./model-request-boundary/types.js";
export {
  migrateConfig,
  configVersionOf,
  CURRENT_CONFIG_VERSION,
  type MigrationStep,
} from "./settings/migrate-config.js";
export { SettingsSchema, validateSettings } from "./settings/schema.js";
export { settingsJsonSchema, writeSettingsSchemaFile } from "./settings/schema-export.js";
export { personalizationFrom, type PersonalizationConfig } from "./settings/personalization.js";
export {
  CredentialStore,
  type CredentialScope,
  type MaskedCredential,
  type Credential,
  type CredentialType,
  type CredentialStoreFile,
  type OAuthCredentialPublicStatus,
  type OAuthCredentialSecret,
  type OAuthTokenResponse,
  buildOAuthRefreshRequest,
  isOAuthAccessTokenExpired,
  isBrowserOAuthLinkCredential,
  oauthCredentialStatus,
  parseOAuthCredentialSecret,
  resolveLinkCredentialAccessToken,
  mergeOAuthTokenResponse,
  shouldRefreshOAuthCredential,
  summarizeOAuthCredentialSecret,
  type OAuthClockOptions,
  type OAuthRefreshHandler,
  type OAuthRefreshRequest,
  formatNetscapeCookies,
  normalizeCookieDomain,
  cookieAppliesToHost,
  parseCookieJar,
  summarizeCookieExpiry,
  type CookieLike,
  type CookieExpirySummary,
  useCredentialToolDef,
  useCredentialToolDefFor,
  sweepStaleCredentialCookies,
  getCredentialAccess,
  setDefaultCredentialAccess,
  createIpcCredentialAccess,
  localCredentialAccess,
  credentialAccessScope,
  credentialAllowsEnvExposure,
  credentialSecretHint,
  isCredentialSecretAvailable,
  materializeCookieSecret,
  type CredentialAccess,
  type CredentialAccessScope,
  type CredentialMetadata,
  type CredentialSnapshot,
  type CredentialSnapshotEntry,
  type RemoteLinkActionReply,
  type EncryptionCipher,
  type AsyncEncryptionCipher,
  PlaintextCipher,
  setDefaultCredentialCipher,
  getDefaultCredentialCipher,
} from "./credentials/index.js";

export {
  LOCAL_LINK_PROVIDERS,
  registerLocalLinkProviders,
  getLocalLinkProvider,
  listLocalLinkProviders,
  validateLocalLinkToken,
  connectCliLink,
  executeCliLinkAction,
  getCliLinkStatus,
  isCliLinkProvider,
  managedLinkCliPath,
  resolveLinkCliExecutable,
  runCliLinkCommand,
  linkActionToolDef,
  linkActionTool,
  isLinkActionAvailable,
  getLinkStatus,
  type LinkStatusOptions,
  type LinkStatusDependencies,
  type LinkConnectionStatus,
  type LinkCliStatus,
  type LinkProviderStatus,
  type LinkStatusResult,
  type LinkActionRisk,
  type LocalLinkIdentity,
  type LocalLinkValidationResult,
  type LocalLinkActionSummary,
  type LocalLinkProviderSummary,
  type LocalLinkActionContext,
  type LocalLinkActionSpec,
  type LocalLinkProviderSpec,
  type CliLinkCommandResult,
  type CliLinkCommandRunner,
  type CliLinkProviderId,
  type CliLinkRunOptions,
  type CliLinkStatus,
} from "./links/index.js";

// ─── Cost Tracker ────────────────────────────────────────────────

export { CostTracker, costTracker, installCostTracking } from "./cost-tracker.js";
export {
  UsageLedger,
  withUsageOwner,
  withUsagePurpose,
  formatUsageCost,
} from "./cost-ledger/index.js";
export type {
  UsageOwner,
  UsageSummary,
  UsageTimeBucket,
  UsageQuery,
  UsageReceipt,
  ExternalBilledUsage,
} from "./cost-ledger/index.js";
export { NOOP_COLORIZER, type Colorizer } from "./colorizer.js";

// ─── Plugins ─────────────────────────────────────────────────────

export {
  expandPluginCommandBody,
  describePluginCommands,
  scanPluginCommands,
  MAX_PLUGIN_COMMAND_FILE_BYTES,
  MAX_PLUGIN_COMMAND_ARGUMENT_CHARS,
  MAX_PLUGIN_COMMAND_EXPANDED_CHARS,
  type PluginCommand,
  type PluginCommandDescriptor,
} from "./plugins/pluginCommandsLoader.js";

// ─── Data ────────────────────────────────────────────────────────

export {
  syncOpenRouterCatalog,
  syncOpenRouterCatalogCached,
  registerOpenRouterCatalogCache,
  getOpenRouterSnapshot,
} from "./utils/openrouter-sync.js";

// ─── External agent config (Mobile Web Remote Rooms) ─────────────
// Resolves the externalAgents settings block (notably claudeCode.trustedWorkspaces),
// the source of truth for a Room's permission mode. The former /cc & /codex
// managed-job path was removed — the phone now talks to resident Rooms only.

// ─── Browser automation bridge ───────────────────────────────────
// Driver-agnostic contract + the pure a11y-tree flattener. The desktop host's
// browser-driver module implements BrowserBridge on top of webContents.debugger
// (CDP), reusing flattenAxTree. See the MVP spec
// docs/superpowers/specs/2026-06-16-browser-automation-mvp.md.
export {
  flattenAxTree,
  renderElementList,
  cleanPageText,
  CONTENT_CHAR_CAP,
  buildExtractLinksScript,
  EXTRACT_LINK_CAP,
} from "./tool-system/browser-bridge.js";
export type {
  BrowserBridge,
  BrowserElement,
  BrowserIdentity,
  BrowserPageDialog,
  BrowserSnapshot,
  BrowserResult,
  BrowserResultCode,
  BrowserScrollState,
  BrowserReadOptions,
  BrowserWaitCondition,
  BrowserContent,
  BrowserExtract,
  BrowserLink,
  BrowserImage,
  BrowserVideo,
  BrowserImageData,
  BrowserInspectOptions,
  BrowserInspectResult,
  BrowserTab,
  AXNode,
} from "./tool-system/browser-bridge.js";
export type { WorkspaceBridge } from "./tool-system/workspace-bridge.js";

export {
  beginRemoteLinkAuthorization,
  completeRemoteLinkAuthorization,
  revokeRemoteLinkAuthorization,
  executeRemoteLinkAction,
  isRemoteLinkCredential,
  RemoteLinkError,
  type RemoteLinkConfiguration,
  type RemoteLinkAttempt,
  type RemoteLinkActionRequest,
  type RemoteLinkExecutionDiagnostic,
} from "./links/remote.js";

export {
  executeLocalOAuthLinkAction,
  LocalOAuthLinkError,
  type LocalOAuthLinkActionRequest,
} from "./links/local-oauth.js";

export {
  REMOTE_LINK_PROVIDER_ADAPTERS,
  LEGACY_GITHUB_ACTIONS,
  getRemoteLinkProviderAdapter,
  reviewedRemoteLinkActions,
  normalizeRemoteLinkResourceId,
  parseRemoteLinkResourceGroups,
  type RemoteLinkProviderId,
  type RemoteLinkResourceGroup,
} from "./links/remote-adapters.js";
export { CONTRACTS, type Contracts } from "./contracts.js";
