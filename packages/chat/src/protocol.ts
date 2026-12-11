import type { ChannelCapabilities, DeliveryFailureReason } from "./channel.js";

/**
 * 2: outbox events may expire, be revoked and carry a delivery budget; the
 * relay reports each event's result instead of retrying it in place.
 */
export const DESKTOP_CONTROL_PROTOCOL_VERSION = 2;

export interface DesktopControlDescriptor {
  version: typeof DESKTOP_CONTROL_PROTOCOL_VERSION;
  pid: number;
  baseUrl: string;
  token: string;
  startedAt: number;
}

export interface DesktopControlEvent {
  id: number;
  createdAt: number;
  /**
   * Optional opaque semantic delivery identity. Unlike streamId:id it remains
   * stable when Desktop republishes one durable event after a process restart.
   */
  deliveryKey?: string;
  type:
    | "tunnel.connected"
    | "tunnel.disconnected"
    | "tunnel.error"
    | "pet.task.completed"
    | "pet.task.failed"
    | "pet.task.cancelled"
    | "pet.task.reported"
    | "session.reply"
    | "automation.completed"
    | "automation.failed"
    | "automation.stopped"
    | "automation.cancelled"
    | "automation.missed";
  text: string;
  title?: string;
  button?: { text: string; url: string };
  attachments?: DesktopControlEventAttachment[];
  /** One originating IM conversation; bypasses general notification targets. */
  target?: { channel: string; target: string; accountId?: string; threadId?: string };
  /** Epoch ms. Never sent at or after this moment; reported `expired` instead. */
  expiresAt?: number;
  /** Desktop's retry budget for this delivery (Desktop retries; the relay tries once). */
  maxAttempts?: number;
  /** 1-based attempt number of this copy (Desktop re-appends a failed delivery as a new copy). */
  attempt?: number;
}

/**
 * What became of one served event, reported back to Desktop. The relay tries
 * each event once and moves on; Desktop decides whether to retry (as a new
 * copy), give up, or tell the publisher.
 */
export interface DesktopControlEventResult {
  streamId: string;
  eventId: number;
  deliveryKey?: string;
  outcome: "delivered" | "failed" | "expired" | "revoked" | "unauthorized";
  /** failed: a platform send was made and failed, so it may have reached the target. */
  attempted?: boolean;
  /** failed: every failed send was on a channel that collapses resends with the same client id. */
  idempotent?: boolean;
  error?: string;
  /** failed: why the platform refused, when a send was refused for a known reason. */
  reason?: DeliveryFailureReason;
}

export interface DesktopControlEventAttachment {
  kind: PetChatAttachmentKind;
  name: string;
  mimeType: string;
  size: number;
  /** Validated local path on the same host as the loopback gateway. */
  path: string;
}

export interface DesktopControlEventPage {
  /** Durable outbox identity; changes only when Desktop initializes a replacement event store. */
  streamId: string;
  events: DesktopControlEvent[];
  cursor: number;
  /** Desktop retained the stream identity but recovered behind this checkpoint. */
  resetCursor?: true;
}

export interface MobileRemoteOpenResult {
  url: string;
  pairingUrl: string;
  expiresAt: number;
  mode: "tunnel" | "lan";
}

export interface MobileRemoteStatus {
  running: boolean;
  url?: string;
  mode?: "tunnel" | "lan";
  tunnelRunning: boolean;
  tunnelConnected: boolean;
  passcodeSet: boolean;
  onlineDeviceCount: number;
}

export type PetChatAttachmentKind = "image" | "file" | "audio" | "video";

/** Bytes already fetched by the gateway and ready for loopback transfer to desktop main. */
export interface PetChatInputAttachment {
  id: string;
  kind: PetChatAttachmentKind;
  name?: string;
  mimeType?: string;
  size: number;
  dataBase64: string;
}

export interface PetChatRequest {
  /** Ephemeral correlation for the currently connected inbound adapter. */
  typingRequestId?: string;
  message: string;
  attachments?: PetChatInputAttachment[];
  origin?: {
    accountId?: string;
    threadId?: string;
    channel: string;
    target: string;
    senderId: string;
    /** Adapter-authenticated private-chat signal; absent for legacy clients. */
    isDirectMessage?: boolean;
    messageId?: string;
    /** Adapter-declared implementation capabilities for this exact route. */
    capabilities: ChannelCapabilities;
    /** Enabled adapters in this Gateway process, without credentials or target ids. */
    channels?: PetChatGatewayChannel[];
  };
}

export interface PetChatGatewayChannel {
  channel: string;
  capabilities: ChannelCapabilities;
}

export interface PetChatResult {
  text: string;
  petSessionId: string;
  reason?: string;
  /** This input joined an in-flight Mimi turn; the earlier request owns the combined reply. */
  suppressReply?: boolean;
  /** GatewayReply URL action; rendered natively or as a labelled link by the adapter. */
  button?: { text: string; url: string };
  /** Host-produced reply attachments; same host-local path shape as event attachments. */
  attachments?: DesktopControlEventAttachment[];
}
