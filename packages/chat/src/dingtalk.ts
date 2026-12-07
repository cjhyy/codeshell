import { CHANNEL_MESSAGE_FORMATS, formatOutgoingMessage } from "./message-format.js";
import type { ChannelRunLifecycle } from "./channel.js";
import { DWClient, TOPIC_ROBOT, type RobotTextMessage } from "dingtalk-stream";
import type {
  ChannelAdapter,
  ChannelMessage,
  ChannelMessageHandler,
  OutgoingMessage,
} from "./channel.js";
import { BUILTIN_CHANNEL_CAPABILITIES } from "./channel.js";
import { dispatchSafely, waitForAbort } from "./lifecycle.js";

export interface DingTalkAdapterConfig {
  clientId: string;
  clientSecret: string;
  onConnected?: () => void;
}

type DingTalkTextMessage = RobotTextMessage & {
  conversationTitle?: unknown;
};

/** Parse one Stream frame without exposing the SDK client, useful for discovery and tests. */
export function parseDingTalkTextMessage(
  data: string,
  messageId?: string,
): ChannelMessage | undefined {
  let message: DingTalkTextMessage;
  try {
    message = JSON.parse(data) as DingTalkTextMessage;
  } catch {
    return undefined;
  }
  if (message.msgtype !== "text" || !message.text?.content || !message.conversationId) {
    return undefined;
  }
  return {
    channel: "dingtalk",
    target: message.conversationId,
    senderId: message.senderStaffId || message.senderId,
    isDirectMessage: message.conversationType === "1",
    text: message.text.content,
    ...(messageId ? { messageId } : {}),
    metadata: {
      ...(typeof message.conversationTitle === "string" && message.conversationTitle.trim()
        ? { conversationTitle: message.conversationTitle.trim() }
        : {}),
      ...(typeof message.conversationType === "string"
        ? { conversationType: message.conversationType }
        : {}),
      ...(typeof message.senderNick === "string" && message.senderNick.trim()
        ? { senderName: message.senderNick.trim() }
        : {}),
    },
  };
}

export class DingTalkAdapter implements ChannelAdapter {
  readonly channel = "dingtalk";
  readonly capabilities = BUILTIN_CHANNEL_CAPABILITIES.dingtalk;
  private readonly client: DWClient;
  private readonly onConnected?: () => void;
  private readonly responseUrls = new Map<string, string>();

  constructor(
    config: DingTalkAdapterConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {
    this.client = new DWClient({ clientId: config.clientId, clientSecret: config.clientSecret });
    this.onConnected = config.onConnected;
  }

  async run(
    handler: ChannelMessageHandler,
    signal: AbortSignal,
    lifecycle?: ChannelRunLifecycle,
  ): Promise<void> {
    this.client.registerCallbackListener(TOPIC_ROBOT, async (frame) => {
      const incoming = parseDingTalkTextMessage(frame.data, frame.headers.messageId);
      if (!incoming) return;
      const message = JSON.parse(frame.data) as RobotTextMessage;
      this.responseUrls.set(incoming.target, message.sessionWebhook);
      const accepted = await dispatchSafely(handler, incoming);
      // Robot frames are CALLBACKs. The SDK sends a 200 for any callback
      // response, including a body that says LATER (an EVENT-only status).
      if (accepted)
        this.client.socketCallBackResponse(frame.headers.messageId, { status: "SUCCESS" });
    });
    try {
      await this.client.connect();
      lifecycle?.ready();
      this.onConnected?.();
      await waitForAbort(signal);
    } finally {
      this.client.disconnect();
    }
  }

  async send(target: string, source: OutgoingMessage): Promise<void> {
    const message = formatOutgoingMessage(source, CHANNEL_MESSAGE_FORMATS[this.channel]);
    const responseUrl = this.responseUrls.get(target);
    if (!responseUrl) throw new Error(`钉钉会话 ${target} 没有可用的临时回复地址`);
    const body = message.button
      ? {
          msgtype: "actionCard",
          actionCard: {
            title: message.title ?? "Chat message",
            text: message.text,
            singleTitle: message.button.text,
            singleURL: message.button.url,
          },
        }
      : { msgtype: "text", text: { content: message.text } };
    const response = await this.fetchFn(responseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`钉钉回复失败（HTTP ${response.status}）`);
  }
}
