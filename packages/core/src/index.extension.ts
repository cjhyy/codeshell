/**
 * Stable extension contract for trusted in-process capability packages.
 * Product capabilities depend on this narrow entry instead of private core
 * paths, keeping the package graph one-way: capability -> core.
 */

export type {
  ExternalChangedFilesProvenance,
  ExternalChangedFileRef,
  ExternalGitBlobRef,
  ClientDefaults,
  ContentBlock,
  LLMConfig,
  LLMResponse,
  Message,
  RegisteredTool,
  SessionOrigin,
  SessionWorkspace,
  PermissionRule,
  PermissionMode,
  SessionStatus,
  StreamEvent,
  TerminalReason,
  TurnCompletionKind,
  TokenUsage,
  ToolCall,
  ToolDefinition,
} from "./types.js";
export type { PendingApprovalMetadata } from "./protocol/types.js";
export type { CreateMessageOptions } from "./llm/types.js";
export { LLMClientBase } from "./llm/client-base.js";
export { createLLMClient, registerProvider } from "./llm/client-factory.js";
export { ModelPool, type ModelEntry } from "./llm/model-pool.js";
export { logger } from "./logging/logger.js";
export { formatAttachmentReferences } from "./session/attachment-references.js";
export { addTokenUsage } from "./session/usage.js";
export { resolveMaxOutput } from "./onboarding.js";
export { SettingsManager, userHome } from "./settings/manager.js";
export { createEphemeralModelRequestSigner } from "./model-request-boundary/access.js";
export { currentModelRequestCall } from "./model-request-boundary/context.js";
export { currentUsageAttempt } from "./cost-ledger/context.js";
export { recordExternalModelCall } from "./model-traces/context.js";
export type { ExternalModelCallInput } from "./model-traces/types.js";
export type { ModelRequestSigner } from "./model-request-boundary/types.js";
// Feature flags: a host needs to READ them to decide whether an experimental
// backend is permitted. Read-only surface — the flag registry itself stays in core.
export {
  isFeatureEnabled,
  featureFlagNames,
  resolveFeatureFlags,
} from "./settings/feature-flags.js";
export type { FeatureFlagName, FeatureFlagOverrides } from "./settings/feature-flags.js";
export { NOOP_COLORIZER, type Colorizer } from "./colorizer.js";
export type { ToolContext, ToolVisibilityContext } from "./tool-system/context.js";
export { enforcePathPolicyWithApproval } from "./tool-system/path-policy.js";
// The `panels` tool-context seam. A host that drives a session outside the
// Engine (external Agent Runtime) has to supply this itself — on the native
// path the worker's protocol server provides it. Type-only: core owns no
// implementation, every one of them is a host callback.
export type {
  AgentPanelDescriptor,
  AgentPanelToolDescriptor,
  PanelDiscoveryResult,
  PanelHostBridge,
  PanelInvokeResult,
  PanelOpenResult,
} from "./tool-system/panel-bridge.js";
// Session-scoped tool surface for external Agent Runtimes (Codex / Claude Code).
// This is intentionally the STRONGEST tool-execution handle a capability package
// can obtain: `ToolExecutor`, `ToolRegistry` and `PermissionClassifier` are
// deliberately NOT exported here, because exporting them would hand the caller a
// supported way to bypass SessionToolHost — and with it every authorization check
// the design routes through ToolExecutor.
export {
  createSessionToolHost,
  rememberSessionApprovals,
} from "./tool-system/session-tool-host.js";
export type {
  CreateSessionToolHostOptions,
  ExternalSessionPermissionMode,
  ExternalToolExposurePolicy,
  SessionToolHost,
} from "./tool-system/session-tool-host.js";
export type { ToolVisibilityInputs } from "./engine/run-tooling.js";
export {
  FIRST_PHASE_EXPOSURE,
  FIRST_PHASE_EXPOSURE_RATIONALE,
  REVIEWED_EXTERNAL_TOOL_EXPOSURE,
  createExternalToolReviewSnapshot,
  assertExternalToolReviewSnapshot,
  deriveExternalToolExposure,
  intersectExternalToolExposure,
} from "./tool-system/external-tool-exposure.js";
export type {
  ExposureRationale,
  ExternalExposureRegistry,
} from "./tool-system/external-tool-exposure.js";
export type {
  ExternalToolCompatibility,
  ExternalToolReview,
} from "./tool-system/external-tool-compatibility.js";
export {
  HOST_MCP_SERVERS_ENV,
  encodeHostMcpServers,
  type HostMcpServerDeclaration,
} from "./tool-system/host-mcp-servers.js";
export { webSearchTool } from "./tool-system/builtin/web-search.js";
export { webFetchTool } from "./tool-system/builtin/web-fetch.js";
export { extractJSON, extractJSONArray } from "./utils/json.js";
export type { ExtensionQueryHandler, ExtensionTool } from "./tool-system/capability-module.js";

