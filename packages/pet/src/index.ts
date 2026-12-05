/**
 * @cjhyy/code-shell-pet — Pet (top-level personal assistant) capability.
 *
 * Owns the Pet domain that used to live inside core: projection domain model,
 * owner-scoped session/pending-decision read models, and the DelegateWork
 * delegation contract. Composed by hosts (desktop worker via
 * CODE_SHELL_CAPABILITY_MODULES, future packages/server) — core stays
 * pet-free and only provides the generic extension seams.
 */

export * from "./types.js";
export * from "./delegation.js";
export * from "./team.js";
export * from "./protocol.js";
export {
  NOTIFY_ME_TOOL_NAME,
  REPORT_TO_MIMI_TOOL_NAME,
  REQUEST_MIMI_DELIVERY_TOOL_NAME,
  notifyMeToolDef,
  notifyMeTool,
  notifyMeAvailability,
  reportToMimiToolDef,
  reportToMimiTool,
  reportToMimiAvailability,
  requestMimiDeliveryToolDef,
  requestMimiDeliveryTool,
  requestMimiDeliveryAvailability,
  type NoticeRuleHostRequester,
  type PetReportToMimiSink,
} from "./session-mimi-tools.js";
export {
  PET_PENDING_NOTICE_BODY_MAX,
  PET_PENDING_NOTICE_TITLE_MAX,
  PET_PENDING_NOTICES_MAX,
  petRunOptionsFrom,
  validatePetRunParams,
  type PetRunOptions,
} from "./run-params.js";
export { SessionIndex } from "./session-index.js";
export {
  MAX_RUNTIME_CONTEXT_LENGTH,
  readPetWorldContext,
  serializePetWorldJson,
} from "./world-json.js";
export { PendingDecisionIndex, safePendingTitle } from "./pending-decision-index.js";
export {
  PET_BEHAVIOR_PROFILE,
  PET_SYSTEM_PROMPT,
  PET_ALLOWED_TOOL_NAMES,
  MIMI_LEDGER_LISTS,
  MAX_MIMI_LEDGER_CONTEXT_LENGTH,
  type PetRunScopedServices,
} from "./profile.js";
export { createPetProjectionObserver, PET_HIDDEN_SESSION_KINDS } from "./projection-extension.js";
export {
  delegateWorkToolDef,
  delegateWorkTool,
  delegateWorkAvailability,
} from "./delegate-work.js";
export {
  MOBILE_REMOTE_TOOL_NAME,
  mobileRemoteToolDef,
  mobileRemoteTool,
  mobileRemoteAvailability,
  type PetMobileRemoteAction,
  type PetMobileRemoteRequest,
  type PetMobileRemoteDecision,
} from "./mobile-remote.js";
export {
  GATEWAY_TOOL_NAME,
  gatewayToolDef,
  gatewayTool,
  gatewayAvailability,
  parsePetGatewayCatalog,
  type PetGatewayAttachmentKind,
  type PetGatewayChannelCapabilities,
  type PetGatewayChannel,
  type PetGatewayCatalog,
} from "./gateway.js";
export {
  SESSIONS_TOOL_NAME,
  sessionsToolDef,
  sessionsTool,
  sessionsAvailability,
} from "./sessions-tool.js";
export {
  CURRENT_TIME_TOOL_NAME,
  currentTimeToolDef,
  currentTimeTool,
  currentTimeAvailability,
} from "./current-time.js";
export {
  BIND_CONVERSATION_SESSION_TOOL_NAME,
  MANAGE_SESSIONS_TOOL_NAME,
  WATCH_SESSION_TOOL_NAME,
  bindConversationSessionToolDef,
  bindConversationSessionTool,
  bindConversationSessionAvailability,
  manageSessionsToolDef,
  manageSessionsTool,
  manageSessionsAvailability,
  watchSessionToolDef,
  watchSessionTool,
  watchSessionAvailability,
} from "./session-control.js";
export {
  FOLLOW_UPS_TOOL_NAME,
  MANAGE_FOLLOW_UP_TOOL_NAME,
  followUpsToolDef,
  followUpsTool,
  followUpsAvailability,
  manageFollowUpToolDef,
  manageFollowUpTool,
  manageFollowUpAvailability,
  type PetFollowUpItem,
  type PetDerivedFollowUpItem,
  type PetRegisteredFollowUpItem,
} from "./follow-ups.js";
export * from "./registered-follow-ups.js";
export {
  SEND_MESSAGE_TOOL_NAME,
  sendMessageToolDef,
  sendMessageTool,
  sendMessageAvailability,
  type PetOutboundTargetOption,
} from "./outbound-message.js";
export {
  PET_HOST_ACTION_KINDS,
  isPetHostActionKind,
  isPetHostActionRequest,
  CONTROL_LONG_TASK_TOOL_NAME,
  GATEWAY_REPLY_TOOL_NAME,
  MEMORY_TOOL_NAME,
  controlLongTaskToolDef,
  controlLongTaskTool,
  controlLongTaskAvailability,
  memoryToolDef,
  memoryTool,
  memoryAvailability,
  gatewayReplyToolDef,
  gatewayReplyTool,
  gatewayReplyAvailability,
  type PetGatewayReplyAttachmentKind,
  type PetGatewayReplyCapability,
  type PetHostActionKind,
  type PetHostActionRequest,
  type PetHostActionDecision,
} from "./host-actions.js";
export { createPetModule, PET_MANAGER_TOOL_CATALOG } from "./capability.js";
export * from "./topic-segment.js";
export * from "./segment-closure.js";
export * from "./long-task.js";
export * from "./conversation-session.js";
export * from "./migration-summary.js";
export * from "./context-recall.js";

export * from "./persona.js";
