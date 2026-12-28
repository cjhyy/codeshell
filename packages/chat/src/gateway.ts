import { channelMessageFormat, formatOutgoingMessage } from "./message-format.js";
import type { MimiGatewayTyping } from "./mimi-gateway-typing.js";
import type { ChatContext, ChatMiddleware } from "./chat-gateway.js";
import {
  channelCapabilities,
  supportsOutgoingAttachment,
  type ChannelCapabilities,
  type ChannelAdapter,
  type ChannelMessage,
  type OutgoingAttachment,
  type OutgoingMessage,
} from "./channel.js";
import {
  limitChatAttachments,
  materializeChatAttachments,
  missingAttachmentsNotice,
  textWithMissingAttachments,
} from "./attachments.js";
import {
  DesktopControlOperationError,
  DesktopControlUnavailableError,
  type DesktopControlClient,
} from "./desktop-control-client.js";
import {
  materializeOutgoingAttachments,
  splitNotificationTextForChannel,
} from "./notification-relay.js";

export interface CodeShellRemoteCommandsOptions {
  desktop: Pick<DesktopControlClient, "open" | "close" | "status">;
}

export interface MimiPetChatOptions {
  typing?: MimiGatewayTyping;
  /** Revalidate after potentially slow attachment reads, before starting work. */
  authorize?: (message: ChannelMessage, adapter: ChannelAdapter) => boolean;
  desktop: Pick<DesktopControlClient, "petChat">;
  /** Enabled adapters whose declared capabilities back first-level Gateway discovery. */
  channels?: readonly ChannelAdapter[];
}

const MIMI_REPLY_CACHE_MAX_ENTRIES = 2_048;

/**
 * Mimi can accept several messages from one conversation while one model turn
 * is running. The host folds same-route followers into that turn via steer;
 * ordinary adapter replies remain bounded by the Gateway's global concurrency.
 */
export const MIMI_MIN_CONCURRENT_MESSAGES_PER_TARGET = 4;

interface MimiCachedReply {
  outgoing: Promise<OutgoingMessage[]>;
  nextSendIndex: number;
  sendTask?: Promise<void>;
}

export const CODE_SHELL_REMOTE_COMMANDS = [
  { name: "open", description: "打开 CodeShell 手机遥控隧道" },
  { name: "close", description: "关闭 CodeShell 手机遥控隧道" },
  { name: "status", description: "查看 CodeShell 手机遥控状态" },
] as const;

