/**
 * Mimi's business services a Host loads into its own process: dispatch, tasks,
 * notices, briefs, chat, memory and Session summaries.
 *
 * It never imports Desktop, Electron, the Host/Server packages or the coding
 * capability. The loading Host passes those in as interfaces.
 */
export {
  type BusinessGrant,
  type DesktopNotificationInput,
  type DiskSessionMeta,
  type GatewayControlEventAttachment,
  type GatewayControlEventInput,
  type HostActionHandler,
  type HostWorkerRequestOptions,
  type ImGatewayChannel,
  type ImGatewayOwnerChannel,
  type ImGatewayOwnerChannelReadiness,
  type ImGatewayOwnerTarget,
  type ImNoticeOwner,
  type InjectMobileRun,
  type InputAttachmentMeta,
  type ListSessions,
  type MimiCronCalls,
  type MimiPrivatePeer,
  type MimiPrivatePeers,
  type MobileRemoteGatewayStatus,
  type MobileRunBridge,
  type ParsedWorkerLine,
  type PetAttentionEvent,
  type PetAttentionSnapshot,
  type PetChatControlAttachment,
  type PetChatControlAttachmentKind,
  type PetChatControlChannelCapabilities,
  type PetChatControlGatewayChannel,
  type PetChatControlRequest,
  type PetChatControlResult,
  type PetIpcAttention,
  type PetNavigationRequest,
  type PetPeek,
  type PrivatePort,
  type SessionRouteControlRequest,
  type TaskInboxPetView,
  type TaskInboxPetViewOptions,
  type WorkerFrameMeta,
} from "./host-contracts.js";
export { dlog, installMimiLog } from "./log.js";
