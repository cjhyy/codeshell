import type { IncomingMessage } from "node:http";
import { validOptionalRouteField } from "./im-gateway-event-validation.js";
import type {
  PetChatControlAttachment,
  PetChatControlAttachmentKind,
  PetChatControlChannelCapabilities,
  PetChatControlGatewayChannel,
  PetChatControlRequest,
} from "./im-gateway-control-server.js";

export class GatewayControlRequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentType = String(req.headers["content-type"] ?? "")
    .split(";", 1)[0]
    ?.trim();
  if (contentType !== "application/json") {
    req.resume();
    throw new GatewayControlRequestError("content-type must be application/json", 415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size > maxBytes) {
      req.resume();
      throw new GatewayControlRequestError("request body is too large", 413);
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
  } catch {
    throw new GatewayControlRequestError("request body is not valid JSON");
  }
}

export function parsePetChatRequest(value: unknown): PetChatControlRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid Mimi Pet request");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.message !== "string" ||
    record.message.length > 100_000 ||
    (record.typingRequestId !== undefined &&
      (typeof record.typingRequestId !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(
          record.typingRequestId,
        ))) ||
    (record.attachments !== undefined && !Array.isArray(record.attachments))
  ) {
    throw new GatewayControlRequestError("invalid Mimi Pet request");
  }
  const attachments = (record.attachments ?? []) as unknown[];
  if (attachments.length > 4) throw new GatewayControlRequestError("too many attachments");
  const parsedAttachments = attachments.map((attachment) => {
    if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
      throw new GatewayControlRequestError("invalid attachment");
    }
    const item = attachment as Record<string, unknown>;
    if (
      typeof item.id !== "string" ||
      !["image", "file", "audio", "video"].includes(String(item.kind)) ||
      typeof item.size !== "number" ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0 ||
      typeof item.dataBase64 !== "string" ||
      (item.name !== undefined && typeof item.name !== "string") ||
      (item.mimeType !== undefined && typeof item.mimeType !== "string")
    ) {
      throw new GatewayControlRequestError("invalid attachment");
    }
    return item as unknown as PetChatControlAttachment;
  });
  if (!record.message.trim() && parsedAttachments.length === 0) {
    throw new GatewayControlRequestError("message or attachment is required");
  }
  const origin = parseOrigin(record.origin);
  return {
    message: record.message,
    ...(typeof record.typingRequestId === "string" && { typingRequestId: record.typingRequestId }),
    ...(parsedAttachments.length > 0 ? { attachments: parsedAttachments } : {}),
    ...(origin ? { origin } : {}),
  };
}

function parseOrigin(value: unknown): PetChatControlRequest["origin"] | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid message origin");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some(
      (key) =>
        key !== "channel" &&
        key !== "target" &&
        key !== "senderId" &&
        key !== "isDirectMessage" &&
        key !== "accountId" &&
        key !== "threadId" &&
        key !== "messageId" &&
        key !== "capabilities" &&
        key !== "channels",
    ) ||
    typeof record.channel !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(record.channel) ||
    typeof record.target !== "string" ||
    typeof record.senderId !== "string" ||
    !validOptionalRouteField(record.accountId, 128) ||
    !validOptionalRouteField(record.threadId, 256) ||
    (record.isDirectMessage !== undefined && typeof record.isDirectMessage !== "boolean") ||
    (record.messageId !== undefined && typeof record.messageId !== "string") ||
    (record.channels !== undefined && !Array.isArray(record.channels)) ||
    record.capabilities === undefined
  ) {
    throw new GatewayControlRequestError("invalid message origin");
  }
  const capabilities = parseChannelCapabilities(record.capabilities);
  const channels = parseGatewayChannels(record.channels, record.channel, capabilities);
  return {
    channel: record.channel,
    target: record.target,
    senderId: record.senderId,
    ...(record.accountId && { accountId: record.accountId }),
    ...(record.threadId && { threadId: record.threadId }),
    ...(typeof record.isDirectMessage === "boolean"
      ? { isDirectMessage: record.isDirectMessage }
      : {}),
    ...(record.messageId ? { messageId: record.messageId } : {}),
    capabilities,
    ...(channels ? { channels } : {}),
  };
}

function parseGatewayChannels(
  value: unknown,
  currentChannel: string,
  currentCapabilities: PetChatControlChannelCapabilities,
): PetChatControlGatewayChannel[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length < 1 || value.length > 32) {
    throw new GatewayControlRequestError("invalid Gateway channel catalog");
  }
  const seen = new Set<string>();
  const channels = value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new GatewayControlRequestError("invalid Gateway channel catalog");
    }
    const record = entry as Record<string, unknown>;
    if (
      Object.keys(record).some((key) => key !== "channel" && key !== "capabilities") ||
      typeof record.channel !== "string" ||
      !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(record.channel) ||
      record.capabilities === undefined ||
      seen.has(record.channel)
    ) {
      throw new GatewayControlRequestError("invalid Gateway channel catalog");
    }
    seen.add(record.channel);
    const capabilities = parseChannelCapabilities(record.capabilities);
    if (
      record.channel === currentChannel &&
      !sameChannelCapabilities(capabilities, currentCapabilities)
    ) {
      throw new GatewayControlRequestError(
        "Gateway channel catalog contradicts the current route capability",
      );
    }
    return {
      channel: record.channel,
      capabilities: record.channel === currentChannel ? currentCapabilities : capabilities,
    };
  });
  if (!seen.has(currentChannel)) {
    throw new GatewayControlRequestError("Gateway channel catalog omits the current route");
  }
  return channels;
}

