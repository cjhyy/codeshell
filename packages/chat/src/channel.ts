import { CHANNEL_MESSAGE_FORMATS } from "./message-format.js";
import type { IncomingMessage, ServerResponse } from "node:http";

export type ChatAttachmentKind = "image" | "file" | "audio" | "video";

export type ChannelButtonCapability = "native" | "link";

/**
 * JSON-safe adapter contract shared with the Gateway and Desktop/Pet bridge.
 * Capabilities describe what this implementation actually supports, not every
 * feature offered by the upstream platform.
 */
export interface ChannelCapabilities {
  inbound: {
    text: true;
    attachments: readonly ChatAttachmentKind[];
  };
  outbound: {
    text: true;
    /** Absent on legacy adapters and equivalent to markdown. */
    textFormat?: "plain" | "markdown";
    /**
     * Whether the adapter supports an owner-addressed send outside the current
     * reply call. Platform prerequisites may still apply; for example WeChat
     * needs a persisted inbound context token and exposes dynamic readiness in
     * the Desktop status instead of pretending tokenless push is guaranteed.
     */
    proactive: boolean;
    /** Whether send() works on a fresh adapter without run() being active. */
    direct: boolean;
    /**
     * Whether send() honours ChannelSendOptions.clientId by deriving stable
     * platform message ids from it, so a resend with the same id can be
     * deduplicated by the platform instead of appearing twice. Absent = false.
     */
    idempotentSend?: boolean;
    /** Optional presence indicator for an admitted reply. */
    typing?: boolean;
    /** Maximum complete GatewayReply text before transport-safe chunking. */
    maxTextLength?: number;
    /** Native interactive button, or a normal labelled URL rendered in text/markdown. */
    button: ChannelButtonCapability;
    attachments: readonly ChatAttachmentKind[];
    maxAttachments?: number;
    maxAttachmentBytes?: number;
  };
}

const ALL_ATTACHMENT_KINDS = ["image", "file", "audio", "video"] as const;
const TEN_MIB = 10 * 1024 * 1024;

function capabilities(
  format: Pick<ChannelCapabilities["outbound"], "button" | "textFormat">,
  inboundAttachments: readonly ChatAttachmentKind[] = [],
  outboundAttachments: readonly ChatAttachmentKind[] = [],
  options: {
    maxTextLength?: number;
    maxAttachmentBytes?: number;
    proactive?: boolean;
    direct?: boolean;
    idempotentSend?: boolean;
    typing?: boolean;
  } = {},
): ChannelCapabilities {
  return {
    inbound: { text: true, attachments: inboundAttachments },
    outbound: {
      text: true,
      ...(format.textFormat && { textFormat: format.textFormat }),
      proactive: options.proactive ?? true,
      direct: options.direct ?? false,
      ...(options.typing && { typing: true }),
      ...(options.idempotentSend ? { idempotentSend: true } : {}),
      maxTextLength: options.maxTextLength ?? 8_000,
      button: format.button,
      attachments: outboundAttachments,
      ...(outboundAttachments.length > 0
        ? { maxAttachments: 4, maxAttachmentBytes: options.maxAttachmentBytes ?? TEN_MIB }
        : {}),
    },
  };
}

/** Built-in adapter capability matrix; keep this aligned with adapter send/ingress tests. */
export const BUILTIN_CHANNEL_CAPABILITIES = {
  telegram: capabilities(
    CHANNEL_MESSAGE_FORMATS.telegram,
    ALL_ATTACHMENT_KINDS,
    ALL_ATTACHMENT_KINDS,
    { direct: true },
  ),
  discord: capabilities(
    CHANNEL_MESSAGE_FORMATS.discord,
    ALL_ATTACHMENT_KINDS,
    ALL_ATTACHMENT_KINDS,
  ),
  slack: capabilities(CHANNEL_MESSAGE_FORMATS.slack, ALL_ATTACHMENT_KINDS, ALL_ATTACHMENT_KINDS, {
    direct: true,
  }),
  lark: capabilities(CHANNEL_MESSAGE_FORMATS.lark, ALL_ATTACHMENT_KINDS, ALL_ATTACHMENT_KINDS, {
    direct: true,
  }),
  dingtalk: capabilities(CHANNEL_MESSAGE_FORMATS.dingtalk),
  wecom: capabilities(
    CHANNEL_MESSAGE_FORMATS.wecom,
    ["image", "file", "video"],
    ALL_ATTACHMENT_KINDS,
  ),
  // A fresh adapter can reuse a persisted inbound context_token. Stale tokens
  // are durably evicted; tokenless retry is best-effort, not a protocol promise.
  // Platform client_id deduplicates a resend that reuses it.
  wechat: capabilities(CHANNEL_MESSAGE_FORMATS.wechat, ALL_ATTACHMENT_KINDS, ALL_ATTACHMENT_KINDS, {
    direct: true,
    idempotentSend: true,
    typing: true,
  }),
  matrix: capabilities(CHANNEL_MESSAGE_FORMATS.matrix, ALL_ATTACHMENT_KINDS, ALL_ATTACHMENT_KINDS, {
    direct: true,
  }),
  mattermost: capabilities(
    CHANNEL_MESSAGE_FORMATS.mattermost,
    ALL_ATTACHMENT_KINDS,
    ALL_ATTACHMENT_KINDS,
    { direct: true },
  ),
  line: capabilities(CHANNEL_MESSAGE_FORMATS.line, ALL_ATTACHMENT_KINDS, [], { direct: true }),
  whatsapp: capabilities(
    CHANNEL_MESSAGE_FORMATS.whatsapp,
    ALL_ATTACHMENT_KINDS,
    ALL_ATTACHMENT_KINDS,
    { direct: true },
  ),
  // Bot Framework supports inline data-URI pictures. General file/audio/video
  // delivery needs a public URL or the Teams file-consent/Graph flow, neither
  // of which this credential shape currently configures.
  teams: capabilities(CHANNEL_MESSAGE_FORMATS.teams, ALL_ATTACHMENT_KINDS, ["image"], {
    maxAttachmentBytes: 1024 * 1024,
  }),
} as const satisfies Readonly<Record<string, ChannelCapabilities>>;

