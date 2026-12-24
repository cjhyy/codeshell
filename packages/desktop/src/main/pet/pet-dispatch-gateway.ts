/** What the current IM route can carry, and whether a composed reply fits it. */
import type {
  PetGatewayCatalog,
  PetGatewayReplyCapability,
  PetReplyAttachmentKind,
} from "@cjhyy/code-shell-pet";
import type { PetImGatewayChannel, PetImChannelCapabilities } from "./pet-dispatch-contracts.js";

function replyAttachmentKindsFor(
  source: { capabilities?: PetImChannelCapabilities } | undefined,
): PetReplyAttachmentKind[] {
  const attachments = source?.capabilities?.outbound.attachments;
  if (!attachments) return [];
  return (["image", "file", "audio", "video"] as const).filter(
    (kind): kind is PetReplyAttachmentKind => attachments.includes(kind),
  );
}

export function gatewayReplyCapabilityFor(
  source: { capabilities?: PetImChannelCapabilities } | undefined,
): PetGatewayReplyCapability | undefined {
  const outbound = source?.capabilities?.outbound;
  if (!outbound) return undefined;
  const attachments = replyAttachmentKindsFor(source);
  return {
    button: outbound.button,
    ...(outbound.plainText && { textFormat: "plain" as const }),
    attachments,
    maxTextLength: Math.min(8_000, Math.max(1, outbound.maxTextLength ?? 8_000)),
    maxAttachments: Math.min(4, Math.max(1, outbound.maxAttachments ?? 4)),
    maxAttachmentBytes: Math.min(
      10 * 1024 * 1024,
      Math.max(1, outbound.maxAttachmentBytes ?? 10 * 1024 * 1024),
    ),
  };
}

export function gatewayCatalogFor(
  source:
    | {
        channel: string;
        capabilities: PetImChannelCapabilities;
        channels?: readonly PetImGatewayChannel[];
      }
    | undefined,
): PetGatewayCatalog | undefined {
  if (!source || !source.capabilities || !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(source.channel)) {
    return undefined;
  }
  const channels = new Map<string, PetImChannelCapabilities>();
  for (const entry of source.channels ?? []) {
    if (/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(entry.channel) && !channels.has(entry.channel)) {
      channels.set(entry.channel, entry.capabilities);
    }
  }
  if (!channels.has(source.channel) && channels.size >= 32) {
    channels.delete([...channels.keys()].at(-1)!);
  }
  channels.set(source.channel, source.capabilities);
  return {
    currentChannel: source.channel,
    channels: [...channels].slice(0, 32).map(([channel, capabilities]) => ({
      channel,
      capabilities,
    })),
  };
}

export function gatewayReplyResultFits(
  result: Record<string, unknown>,
  capability: PetGatewayReplyCapability,
): boolean {
  if (typeof result.text !== "string" || !result.text.trim()) return false;
  if (result.button !== undefined) {
    if (!result.button || typeof result.button !== "object" || Array.isArray(result.button)) {
      return false;
    }
    const button = result.button as Record<string, unknown>;
    if (typeof button.text !== "string" || typeof button.url !== "string") return false;
  }
  if (result.attachments === undefined) return true;
  const attachments = result.attachments;
  return (
    Array.isArray(attachments) &&
    attachments.length > 0 &&
    attachments.length <= capability.maxAttachments &&
    attachments.every(
      (attachment) =>
        attachment !== null &&
        typeof attachment === "object" &&
        !Array.isArray(attachment) &&
        capability.attachments.includes(
          (attachment as { kind?: unknown }).kind as PetReplyAttachmentKind,
        ) &&
        typeof (attachment as { size?: unknown }).size === "number" &&
        Number((attachment as { size: number }).size) <= capability.maxAttachmentBytes,
    )
  );
}