function sameChannelCapabilities(
  left: PetChatControlChannelCapabilities,
  right: PetChatControlChannelCapabilities,
): boolean {
  return (
    left.inbound.attachments.join("\0") === right.inbound.attachments.join("\0") &&
    left.outbound.proactive === right.outbound.proactive &&
    left.outbound.direct === right.outbound.direct &&
    left.outbound.maxTextLength === right.outbound.maxTextLength &&
    left.outbound.button === right.outbound.button &&
    left.outbound.plainText === right.outbound.plainText &&
    left.outbound.attachments.join("\0") === right.outbound.attachments.join("\0") &&
    left.outbound.maxAttachments === right.outbound.maxAttachments &&
    left.outbound.maxAttachmentBytes === right.outbound.maxAttachmentBytes
  );
}

function parseChannelCapabilities(value: unknown): PetChatControlChannelCapabilities {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid channel capabilities");
  }
  const record = value as Record<string, unknown>;
  const inbound = parseCapabilityDirection(record.inbound, false);
  const outbound = parseCapabilityDirection(record.outbound, true);
  return {
    inbound: { text: true, attachments: inbound.attachments },
    outbound: {
      text: true,
      ...(outbound.proactive === undefined ? {} : { proactive: outbound.proactive }),
      ...(outbound.plainText === undefined ? {} : { plainText: outbound.plainText }),
      ...(outbound.direct === undefined ? {} : { direct: outbound.direct }),
      ...(outbound.maxTextLength === undefined ? {} : { maxTextLength: outbound.maxTextLength }),
      button: outbound.button!,
      attachments: outbound.attachments,
      ...(outbound.maxAttachments === undefined ? {} : { maxAttachments: outbound.maxAttachments }),
      ...(outbound.maxAttachmentBytes === undefined
        ? {}
        : { maxAttachmentBytes: outbound.maxAttachmentBytes }),
    },
  };
}

function parseCapabilityDirection(
  value: unknown,
  outbound: boolean,
): {
  attachments: PetChatControlAttachmentKind[];
  button?: "native" | "link";
  proactive?: boolean;
  direct?: boolean;
  plainText?: boolean;
  maxTextLength?: number;
  maxAttachments?: number;
  maxAttachmentBytes?: number;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GatewayControlRequestError("invalid channel capabilities");
  }
  const record = value as Record<string, unknown>;
  const allowedKeys = outbound
    ? new Set([
        "text",
        "attachments",
        "button",
        "proactive",
        "direct",
        "plainText",
        "maxTextLength",
        "maxAttachments",
        "maxAttachmentBytes",
      ])
    : new Set(["text", "attachments"]);
  if (
    // An unknown boolean outbound flag from a newer Gateway is ignored (and dropped below) so
    // additive capability flags never break older peers; any other unknown key or value shape is
    // still rejected. This tolerance is only safe for flags whose ABSENCE is the conservative
    // default. A future restrictive flag (e.g. `restricted: true`) must not rely on it: an older
    // parser would drop it and behave permissively.
    Object.keys(record).some(
      (key) => !allowedKeys.has(key) && !(outbound && typeof record[key] === "boolean"),
    ) ||
    record.text !== true ||
    !Array.isArray(record.attachments) ||
    record.attachments.length > 4 ||
    !record.attachments.every((kind) =>
      ["image", "file", "audio", "video"].includes(String(kind)),
    ) ||
    new Set(record.attachments).size !== record.attachments.length ||
    (outbound && record.button !== "native" && record.button !== "link") ||
    (!outbound && record.button !== undefined) ||
    (record.proactive !== undefined && (!outbound || typeof record.proactive !== "boolean")) ||
    (record.plainText !== undefined && (!outbound || typeof record.plainText !== "boolean")) ||
    (record.direct !== undefined && (!outbound || typeof record.direct !== "boolean")) ||
    (record.maxTextLength !== undefined &&
      (!outbound ||
        !Number.isSafeInteger(record.maxTextLength) ||
        Number(record.maxTextLength) < 1 ||
        Number(record.maxTextLength) > 8_000)) ||
    (record.maxAttachments !== undefined &&
      (!outbound ||
        !Number.isSafeInteger(record.maxAttachments) ||
        Number(record.maxAttachments) < 1 ||
        Number(record.maxAttachments) > 4)) ||
    (record.maxAttachmentBytes !== undefined &&
      (!outbound ||
        !Number.isSafeInteger(record.maxAttachmentBytes) ||
        Number(record.maxAttachmentBytes) < 1 ||
        Number(record.maxAttachmentBytes) > 10 * 1024 * 1024))
  ) {
    throw new GatewayControlRequestError("invalid channel capabilities");
  }
  return {
    attachments: record.attachments as PetChatControlAttachmentKind[],
    ...(outbound ? { button: record.button as "native" | "link" } : {}),
    ...(typeof record.proactive === "boolean" ? { proactive: record.proactive } : {}),
    ...(typeof record.plainText === "boolean" ? { plainText: record.plainText } : {}),
    ...(typeof record.direct === "boolean" ? { direct: record.direct } : {}),
    ...(typeof record.maxTextLength === "number" ? { maxTextLength: record.maxTextLength } : {}),
    ...(typeof record.maxAttachments === "number" ? { maxAttachments: record.maxAttachments } : {}),
    ...(typeof record.maxAttachmentBytes === "number"
      ? { maxAttachmentBytes: record.maxAttachmentBytes }
      : {}),
  };
}