/** Optional CodeShell integration. Unknown messages fall through to the next middleware. */
export function createCodeShellRemoteCommands(
  options: CodeShellRemoteCommandsOptions,
): ChatMiddleware {
  return async ({ message, adapter, reply }, next) => {
    const command = parseGatewayIntent(message.text);
    if (command === "unsupported") {
      await next();
      return;
    }
    try {
      if (command === "open") {
        const opened = await options.desktop.open();
        const qr = supportsOutgoingAttachment(adapter, "image")
          ? await renderPairingQrAttachment(opened.pairingUrl)
          : undefined;
        await reply({
          text: [
            `公网隧道已开启：${opened.url}`,
            qr
              ? "配对入口 10 分钟内有效，请点击下方按钮或扫描二维码。"
              : "配对入口 10 分钟内有效，请点击下方按钮。",
            "打开后仍需输入桌面端已设置的访问口令。",
          ].join("\n"),
          button: { text: "打开手机遥控", url: opened.pairingUrl },
          ...(qr ? { attachments: [qr] } : {}),
        });
        return;
      }

      if (command === "close") {
        await options.desktop.close();
        await reply({ text: "公网隧道已关闭。" });
        return;
      }

      const status = await options.desktop.status();
      await reply({ text: formatStatus(status) });
    } catch (error) {
      if (error instanceof DesktopControlUnavailableError) {
        await reply({ text: `桌面端未在线：${error.message}` });
        return;
      }
      if (error instanceof DesktopControlOperationError) {
        await reply({ text: `操作失败：${error.message}` });
        return;
      }
      await reply({
        text: `操作失败：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  };
}

export type GatewayCommand = "open" | "close" | "status" | "unsupported";

export function parseGatewayCommand(text: string): GatewayCommand {
  const first = text.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  const command = first.replace(/@[a-z0-9_]+$/i, "");
  if (command === "/open") return "open";
  if (command === "/close") return "close";
  if (command === "/status") return "status";
  return "unsupported";
}

/**
 * Only explicit slash commands short-circuit here. Every natural-language
 * message — including "打开手机遥控" or "给我隧道地址" — flows to Mimi, whose
 * MobileRemote tool decides the intent; regex alias matching was removed on
 * purpose so intent understanding lives in one place (the model), not two.
 */
export function parseGatewayIntent(text: string): GatewayCommand {
  return parseGatewayCommand(text);
}

/** Final middleware: route ordinary text/media turns into the durable Mimi Pet session. */
export function createMimiPetChat(options: MimiPetChatOptions): ChatMiddleware {
  // DeliveryQueue retries the same platform message after adapter.send fails.
  // Cache the fully materialized reply (including attachment bytes) before the
  // first send so retrying cannot re-run Mimi or any already-executed host
  // action. Failed desktop/materialization work is evicted and remains retryable.
  const replies = new Map<string, MimiCachedReply>();
  const anonymousAccounts = new WeakMap<object, number>();
  let nextAnonymousAccount = 0;
  const configuredChannels = options.channels ?? [];
  const handle = async (
    { message, adapter, reply, replyBatch }: ChatContext,
    typingRequestId?: string,
  ) => {
    if (!message.text.trim() && !message.attachments?.length && !message.missingAttachments?.length)
      return;
    let account = adapter.accountId;
    if (!account) {
      let id = anonymousAccounts.get(adapter);
      if (id === undefined) anonymousAccounts.set(adapter, (id = ++nextAnonymousAccount));
      account = `anonymous:${id}`;
    } else {
      account = `account:${account}`;
    }
    const cacheKey = mimiReplyCacheKey(message, account);
    let cacheEntry: MimiCachedReply | undefined;
    let outgoing: OutgoingMessage[];
    try {
      if (!cacheKey) {
        outgoing = await buildMimiOutgoingReplies(
          options,
          message,
          channelCapabilities(adapter),
          configuredChannels,
          { adapter, typingRequestId },
        );
      } else {
        const cached = replies.get(cacheKey);
        if (cached) {
          // Refresh insertion order so active retries are not the first evicted.
          replies.delete(cacheKey);
          replies.set(cacheKey, cached);
          cacheEntry = cached;
          outgoing = await cached.outgoing;
        } else {
          const pending = buildMimiOutgoingReplies(
            options,
            message,
            channelCapabilities(adapter),
            configuredChannels,
            { adapter, typingRequestId },
          );
          const entry: MimiCachedReply = {
            outgoing: pending,
            nextSendIndex: 0,
          };
          replies.set(cacheKey, entry);
          cacheEntry = entry;
          while (replies.size > MIMI_REPLY_CACHE_MAX_ENTRIES) {
            const oldest = replies.keys().next().value;
            if (typeof oldest !== "string") break;
            replies.delete(oldest);
          }
          pending.catch(() => {
            if (replies.get(cacheKey) === entry) replies.delete(cacheKey);
          });
          outgoing = await pending;
        }
      }
    } catch (error) {
      if (error instanceof DesktopControlUnavailableError) {
        // Preserve accepted work on ambiguous disconnects. The durable inbox
        // retries with the same message identity and recovers the real reply.
        throw error;
      }
      if (error instanceof DesktopControlOperationError) {
        await reply({ text: `Mimi Pet 处理失败：${error.message}` });
        return;
      }
      await reply({
        text: `Mimi Pet 处理失败：${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    // Adapter failures must escape to DeliveryQueue. Catching them above would
    // turn a failed real reply into a successful generic error and lose it.
    const sendOutgoing = async () => {
      if (replyBatch) {
        const chunks = adapter.combinesTextAndAttachmentsAtomically
          ? outgoing
          : outgoing.flatMap(({ attachments, ...body }) => [
              ...(body.text || body.button ? [body] : []),
              ...(attachments ?? []).map((file) => ({ text: "", attachments: [file] })),
            ]);
        return replyBatch(chunks);
      }
      let index = cacheEntry?.nextSendIndex ?? 0;
      while (index < outgoing.length) {
        await reply(outgoing[index]!);
        index += 1;
        if (cacheEntry) cacheEntry.nextSendIndex = index;
      }
    };
    // Sharing model work alone is insufficient: overlapping deliveries can
    // both observe nextSendIndex=0 while the first platform send is in flight.
    // Share that send too, including its failure, then let a later queue retry
    // resume from the first unfinished chunk.
    const sendTask = cacheEntry ? (cacheEntry.sendTask ??= sendOutgoing()) : sendOutgoing();
    try {
      await sendTask;
      // DeliveryQueue now owns a durable completed-message dedupe record.
      // Keep memory proportional to failed/in-flight sends, not successful chat.
      if (cacheKey && cacheEntry && replies.get(cacheKey) === cacheEntry) {
        replies.delete(cacheKey);
      }
    } finally {
      if (cacheEntry?.sendTask === sendTask) cacheEntry.sendTask = undefined;
    }
  };
  return async (context) => {
    const request = options.typing?.register(context.adapter, context.message);
    try {
      await handle(context, request?.id);
    } finally {
      request?.finish();
    }
  };
}

async function buildMimiOutgoingReplies(
  options: MimiPetChatOptions,
  inbound: ChannelMessage,
  capabilities: ChannelCapabilities,
  configuredChannels: readonly ChannelAdapter[],
  { adapter, typingRequestId }: { adapter: ChannelAdapter; typingRequestId?: string },
): Promise<OutgoingMessage[]> {
  const message = limitChatAttachments(inbound);
  const attachments = await materializeChatAttachments(message.attachments);
  if (options.authorize && !options.authorize(inbound, adapter)) return [];
  const { accountId } = adapter;
  const result = await options.desktop.petChat({
    message: textWithMissingAttachments(message),
    ...(typingRequestId && { typingRequestId }),
    ...(attachments.length > 0 ? { attachments } : {}),
    origin: {
      channel: message.channel,
      ...(accountId && { accountId }),
      ...(message.threadId && { threadId: message.threadId }),
      target: message.target,
      senderId: message.senderId,
      isDirectMessage: message.isDirectMessage === true,
      ...(message.messageId ? { messageId: message.messageId } : {}),
      capabilities: wireChannelCapabilities(capabilities),
      channels: gatewayChannelCatalog(message.channel, capabilities, configuredChannels),
    },
  });
  const notice = missingAttachmentsNotice(message.missingAttachments);
  if (result.suppressReply && !notice) return [];
  const replyText = result.suppressReply
    ? undefined
    : result.text || "Mimi Pet 已处理，但没有返回文字内容。";
  const body = formatOutgoingMessage(
    { text: [replyText, notice].filter(Boolean).join("\n\n") },
    channelMessageFormat(message.channel, capabilities),
  );
  const outgoing = splitNotificationTextForChannel(body.text, message.channel, capabilities).map(
    (text) => ({ ...body, text }),
  );
  const last = outgoing.at(-1)!;
  const button = normalizePetReplyButton(result.button);
  if (button) last.button = button;
  if (result.attachments?.length && capabilities.outbound.attachments.length > 0) {
    try {
      const supported = result.attachments.filter((attachment) =>
        capabilities.outbound.attachments.includes(attachment.kind),
      );
      const materialized = await materializeOutgoingAttachments(supported);
      if (materialized.length > 0) last.attachments = materialized;
    } catch {
      // A stale or invalid host file must not drop Mimi's text reply.
    }
  }
  return outgoing;
}

function gatewayChannelCatalog(
  currentChannel: string,
  currentCapabilities: ChannelCapabilities,
  adapters: readonly ChannelAdapter[],
): Array<{ channel: string; capabilities: ChannelCapabilities }> {
  const channels = new Map<string, ChannelCapabilities>();
  for (const adapter of adapters) {
    if (!channels.has(adapter.channel)) {
      channels.set(adapter.channel, channelCapabilities(adapter));
    }
  }
  if (!channels.has(currentChannel) && channels.size >= 32) {
    channels.delete([...channels.keys()].at(-1)!);
  }
  // The exact adapter that admitted this message is authoritative when several
  // accounts or compatibility adapters share one channel name.
  channels.set(currentChannel, currentCapabilities);
  return [...channels].slice(0, 32).map(([channel, declared]) => ({
    channel,
    capabilities: wireChannelCapabilities(declared),
  }));
}

/**
 * Capabilities as sent to Desktop/Mimi. Host-side send mechanics such as
 * `idempotentSend` stay off the wire: Mimi never needs them, and an older
 * Desktop whose strict validator predates a key would reject the whole catalog.
 */
export function wireChannelCapabilities(capabilities: ChannelCapabilities): ChannelCapabilities {
  // Older peers accept additive boolean flags, but reject unknown string-valued fields.
  const { idempotentSend: _hostOnly, textFormat, ...outbound } = capabilities.outbound;
  return {
    ...capabilities,
    outbound: { ...outbound, ...(textFormat === "plain" && { plainText: true }) },
  };
}

function normalizePetReplyButton(value: unknown): OutgoingMessage["button"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => key !== "text" && key !== "url") ||
    typeof record.text !== "string" ||
    !record.text.trim() ||
    record.text.length > 80 ||
    /[\u0000-\u001f\u007f]/u.test(record.text) ||
    typeof record.url !== "string" ||
    record.url.length > 2_048 ||
    record.url !== record.url.trim()
  ) {
    return undefined;
  }
  try {
    const url = new URL(record.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  } catch {
    return undefined;
  }
  return { text: record.text.trim(), url: record.url };
}

function mimiReplyCacheKey(message: ChannelMessage, account: string): string | undefined {
  if (!message.messageId) return undefined;
  return JSON.stringify([
    account,
    message.channel,
    message.target,
    message.senderId,
    message.threadId ?? null,
    message.messageId,
  ]);
}

/** Render the one-time pairing URL as a PNG QR code; failures degrade to text+button. */
async function renderPairingQrAttachment(
  pairingUrl: string,
): Promise<OutgoingAttachment | undefined> {
  try {
    const { default: QRCode } = await import("qrcode");
    const data = await QRCode.toBuffer(pairingUrl, { type: "png", width: 512, margin: 2 });
    return { kind: "image", name: "pairing-qr.png", mimeType: "image/png", data };
  } catch {
    return undefined;
  }
}

function formatStatus(status: Awaited<ReturnType<DesktopControlClient["status"]>>): string {
  const tunnel = status.tunnelConnected
    ? "已连接"
    : status.tunnelRunning
      ? "连接中/异常"
      : "未运行";
  return [
    "桌面端：在线",
    `手机服务：${status.running ? "运行中" : "未运行"}`,
    `公网隧道：${tunnel}`,
    `访问口令：${status.passcodeSet ? "已设置" : "未设置"}`,
    `在线设备：${status.onlineDeviceCount}`,
    ...(status.url ? [`当前地址：${status.url}`] : []),
  ].join("\n");
}
