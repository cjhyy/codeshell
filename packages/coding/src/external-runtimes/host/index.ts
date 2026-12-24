/**
 * External runtime orchestration a Host loads into its own process: Session
 * lifecycle, turns, Goals, approvals, background work and recovery.
 *
 * It never imports Desktop, Electron, the Host/Server packages or Mimi. The
 * loading Host passes those in as interfaces and installs the log sink.
 */
export { runDetachedMemoryClosure } from "./detached-memory-closure.js";
export {
  askUserApprovalRequest,
  type ExternalApprovalDecision,
} from "./external-runtime-approval-request.js";
export {
  bindExternalPrompt,
  externalApprovalCapture,
  externalPromptsReady,
  type ExternalPromptOrigin,
  withExternalPrompt,
  withExternalProviderTurn,
} from "./external-runtime-approval-turn.js";
export {
  ExternalRuntimeAuthorities,
  type ExternalRuntimeMainAuthority,
} from "./external-runtime-authority.js";
export { findOnPath } from "./external-runtime-availability.js";
export { createExternalRuntimeBackgroundWork } from "./external-runtime-background-work.js";
export {
  inspectExternalRuntimeBinding,
  readExternalRuntimeBinding,
  removeExternalRuntimeBinding,
  writeExternalRuntimeBinding,
} from "./external-runtime-binding.js";
export { codexNativeApprovalPresentation } from "./external-runtime-codex-approvals.js";
export {
  createExternalRuntimeCommands,
  type ExternalRuntimeMethods,
} from "./external-runtime-commands.js";
export { resolveExternalRuntimeContinuation } from "./external-runtime-continuation.js";
export {
  ExternalRuntimeMirror,
  createExternalRuntimeControl,
  type CapturedExternalRun,
  type ExternalRuntimeControl,
  type ExternalRuntimeControlStartRequest,
  type ExternalRuntimeSessionView,
  type HostedRuntimeBackground,
} from "./external-runtime-control.js";
export { ExternalRuntimeDirectory } from "./external-runtime-directory.js";
export {
  goalReplyQuestionDigest,
  persistedGoalAttention,
  type ExternalGoalAttention,
  type GoalAttentionState,
} from "./external-runtime-goal-attention.js";
export {
  continuesInterruptedGoal,
  createExternalGoalRpcHandler,
  goalLeftAlone,
  isExternalGoalRequest,
  parseExternalGoalInput,
  type ExternalGoalRpcHandler,
  type GoalRpcRequest,
} from "./external-runtime-goal-rpc.js";
export { EXTERNAL_GOAL_TOOL_CATALOG } from "./external-runtime-goal-tools.js";
export {
  EXTERNAL_GOAL_TOOLS,
  EXTERNAL_GOAL_YIELD_NOTICE,
  ExternalRuntimeGoals,
} from "./external-runtime-goals.js";
export { buildExternalRuntimeHandoffFromEvents } from "./external-runtime-handoff.js";
export {
  type AcpIsolationBlock,
  type AcpIsolationState,
  type ExternalMimiToolBinding,
  type ExternalRuntimeMimi,
  type ExternalRuntimeMimiHost,
  type HostAcpExecution,
  type RawTranscriptEvent,
  type RuntimeAvailability,
  type WorkspaceVersionCheck,
  type WorkspaceVersionChoice,
} from "./external-runtime-host-contracts.js";
export {
  createExternalRuntimeHostSubmission,
  type AutomationSubmission,
} from "./external-runtime-host-submission.js";
export {
  createExternalMainToolDispatch,
  delegateExternalMainTools,
  type ExternalMainToolDispatch,
  type ExternalMainToolRequest,
} from "./external-runtime-interactive-tools.js";
export {
  connectExternalRuntimeProvider,
  createRuntimeLaunchResolver,
  prepareExternalRuntimeProvider,
} from "./external-runtime-launch.js";
export { ExternalRuntimeLifecycle } from "./external-runtime-lifecycle.js";
export {
  ExternalRuntimeMainCallbacks,
  type ExternalRuntimeMainCallbackPort,
  type ExternalRuntimeSubmissionHooks,
} from "./external-runtime-main-callbacks.js";
export { ExternalRuntimeMemory, type ExternalMemorySnapshot } from "./external-runtime-memory.js";
export {
  externalAskUser,
  externalRuntimeApprovalOptions,
  prepareExternalRuntimeApprovals,
} from "./external-runtime-native-approvals.js";
export {
  type ExternalNativeRuntimePolicy,
  type NativeRuntimeApprovalCard,
  type NativeRuntimeOffer,
} from "./external-runtime-native-policy.js";
export { bindExternalRuntimeOutput } from "./external-runtime-output.js";
export {
  bindApprovedPanelTool,
  type ApprovedPanelToolBinding,
} from "./external-runtime-panel-binding.js";
export { assertExternalPermissionCeiling } from "./external-runtime-permission-ceiling.js";
export {
  NO_PERSONA_PROFILE_BASIS,
  parseExternalRuntimeProfileChoice,
  persistedProfileChoice,
  profileChoiceKey,
} from "./external-runtime-profile-choice.js";
export {
  assertWorkspaceProfileName,
  bindExternalRuntimeProfile,
  externalRuntimeProfileInstructions,
  persistedExternalRuntimeProfile,
  previewExternalRuntimeProfileBasis,
  readExternalRuntimeProfileOverrides,
  requestedExternalRuntimeProfile,
} from "./external-runtime-profile.js";
export {
  type ExternalRuntimeReceipt,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-receipt.js";
export {
  EXTERNAL_RUNTIME_TARGET_CHANGED,
  externalRendererMethods,
  externalRuntimeRpcRoute,
  type CallExternalRuntime,
  type ExternalRendererMethod,
  type ExternalRuntimeReply,
  type ExternalRuntimeRpc,
  type ExternalWorkbenchMethod,
} from "./external-runtime-rpc.js";
export { ExternalRunEnvelope, externalRunTrigger } from "./external-runtime-run-envelope.js";
export {
  type ExternalMemoryIndexInput,
  type ExternalRuntimeBackgroundWorkDelivery,
  type ExternalRuntimeServiceDeps,
} from "./external-runtime-service-deps.js";
export { openExternalRuntimeSession } from "./external-runtime-session-setup.js";
export { createExternalRuntimeSourceContext } from "./external-runtime-source-context.js";
export { type ExternalRuntimeStartRequest } from "./external-runtime-start-request.js";
export { EXTERNAL_RUNTIME_CONFIGURATION_LOCKED } from "./external-runtime-startup.js";
export { ExternalRuntimeSessionRecorder } from "./external-runtime-state.js";
export {
  AUTOMATION_READ_ONLY_TOOLS,
  ExternalRuntimeToolPresets,
  type ExternalMimiSessionsRead,
  type ExternalRuntimeToolPreset,
} from "./external-runtime-tool-presets.js";
export {
  createExternalRuntimeToolSurface,
  externalRuntimePermissionPolicy,
} from "./external-runtime-tool-profile.js";
export { type DesktopExternalRuntimeTurnInput } from "./external-runtime-turn.js";
export { captureExternalRuntimeUsage } from "./external-runtime-usage.js";
export {
  runtimeWorkspaceIdentity,
  type RuntimeWorkspaceIdentity,
} from "./external-runtime-versions.js";
export { readExternalSubmissionHistory } from "./external-submission-history.js";
export { EXTERNAL_TERMINAL_TEXT_MAX, boundedTerminalText } from "./external-terminal-text.js";
export { installExternalRuntimeLog } from "./log.js";