// ─── Capability-package composition contract ─────────────────────
// Symbols required by in-process capability packages (currently
// packages/coding) so they can compose against core without importing
// the root barrel or private paths. Each re-export below points at the
// exact same source module as the root index.ts export, so both entries
// resolve to a single module instance (notificationQueue and
// backgroundJobRegistry are process-level singletons — identity must
// stay consistent across entry points).
export type {
  CapabilityArtifactDetector,
  CapabilityDynamicContextProvider,
  CapabilityDynamicContextSection,
  CapabilityToolServiceHost,
} from "./capabilities/index.js";
export type {
  AgentModule,
  AgentEngineContributions,
  AgentProtocolContributions,
  AgentModuleToolContribution,
  ResolvedComposition,
  AgentModulePrivateServiceContribution,
  EngineModuleActivationContext,
  HostModuleActivationContext,
  MaybeDisposable,
  ModuleServiceHost,
} from "./composition/types.js";
export type {
  LifetimeScope,
  ModuleScopeKind,
  Disposable,
  DisposableLike,
  Dispose,
} from "./composition/lifetime.js";
export { BUILTIN_AGENT_PRESETS } from "./preset/index.js";
export type { AgentPreset } from "./preset/index.js";
export type { TaskToolRoutingPolicy, TaskToolRoutingRule } from "./preset/task-tool-routing.js";
export {
  BUILTIN_TOOLS,
  derivePresetExposure,
  type BuiltinTool,
  type BuiltinToolExposure,
} from "./tool-system/builtin/index.js";
export { SessionManager, codeShellHome } from "./session/session-manager.js";
// The fixed external-runtime tool tables: producers classify, never parse output.
export {
  claudeCodeToolPresentation,
  codexItemPresentation,
} from "./session/item-fold/presentation.js";
// Reviewed Optimization Lab foundations:
// read-only Skill snapshots, shared cross-process persistence, and the existing
// text-connection resolver. Skill editing remains on the host-only surface.
export { readSkillSnapshot, type SkillSnapshot } from "./skills/snapshot.js";
export { InstructionBindingStore, instructionHash } from "./skills/instruction-bindings.js";
export type {
  InstructionBinding,
  InstructionSnapshot,
  InstructionScope,
} from "./skills/instruction-bindings.js";
export { acquireLockOnPath, mutateJsonFile } from "./utils/file-mutex.js";
export { decodeUserText, followFileLink, writeUserFile } from "./utils/user-file.js";
export { editText, toLf, type TextEdit } from "./tool-system/builtin/eol.js";
export { resolveLLMConfigForTag } from "./engine/resolve-llm-config.js";
export { invalidateFileCache } from "./tool-system/builtin/file-cache.js";
export {
  isFileOutdated,
  rememberFile,
  rememberFileEdit,
  type FileEdit,
} from "./tool-system/builtin/known-files.js";
export { notificationQueue } from "./tool-system/builtin/agent-notifications.js";
export { resolveExecutable, resolveGit } from "./utils/exec.js";
export { isProjectTrusted, projectTrustDecision, repositoryCheckout, readUserProjectRecords } from "./settings/project-trust.js";
export {
  HARDENED_GIT_OPTIONS,
  hardenedGitEnvironment,
  repositoryGit,
  repositoryGitSync,
} from "./workspace/repository-git.js";
export { safeSpawnShell } from "./runtime/safe-spawn.js";
export {
  buildSandboxEnv,
  defaultShellBinary,
  killChildTree,
  killProcessGroup,
  mergeShellEnv,
} from "./runtime/spawn-common.js";
export { isExistingDirectory, normalizeCwdPath } from "./utils/cwd-normalize.js";
export {
  backgroundJobRegistry,
  type BackgroundJobEntry,
  type BackgroundJobProgress,
} from "./tool-system/builtin/background-jobs.js";
export type { SandboxBackend } from "./tool-system/sandbox/index.js";

// ── Extension seams for out-of-core product capabilities (pet, …) ────
// Behavior profiles, protocol observers and full-metadata catalog tools let a
// capability package own a product domain end-to-end while core stays
// domain-agnostic.
export type { RunBehaviorProfile } from "./engine/run-types.js";
export type {
  ProtocolLiveSession,
  ProtocolObserver,
  ProtocolObserverHost,
} from "./tool-system/capability-module.js";
export { ApprovalRouter } from "./tool-system/permission.js";

export { runIsolatedInstruction } from "./skills/isolated-instruction-run.js";

// Transitional Link provider extension seam. HTTP implementations live in Server;
// pure provider helpers remain here until their remaining Core consumers migrate.
export { registerLocalLinkProviders, getLocalLinkProvider } from "./links/providers.js";
export type {
  LocalLinkProviderSpec,
  LocalLinkProviderSummary,
  LocalLinkActionSpec,
  LocalLinkActionContext,
  LocalLinkIdentity,
} from "./links/types.js";
export {
  asArray,
  asRecord,
  firstString,
  intParam,
  linkRequestJson,
  linkRequestStatus,
  pathParam,
  pathSegmentParam,
  pick,
  stringParam,
} from "./links/http.js";
export {
  GITHUB_SOURCE_ACTIONS,
  githubSourceEndpoint,
  normalizeGithubSourceResult,
  slackSourceParams,
  normalizeSlackSourceResult,
} from "./links/source-reads.js";
export { githubIssueStateParameters } from "./links/github-issue-state.js";
export { githubRepositoryParameters, githubSetStarredParameters } from "./links/github-star.js";
export {
  FIGMA_RESPONSE_BYTES,
  FIGMA_RESPONSE_TOO_LARGE,
  figmaActionEndpoint,
  figmaActionParameters,
  normalizeFigmaActionResult,
} from "./links/figma.js";

export {
  sanitizeExternalChangedFilesProvenance,
  sanitizeGitBlobRef,
} from "./session/external-file-provenance.js";
