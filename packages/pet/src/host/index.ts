/**
 * Mimi's business services a Host loads into its own process: dispatch, tasks,
 * notices, briefs, chat, memory and Session summaries.
 *
 * It never imports Desktop, Electron, the Host/Server packages or the coding
 * capability. The loading Host passes those in as interfaces.
 */
export {
  type StateTrouble,
  installStateTroubleListener,
  knownRows,
  readStateOrStartOver,
  reportStateTrouble,
  startOver,
  writeOwnerJsonAtomic,
} from "./bounded-json-store.js";
export { ConversationSessionRouteStore } from "./conversation-session-route-store.js";
export {
  resolveExternalDiscoveryScopes,
  resolveExternalSessionVisibility,
  type SettingsRecord,
} from "./external-session-scopes.js";
export {
  HIDDEN_QUESTION_PREFIXES,
  NOTICE_REPLY_QUESTION_PREFIX,
  type HiddenQuestionPrefix,
} from "./hidden-questions.js";
export { enrichPetChatReplyWithHostActions } from "./host-action-reply.js";
export {
  type BusinessGrant,
  type DesktopNotificationInput,
  type GatewayControlEventAttachment,
  type GatewayControlEventInput,
  type HostActionHandler,
  type HostWorkerRequestOptions,
  type ImGatewayChannel,
  type ImGatewayOwnerChannel,
  type ImGatewayOwnerChannelReadiness,
  type ImGatewayOwnerTarget,
  type ImNoticeOwner,
  type MimiCronCalls,
  type MimiPrivatePeers,
  type MobileRemoteGatewayStatus,
  type OwnerRunFields,
  type ParsedWorkerLine,
  type PetAttentionEvent,
  type PetChatControlAttachment,
  type PetChatControlAttachmentKind,
  type PetChatControlChannelCapabilities,
  type PetChatControlGatewayChannel,
  type PetChatControlRequest,
  type PetChatControlResult,
  type PetIpcAttention,
  type PetNavigationRequest,
  type PrivatePort,
  type SessionRouteControlRequest,
  type TaskInboxPetView,
  type TaskInboxPetViewOptions,
} from "./host-contracts.js";
export { installMimiLog } from "./log.js";
export { type MimiAttentionOperations } from "./mimi-attention-contract.js";
export { storedAttentionReceipts } from "./mimi-attention-receipts.js";
export { MimiAttentionTracker } from "./mimi-attention-tracker.js";
export { hostedMimiAttention } from "./mimi-attention.js";
export { PET_CHAT_EVENT_CHANNEL, connectMimiChatBroadcast } from "./mimi-chat-broadcast.js";
export { MimiChatLog } from "./mimi-chat-log.js";
export {
  MIMI_CHAT_HISTORY_NOTE,
  mimiClosureRowId,
  mimiCorrectedResult,
  mimiReplyRow,
  mimiTaskWork,
} from "./mimi-chat-turn-rows.js";
export { HostedMimiChat, mimiSegmentDivider } from "./mimi-chat.js";
export {
  type MimiConversationRoutes,
  type MimiRouteCall,
  type MimiRouteMethod,
  type MimiRouteReply,
} from "./mimi-conversation-routes-contract.js";
export { StoredMimiConversationRoutes } from "./mimi-conversation-routes.js";
export {
  type DispatchConfiguration,
  type MimiDispatchService,
  type MimiNativeMethods,
  type NativeMimiServices,
} from "./mimi-dispatch-contract.js";
export { HostedMimiDispatch } from "./mimi-dispatch.js";
export { createMimiExternalActivity, type FocusDigestWork } from "./mimi-external-activity.js";
export { type ExternalSessionReaders } from "./mimi-external-readers.js";
export { type MimiFollowUpOperations } from "./mimi-follow-ups-contract.js";
export { hostedMimiFollowUps } from "./mimi-follow-ups.js";
export { mimiGatewayChannel, mimiGatewayMessageId } from "./mimi-gateway-ids.js";
export {
  type MimiGatewayInput,
  type MimiGatewayNative,
  type MimiGatewayResult,
  type MimiReplyOperations,
  type MimiReplyRender,
} from "./mimi-gateway-turn-contract.js";
export {
  type MimiNoticeLedger,
  type NoticeLedgerCall,
  type NoticeLedgerMethod,
  type NoticeLedgerReply,
} from "./mimi-notice-ledger-contract.js";
export { StoredMimiNoticeLedger } from "./mimi-notice-ledger.js";
export {
  type MimiProactiveAccess,
  type MimiProactiveChange,
  type MimiProactiveCommand,
  type MimiProactiveReply,
} from "./mimi-proactive-state-contract.js";
export { storedMimiProactiveState } from "./mimi-proactive-state.js";
export {
  type MimiProjectionBaseline,
  type MimiProjectionOperations,
  type MimiProjectionUpdate,
} from "./mimi-projection-contract.js";
export { HostedMimiProjection } from "./mimi-projection.js";
export {
  claudeLineEvents,
  claudeTitleText,
  codexLineEvents,
  codexTitleText,
  externalSessionPage,
  includeClaudeSession,
  includeCodexSession,
  parseClaudeAgents,
  parseMimiRecentSessionsParams,
  readCodexThreadNames,
  readMimiRecentSessions,
  readTailLines,
  summarizeTail,
  type MimiRecentScopes,
} from "./mimi-recent-sessions.js";
export {
  parseMimiSegmentRange,
  type MimiRecordCall,
  type MimiRecordDomain,
  type MimiRecordOperations,
  type MimiRecords,
  type MimiSegmentOperations,
} from "./mimi-records-contract.js";
export { StoredMimiRecords, mimiRecordsOperations, readMimiList } from "./mimi-records.js";
export { hostedMimiRuleScheduler } from "./mimi-rule-scheduler.js";
export {
  type MimiRuleCall,
  type MimiRuleMethod,
  type MimiRuleReply,
  type PetRuleAccess,
} from "./mimi-rules-contract.js";
export { StoredMimiRules } from "./mimi-rules.js";
export { hostedMimiSegments } from "./mimi-segments.js";
export { hostedMimiSessionDirectory } from "./mimi-session-directory-host.js";
export { type MimiSessionDirectoryRead } from "./mimi-session-directory.js";
export { projectMimiTaskEvent } from "./mimi-task-event.js";
export {
  type DirectMimiTask,
  type MimiTaskArgs,
  type MimiTaskCommand,
  type MimiTaskResult,
} from "./mimi-tasks-contract.js";
export { HostedMimiTasks } from "./mimi-tasks.js";
export { type PetWorkOrderPort } from "./pet-work-orders.js";
export { mimiTranscriptHasConversation, readMimiTurnProgress } from "./mimi-turn-progress.js";
export { mimiTurnStores } from "./mimi-turn-storage-contract.js";
export { storedMimiTurns } from "./mimi-turn-storage.js";
export {
  mimiWorkView,
  type MimiWorkCommand,
  type MimiWorkSnapshot,
} from "./mimi-work-memory-contract.js";
export { StoredMimiWorkMemory } from "./mimi-work-memory.js";
export { selectSessionsToArchive } from "./pet-auto-archive.js";
export { PetContextLinkStore, petContextOriginForSource } from "./pet-context-links.js";
export {
  preparePetDelegationAttachments,
  type PetAttachmentStore,
} from "./pet-delegation-attachments.js";
export {
  MAX_DELEGATION_DISPLAY_TEXT_LENGTH,
  buildDelegationBrief,
} from "./pet-delegation-brief.js";
export { recordPetDelegationClosureBestEffort } from "./pet-delegation-closure.js";
export { buildDeliveryPlan, type DeliveryPlanEntry } from "./pet-delivery-plan.js";
export {
  type PetDispatchCommand,
  type PetDispatchOptions,
  type PetDispatchResult,
  type PetHostActionContext,
  type PetHostActionExecution,
  type PetHostActionExecutor,
  type PetReusableSessionCandidate,
} from "./pet-dispatch-contracts.js";
export { boundedWorld } from "./pet-dispatch-disclosure.js";
export {
  stringifyBoundedPetWorld,
  type PetWorldContextInput,
  workspaceIdForPath,
} from "./pet-dispatch-helpers.js";
export { ARCHIVE_SUMMARY_MAX_LENGTH, buildArchiveFallbackSummary } from "./pet-dispatch-replies.js";
export { PetDispatchService } from "./pet-dispatch-service.js";
export {
  PetExecutionDirectory,
  type MimiDirectorySource,
  type MimiProfileRules,
} from "./pet-execution-directory.js";
export { ExternalReplyError, createPetExternalReplyModel } from "./pet-external-reply-model.js";
export { createPetExternalRuntime, type PetExternalChatHost } from "./pet-external-runtime.js";
export { createPetFollowUpRules, type RuleSchedulerLifecycle } from "./pet-follow-up-rules.js";
export {
  type PetFollowUpService,
  type PetFollowUpSummaryRow,
  type RegisteredFollowUps,
} from "./pet-follow-up-service.js";
export { PetHostActionReceiptStore } from "./pet-host-action-receipts.js";
export {
  PetImDecisions,
  collectCurrentImDecisions,
  collectImDecisions,
  imDecisionWorkerActions,
  type ImDecision,
  type ImDecisionDeliveryResolver,
  type ImDecisionLog,
} from "./pet-im-decisions.js";
export { RECENT_CHAT_READ, recentChatLines } from "./pet-im-reply-context.js";
export { PetImmediateTurn } from "./pet-immediate-turn.js";
export { type PetJournalEntry, type PetJournalRecord } from "./pet-journal-store.js";
export {
  PetLongTaskCoordinator,
  type PetLongTaskCoordinatorOptions,
  type PetLongTaskWorker,
} from "./pet-long-task-coordinator.js";
export { PetLongTaskStore } from "./pet-long-task-store.js";
export { petRemoteMemoryContext } from "./pet-memory-host.js";
export { PetMemoryStore, type PetMemoryEntry } from "./pet-memory-store.js";
export {
  MIMI_FOCUS_DAY_JSON_MAX,
  MIMI_FOCUS_DAY_RECORDS_MAX,
  MIMI_FOCUS_LIST_MAX,
  MIMI_FOCUS_RECORDS_MAX,
  createMimiFocusReads,
  type FocusLogRead,
} from "./pet-mimi-focus-reads.js";
export { ownerTurnRefusal } from "./pet-mimi-notice-changes.js";
export { wireMimiNoticeTools } from "./pet-mimi-notice-tools.js";
export {
  BOUND_TIMEOUT_MS,
  createNoticeActionControls,
  createOwnerReplyHandling,
  type NoticeActionControlsDeps,
} from "./pet-notice-action-controls.js";
export {
  externalDecisionCode,
  externalDecisionRequest,
  type ExternalDecisionSource,
  withExternalDecisions,
} from "./pet-notice-external-decisions.js";
export {
  createExternalSessionCatalog,
  isTopLevelWork,
  type ExternalNoticeSessionCatalog,
  type ExternalRuntimeNoticeProbe,
  type PersistedExternalSessionState,
} from "./pet-notice-external-sessions.js";
export {
  GOAL_NOTICE_MAX_AGE_MS,
  createGoalNoticeReconciler,
  externalGoalNoticeSource,
  hostedExternalGoalNoticeSource,
  persistedBlockedOutcome,
  recentSessionIds,
  type ExternalGoalNoticeSource,
} from "./pet-notice-goal-reconcile.js";
export { judgeNoticeImportance } from "./pet-notice-importance.js";
export {
  NOTICE_RESEND_WINDOW_MS,
  PetNoticeLedger,
  PetNoticeLedgerError,
  isPromptEnded,
  type NoticeDeliveryStatus,
  type NoticeRecordInput,
} from "./pet-notice-ledger.js";
export { type RouteDecision } from "./pet-notice-policy.js";
export { resendMissedFirst } from "./pet-notice-replay.js";
export { type ReplyItem, type ReplyModel } from "./pet-notice-reply-interpreter.js";
export {
  createReplyModels,
  replyModelChannel,
  type ReplyModelOptions,
} from "./pet-notice-reply-models.js";
export {
  readNoticeRuleSummaries,
  type NoticeRuleUpdaterDeps,
  type NotificationSettingsWrite,
  type PetNoticeControls,
  updateNoticeRule,
} from "./pet-notice-rule-list.js";
export {
  DEFAULT_PRESENCE_IDLE_SEC,
  notificationsWriteProblem,
  parsePetNotificationSettings,
  petNotificationSettingsView,
} from "./pet-notice-settings.js";
export {
  parseNoticeMedia,
  type DecisionPromptRecord,
  type NoticeDecisionPrompts,
  type NoticeOutboxState,
  type NoticeSubmission,
  type NoticeSubmitResult,
  type PetAttentionOptions,
} from "./pet-notice-types.js";
export {
  type PetNoticeWiring,
  type PetNoticeWiringDeps,
  type PresenceDetector,
  type PresenceDetectorOptions,
} from "./pet-notice-wiring-types.js";
export { wirePetNotices } from "./pet-notice-wiring.js";
export {
  ModelTimeoutError,
  SameModelSkipped,
  askModels,
  parseJsonObject,
} from "./pet-proactive-models.js";
export { PetProactiveStateStore } from "./pet-proactive-state.js";
export { wirePetProactive } from "./pet-proactive-wiring.js";
export { createPetProactive } from "./pet-proactive.js";
export { parsePetReportToMimiEvent } from "./pet-report-event.js";
export {
  PetRuleScheduler,
  isPetRuleScheduleJob,
  ruleScheduleKey,
  type PetRuleSchedulerDeps,
} from "./pet-rule-schedule.js";
export {
  PetRuleStore,
  PetRuleStoreError,
  type NoticeRule,
  type SystemScheduleNoticeRule,
} from "./pet-rule-store.js";
export {
  createPetRuntimeControlWorker,
  type PetRuntimeControlWorker,
} from "./pet-runtime-control-worker.js";
export {
  petSegmentTranscript,
  type PetSegmentClosureService,
  type SegmentClosureInput,
} from "./pet-segment-closure-service.js";
export {
  type PetDelegationClosure,
  type PetSegmentClosed,
  type PetSegmentControllerOptions,
} from "./pet-segment-controller.js";
export {
  archivePetSessionsBySelector,
  closePetTasksForArchivedSession,
} from "./pet-session-archive.js";
export { parseMimiSessionSelection } from "./pet-session-reference-context.js";
export { goalPauseDedupeKey } from "./pet-session-rule-watcher.js";
export {
  PetStateAggregator,
  type AgentBridgePetEvent,
  type DesktopPendingDecision,
  type DesktopPetProjectionEvent,
  type DesktopPetProjectionSnapshot,
  type DesktopPetSession,
  type PetNavigationResult,
  type PetStateBridge,
} from "./pet-state-aggregator.js";
export { readPetSummaryInput } from "./pet-summary-input.js";
export {
  PetWorkDelegationHost,
  petDelegationClientMessageId,
  petDelegationSessionId,
  petDelegationTaskId,
  type AdmitPetRun,
} from "./pet-work-delegation-host.js";
export {
  MAX_PET_WORK_INBOX_DISMISSED_ITEMS,
  PetWorkInboxStore,
  isPetWorkItemId,
  type PetWorkInboxSnapshot,
} from "./pet-work-inbox-store.js";
export { PetWorkerProjectionGeneration } from "./pet-worker-generation.js";
export { createReusableSessionResolver } from "./reusable-session-resolver.js";
export {
  createBoundSessionHealth,
  createBoundSessionRunner,
  createSessionBridgeWiring,
  sessionRouteHandler,
  type BoundExternalSessionRunner,
  type BoundSessionTurnResult,
  type BridgeAggregatorLike,
  type SessionBridgeWiring,
} from "./session-bridge-wiring.js";
export {
  SessionConversationBridge,
  type BoundSessionInput,
} from "./session-conversation-bridge.js";
export {
  sessionOutcomeStreamOf,
  SessionOutcomeDeriver,
  createSessionOutcomeFanout,
  createSessionOutcomeTap,
  feedSessionOutcomeTap,
  type SessionOutcome,
  type SessionOutcomeListener,
  type SessionOutcomeSources,
} from "./session-outcome.js";
export { imConversationRouteKey } from "./session-turn-scheduler.js";