const DEFAULT_CHANNEL_CAPABILITIES = capabilities({ button: "link" });

/**
 * Lazy inbound attachment. Adapters expose metadata first; bytes are only
 * fetched after allowlist middleware has accepted the sender.
 */
export interface ChatAttachment {
  id: string;
  kind: ChatAttachmentKind;
  name?: string;
  mimeType?: string;
  size?: number;
  load(signal?: AbortSignal): Promise<Uint8Array>;
}

/** Thrown by a {@link ChatAttachment} loader for a file that no retry can bring under the limit. */
export class AttachmentTooLargeError extends Error {
  constructor(message = "附件超过大小限制") {
    super(message);
    this.name = "AttachmentTooLargeError";
  }
}

/** An inbound attachment whose bytes could not be kept when the message was accepted. */
export interface MissingChatAttachment {
  kind: ChatAttachmentKind;
  name?: string;
  /** 1-based place in the original message; platforms often give every image the same name. */
  position?: number;
  reason: "download-failed" | "too-large" | "too-many";
}

export interface ChannelMessage {
  /** Delivery-only summaries, never passed to a command or model. */
  missed?: Array<{ senderId: string; sentAt: number; messageId?: string }>;
  channel: string;
  target: string;
  senderId: string;
  /** Adapter-authenticated conversation kind; missing means unknown, never private. */
  isDirectMessage?: boolean;
  text: string;
  attachments?: readonly ChatAttachment[];
  /**
   * Set by the durable inbox and by the per-message attachment limit. Every
   * delivery of one message carries the same content.
   */
  missingAttachments?: readonly MissingChatAttachment[];
  messageId?: string;
  /** Reply only through this deferred interaction. Never persist its credentials. */
  interactionId?: string;
  threadId?: string;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface OutgoingMessage {
  text: string;
  /** The complete body was already formatted for the target. Send its chunks verbatim. */
  textFormat?: "plain" | "markdown";
  title?: string;
  button?: {
    text: string;
    url: string;
  };
  /** Materialized outbound media bytes. Adapters may support a bounded subset. */
  attachments?: readonly OutgoingAttachment[];
}

export interface OutgoingAttachment {
  kind: ChatAttachmentKind;
  name: string;
  mimeType: string;
  data: Uint8Array;
}

/** Placement of a reply within the target conversation, copied from the inbound message. */
/**
 * A send the platform explicitly refused: it answered with an error (an
 * HTTP 4xx, an API error code, an unknown chat, an expired credential), so
 * nothing reached the target and a retry can never duplicate it. Adapters
 * throw this for definite rejections only. Anything else a send throws (a
 * timeout, a reset after the request was written) may have been delivered.
 */
export class NotDeliveredError extends Error {
  readonly deliveryAttempted = false as const;
  /** Why the platform refused, when the adapter can tell (see {@link DeliveryFailureReason}). */
  readonly deliveryReason: DeliveryFailureReason;

