/**
 * External runtime orchestration a Host loads into its own process: Session
 * lifecycle, turns, Goals, approvals, background work and recovery.
 *
 * It never imports Desktop, Electron, the Host/Server packages or Mimi. The
 * loading Host passes those in as interfaces and installs the log sink.
 */
export {
  askUserApprovalRequest,
  type ExternalApprovalDecision,
} from "./external-runtime-approval-request.js";
export {
  ExternalRuntimeAuthorities,
  type ExternalRuntimeAuthority,
  type ExternalRuntimeMainAuthority,
} from "./external-runtime-authority.js";
export {
  answerCodexUserInput,
  codexNativeApprovalAnswer,
  codexNativeApprovalPresentation,
  codexNativeSessionGrantable,
} from "./external-runtime-codex-approvals.js";
export {
  goalReplyQuestionDigest,
  persistedGoalAttention,
  persistedGoalQuestion,
  type ExternalGoalAttention,
  type GoalAttentionState,
} from "./external-runtime-goal-attention.js";
export {
  type AcpIsolationBlock,
  type AcpIsolationState,
  type AdmitExternalRun,
  type ExternalImmediateDelegation,
  type ExternalMimiToolBinding,
  type ExternalRunAutoApproves,
  type ExternalRunProof,
  type ExternalRuntimeMimi,
  type ExternalRuntimeMimiHost,
  type ExternalSessionCreation,
  type ExternalSessionTitles,
  type HostAcpExecution,
  type InputAttachmentMeta,
  type RawTranscriptEvent,
  type RuntimeAvailability,
  type WorkspaceVersionCheck,
  type WorkspaceVersionChoice,
} from "./external-runtime-host-contracts.js";
export {
  fileRuntimeModelSnapshots,
  type RuntimeModelSnapshots,
} from "./external-runtime-model-snapshot.js";
export {
  type ExternalNativeRuntimePolicy,
  type NativeRuntimeApprovalCard,
  type NativeRuntimeOffer,
} from "./external-runtime-native-policy.js";
export {
  EXTERNAL_UNVERIFIED_WRITE_NOTICE,
  ExternalAccountingOwnershipError,
  ExternalRuntimeOperationRun,
} from "./external-runtime-operations.js";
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
  requestedProfileChoice,
} from "./external-runtime-profile-choice.js";
export { ExternalRuntimeProfileControl } from "./external-runtime-profile-control.js";
export {
  assertWorkspaceProfileName,
  bindExternalRuntimeProfile,
  bindExternalRuntimeProfileWithBasis,
  externalApprovalCeiling,
  externalRuntimeProfileInstructions,
  externalRuntimeProfileTarget,
  liveExternalRuntimeProfileCurrent,
  persistedExternalRuntimeProfile,
  previewExternalRuntimeProfileBasis,
  readExternalRuntimeProfileOverrides,
  requestedExternalRuntimeProfile,
} from "./external-runtime-profile.js";
export {
  EXTERNAL_RUNTIME_SUBMISSION_STOPPED,
  EXTERNAL_RUNTIME_TARGET_CHANGED,
  externalRendererMethods,
  externalRuntimeRpcRoute,
  externalTargetChanged,
  type CallExternalRuntime,
  type ExternalRendererMethod,
  type ExternalRuntimeReply,
  type ExternalRuntimeRpc,
  type ExternalWorkbenchMethod,
} from "./external-runtime-rpc.js";
export {
  ExternalRunEnvelope,
  announcesUserMessage,
  assertExternalSubmission,
  externalRunTrigger,
  type SessionRunTrigger,
} from "./external-runtime-run-envelope.js";
export { createExternalRuntimeSourceContext } from "./external-runtime-source-context.js";
export { startExternalRuntimeTrace } from "./external-runtime-tracing.js";
export { captureExternalRuntimeUsage } from "./external-runtime-usage.js";
export {
  ExternalRuntimeVersions,
  VERSION_TIMEOUT_MS,
  probeRuntimeVersion,
  runtimeAdmissionVersionKey,
  runtimeWorkspaceIdentity,
  type RuntimeWorkspaceIdentity,
} from "./external-runtime-versions.js";
export { ExternalRuntimeWorkspaceGate } from "./external-runtime-workspace-gate.js";
export { ExternalRuntimeWorkspaceLeases } from "./external-runtime-workspace-leases.js";
export { EXTERNAL_TERMINAL_TEXT_MAX, boundedTerminalText } from "./external-terminal-text.js";
export { dlog, installExternalRuntimeLog } from "./log.js";
