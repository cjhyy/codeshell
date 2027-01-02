/**
 * Host-service contract for the parts of a capability package that a Host loads
 * into its own process: `packages/coding/src/external-runtimes/host` and
 * `packages/pet/src/host`. ESLint refuses this entry everywhere else.
 *
 * `/extension` stays the narrow contract for in-process agent capabilities. This
 * entry adds the Session storage, output journal, trace, Goal and workspace
 * primitives an orchestration service needs, so that a pure-Node Host can load
 * one without depending on Desktop. List names explicitly; never re-export a
 * module wholesale. `/internal` remains reserved for in-repo Hosts.
 */
export { nextCronTime, parseCronExpression } from "./automation/cron-expr.js";
export { CronScheduler, type CronJob } from "./automation/scheduler.js";
export { withUsageOwner } from "./cost-ledger/context.js";
export { UsageLedger } from "./cost-ledger/store.js";
export { resolveAuxKey } from "./engine/aux-key.js";
export { promptCacheSnapshotPolicy } from "./engine/prompt-cache-route.js";
export { isToolCacheCompaction } from "./engine/tool-cache-cycle.js";
export { composeRunSystemPrompt } from "./engine/run-context.js";
export { createTurnOutcomeTracker, withOutcomeTrigger } from "./engine/turn-outcome.js";
export { type EngineResult } from "./engine/types.js";
export {
  type GoalConfig,
  type GoalPauseReason,
  type GoalProgressSnapshot,
  type GoalWaitDetail,
  type GoalWaitQuestion,
} from "./goal/lifecycle.js";
export { auxCachedRequest } from "./llm/aux-prompt-cache.js";
export { PROVIDER_KINDS } from "./llm/provider-kinds.js";
export {
  recordExternalModelTrace,
  recordModelTraceEvent,
  withModelTraceContext,
} from "./model-traces/context.js";
export { withSessionHelperTrace } from "./model-traces/helper-trace.js";
export { ModelTraceStore } from "./model-traces/store.js";
export { type ModelTraceEvent, type ModelTraceStatus } from "./model-traces/types.js";
export { type OperationLedgerTransport } from "./operations/host-transport.js";
export { readOperationSessionOwner } from "./operations/session-owner.js";
export { createSessionOperationServices } from "./operations/session-services.js";
export { mergePluginMcpServers } from "./plugins/installer/loadPluginMcp.js";
export { profileOverridesFromDefinition } from "./profile/activation.js";
export { resolveActiveWorkspaceProfileSelection } from "./profile/resolve.js";
export { readWorkspaceProfile, workspaceProfileDir } from "./profile/store.js";
export { type WorkspaceProfile } from "./profile/types.js";
export { loadSection } from "./prompt/section-loader.js";
export { goalGetPayload, isGoalWaitAbandoned, releaseGoalDriver } from "./protocol/goal-rpc.js";
export { unassignedSessionProject } from "./protocol/session-v2.js";
export { type SessionDirectoryEntry, type SessionSettingChoices } from "./protocol/session-v3.js";
export { ErrorCodes, USER_DECISION_TIMEOUT_MS } from "./protocol/types.js";
export { recommendedAnswer } from "./protocol/user-decision-lifecycle.js";
export { type WorkOrderChange, type WorkOrderOutcome } from "./session/work-order.js";
export { backgroundShellManager } from "./runtime/background-shell.js";
export { claimBusinessCommit } from "./runtime/commit-permit.js";
export {
  EXTERNAL_MEMORY_CACHE_PURPOSE_PREFIX,
  resolveExternalMemoryModel,
  runDetachedMemoryClosure,
} from "./engine/detached-memory-closure.js";
export { runDreamConsolidation } from "./services/dream-consolidation.js";
export {
  MEMORY_CLOSURE_IDLE_MS,
  planMemoryClosure,
  withMemoryClosureLease,
} from "./services/memory-closure.js";
export {
  MemoryOrchestrator,
  runDueDream,
  type MemoryOrchestratorOptions,
} from "./services/memory-orchestrator.js";
export {
  BackgroundContinuationController,
  BackgroundResultDelivery,
} from "./session/background-continuation.js";
export { withoutContextEvents } from "./session/context-messages.js";
export { type GoalWriteCondition } from "./session/goal-write.js";
export { type HistoryAttachmentInput } from "./session/history-attachments.js";
export { resolveNoRepoCwd } from "./session/no-repo-cwd.js";
export { OutputDeltaJournal, isStreamDelta } from "./session/output-delta-journal.js";
export { outputHistoryEvents } from "./session/output-history-events.js";
export {
  SessionOutputJournal,
  readOutputJournal,
  type OutputJournalFrame,
} from "./session/output-journal.js";
export {
  OUTPUT_SESSION_REPLACED,
  SessionOutputPublisher,
  needsIndependentOutput,
} from "./session/output-publisher.js";
export { outputFailureMessage } from "./session/output-journal-records.js";
export { outputUserMessage } from "./session/output-user-message.js";
export { WORKSPACE_PROFILE_NAME_RE } from "./session/profile-choice.js";
export { openRegularSessionListFile } from "./session/session-list.js";
export { sessionsRoot } from "./session/session-paths.js";
export { isEphemeralSessionState } from "./session/session-state-shape.js";
export { createRunTiming } from "./session/stream-timing.js";
export { normalizeCumulativeUsageCounters } from "./session/usage.js";
export { type SettingsScope } from "./settings/manager.js";
export { sqliteDriver } from "./storage/driver.js";
export { type StateStorage } from "./storage/store.js";
export {
  agentNotificationBus,
  type NotificationResultClaim,
} from "./tool-system/builtin/agent-notifications.js";
export {
  cancelBackgroundWorkForUI,
  listBackgroundWorkForUI,
  type BackgroundWorkEntry,
} from "./tool-system/builtin/background-work.js";
export { ToolRegistry } from "./tool-system/registry.js";
export {
  type ArchiveAnchors,
  type ArchiveRangeResult,
  type SessionProjectBinding,
  type SessionState,
  type ToolResult,
  type TranscriptEvent,
} from "./types.js";
export { DamagedFileError, keepDamagedFile } from "./utils/damaged-file.js";
export { canonicalKey } from "./workspace/canonical-key.js";
export { legacySingleRootWorkspace } from "./workspace/workspace-context.js";