  constructor(message: string, options?: { cause?: unknown; reason?: DeliveryFailureReason }) {
    super(message, options);
    this.name = "NotDeliveredError";
    this.deliveryReason = options?.reason ?? "rejected";
  }
}

/**
 * Why a send was refused:
 * - `stale_context`: the conversation must be written to first (a WeChat
 *   context token expired); the owner's next message makes it sendable again.
 * - `auth_expired`: the bot's own login expired and must be renewed.
 * - `rate_limited`: the platform throttled the account.
 * - `rejected`: any other explicit refusal.
 */
export type DeliveryFailureReason = "stale_context" | "auth_expired" | "rate_limited" | "rejected";

export const DELIVERY_FAILURE_REASONS: readonly DeliveryFailureReason[] = [
  "stale_context",
  "auth_expired",
  "rate_limited",
  "rejected",
];

/**
 * The reason a failed send was refused, through causes; across several
 * failures (an AggregateError) the first one that names a reason. Undefined
 * when no part of it is a definite refusal.
 */
export function deliveryFailureReason(error: unknown): DeliveryFailureReason | undefined {
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    const reason = (current as { deliveryReason?: unknown }).deliveryReason;
    if (DELIVERY_FAILURE_REASONS.includes(reason as DeliveryFailureReason))
      return reason as DeliveryFailureReason;
    if (current instanceof AggregateError) {
      for (const inner of current.errors) {
        const found = deliveryFailureReason(inner);
        if (found) return found;
      }
      return undefined;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Whether a send failure is a definite rejection (see {@link NotDeliveredError}), through causes. */
export function isNotDelivered(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 8; depth += 1) {
    if ((current as { deliveryAttempted?: unknown }).deliveryAttempted === false) return true;
    if (current instanceof AggregateError)
      return current.errors.length > 0 && current.errors.every((inner) => isNotDelivered(inner));
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export interface ChannelSendOptions {
  interactionId?: string;
  /** Platform thread to reply in; adapters without threads ignore it. */
  threadId?: string;
  /**
   * Caller-stable idempotency id. Adapters declaring outbound.idempotentSend
   * derive each platform message id from it (one per chunk/attachment), so
   * replaying the same message with the same id is deduplicated. Others ignore it.
   */
  clientId?: string;
}

export type ChannelMessageHandler = (message: ChannelMessage) => Promise<void>;

export interface ChannelRunLifecycle {
  missed?(messages: readonly import("./missed-messages.js").MissedMessage[]): Promise<void>;
  /** Transport has authenticated/connected, or completed its first successful poll. */
  ready(): void;
  /** Transport lost readiness while the adapter performs its own reconnect. */
  unavailable(error?: unknown): void;
}

export interface ChannelAdapter {
  readonly channel: string;
  /**
   * Stable account identity among adapters sharing this channel. A durable
   * gateway binds accepted messages to it, so reordering the adapter list can
   * never replay one account's input through another. Required when a durable
   * gateway runs several adapters for the same channel.
   */
  readonly accountId?: string;
  readonly capabilities?: ChannelCapabilities;
  /**
   * True only when one visible platform request atomically publishes both the
   * text and every attachment. Retry coordinators default to separate sends;
   * optimistic combination would duplicate accepted text after a media error.
   */
  readonly combinesTextAndAttachmentsAtomically?: boolean;
  /** @deprecated Use capabilities.outbound.attachments or supportsOutgoingAttachment(). */
  readonly supportsOutgoingAttachments?: boolean;
  /** Legacy adapters may omit lifecycle; their first inbound event proves readiness. */
  run(
    handler: ChannelMessageHandler,
    signal: AbortSignal,
    lifecycle?: ChannelRunLifecycle,
  ): Promise<void>;
  finishInteraction?(id: string): void;
  setTyping?(target: string, on: boolean): Promise<void>;
  send(target: string, message: OutgoingMessage, options?: ChannelSendOptions): Promise<void>;
}

export function channelCapabilities(adapter: ChannelAdapter): ChannelCapabilities {
  if (adapter.capabilities) return adapter.capabilities;
  // Preserve compatibility for third-party adapters built against the old
  // boolean contract. Built-in adapters always publish the granular shape.
  if (adapter.supportsOutgoingAttachments) {
    return capabilities({ button: "link" }, [], ALL_ATTACHMENT_KINDS);
  }
  return DEFAULT_CHANNEL_CAPABILITIES;
}

export function supportsOutgoingAttachment(
  adapter: ChannelAdapter,
  kind: ChatAttachmentKind,
): boolean {
  return channelCapabilities(adapter).outbound.attachments.includes(kind);
}

export interface ChatCommandDefinition {
  name: string;
  description: string;
}

export interface WebhookChannelAdapter extends ChannelAdapter {
  readonly webhookPath: string;
  handleWebhook(
    request: IncomingMessage,
    response: ServerResponse,
    handler: ChannelMessageHandler,
    maxBodyBytes: number,
  ): Promise<void>;
}

export function isWebhookChannelAdapter(adapter: ChannelAdapter): adapter is WebhookChannelAdapter {
  return (
    "webhookPath" in adapter &&
    typeof (adapter as Partial<WebhookChannelAdapter>).webhookPath === "string"
  );
}
