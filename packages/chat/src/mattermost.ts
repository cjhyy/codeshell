import {
  CHANNEL_MESSAGE_FORMATS,
  formatOutgoingMessage,
  textWithButton,
} from "./message-format.js";
import type { ChannelRunLifecycle } from "./channel.js";
import WebSocket, { type RawData } from "ws";
import type { ChannelAdapter, ChannelMessageHandler, OutgoingMessage } from "./channel.js";
import { BUILTIN_CHANNEL_CAPABILITIES } from "./channel.js";
import { retryPushInbox, dispatchSafely } from "./lifecycle.js";
import { mediaKind, outgoingAttachments, remoteAttachment, safeAttachmentName } from "./media.js";

export interface MattermostAdapterConfig {
  serverUrl: string;
  botToken: string;
  botUserId?: string;
}

interface MattermostEvent {
  event?: string;
  data?: {
    channel_type?: string;
    post?: string | MattermostPost;
    error?: { message?: string };
  };
}

interface MattermostPost {
  id?: string;
  channel_id?: string;
  user_id?: string;
  message?: string;
  file_ids?: string[];
  metadata?: { files?: MattermostFileInfo[] };
}

interface MattermostFileInfo {
  id?: string;
  name?: string;
  mime_type?: string;
  size?: number;
}

export class MattermostAdapter implements ChannelAdapter {
  readonly channel = "mattermost";
  readonly capabilities = BUILTIN_CHANNEL_CAPABILITIES.mattermost;
  readonly combinesTextAndAttachmentsAtomically = true;

  constructor(
    private readonly config: MattermostAdapterConfig,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async run(
    handler: ChannelMessageHandler,
    signal: AbortSignal,
    lifecycle?: ChannelRunLifecycle,
  ): Promise<void> {
    handler = retryPushInbox(handler, signal, lifecycle);
    let retryMs = 1_000;
    while (!signal.aborted) {
      try {
        await this.connect(handler, signal, lifecycle);
        lifecycle?.unavailable();
        retryMs = 1_000;
      } catch (error) {
        if (signal.aborted) return;
        lifecycle?.unavailable(error);
        await abortableDelay(retryMs, signal);
        retryMs = Math.min(retryMs * 2, 30_000);
      }
    }
  }

  async send(target: string, source: OutgoingMessage): Promise<void> {
    const message = formatOutgoingMessage(source, CHANNEL_MESSAGE_FORMATS[this.channel]);
    const attachments = outgoingAttachments(message, this.capabilities.outbound.attachments);
    const fileIds: string[] = [];
    for (const attachment of attachments) {
      const form = new FormData();
      form.set("channel_id", target);
      form.set(
        "files",
        new Blob([new Uint8Array(attachment.data)], { type: attachment.mimeType }),
        safeAttachmentName(attachment.name),
      );
      const upload = await this.fetchFn(`${this.config.serverUrl}/api/v4/files`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.config.botToken}` },
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
      const uploadBody = (await upload.json().catch(() => ({}))) as {
        file_infos?: Array<{ id?: string }>;
        message?: string;
      };
      const id = uploadBody.file_infos?.[0]?.id;
      if (!upload.ok || !id) {
        throw new Error(uploadBody.message ?? `Mattermost 附件上传失败（HTTP ${upload.status}）`);
      }
      fileIds.push(id);
    }
    const response = await this.fetchFn(`${this.config.serverUrl}/api/v4/posts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.config.botToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel_id: target,
        message: textWithButton(message, CHANNEL_MESSAGE_FORMATS.mattermost),
        ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { message?: string };
      throw new Error(body.message ?? `Mattermost 发送失败（HTTP ${response.status}）`);
    }
  }

  private connect(
    handler: ChannelMessageHandler,
    signal: AbortSignal,
    lifecycle?: ChannelRunLifecycle,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(toWebSocketUrl(this.config.serverUrl));
      let opened = false;
      const abort = () => socket.close();
      signal.addEventListener("abort", abort, { once: true });
      socket.once("open", () => {
        opened = true;
        socket.send(
          JSON.stringify({
            seq: 1,
            action: "authentication_challenge",
            data: { token: this.config.botToken },
          }),
        );
      });
      socket.on("message", (raw) => this.onMessage(raw, handler, socket, lifecycle));
      socket.once("error", (error) => {
        if (!opened) reject(error);
      });
      socket.once("close", () => {
        signal.removeEventListener("abort", abort);
        resolve();
      });
    });
  }

  private onMessage(
    raw: RawData,
    handler: ChannelMessageHandler,
    socket: WebSocket,
    lifecycle?: ChannelRunLifecycle,
  ): void {
    let event: MattermostEvent;
    try {
      event = JSON.parse(raw.toString()) as MattermostEvent;
    } catch {
      return;
    }
    if (event.data?.error?.message) {
      socket.close(1008, "authentication failed");
      return;
    }
    if (event.event === "hello") lifecycle?.ready();
    if (event.event !== "posted" || !event.data?.post) return;
    let post: MattermostPost;
    try {
      post =
        typeof event.data.post === "string"
          ? (JSON.parse(event.data.post) as MattermostPost)
          : event.data.post;
    } catch {
      return;
    }
    if (
      !post.channel_id ||
      !post.user_id ||
      (!post.message && !post.file_ids?.length && !post.metadata?.files?.length) ||
      post.user_id === this.config.botUserId
    ) {
      return;
    }
    const infos = post.metadata?.files ?? [];
    const infoById = new Map(infos.flatMap((info) => (info.id ? [[info.id, info] as const] : [])));
    const attachmentIds = post.file_ids?.length
      ? post.file_ids
      : infos.flatMap((info) => (info.id ? [info.id] : []));
    const attachments = attachmentIds.map((id) => {
      const info = infoById.get(id);
      return remoteAttachment({
        id,
        kind: mediaKind(info?.mime_type, info?.name),
        name: info?.name ?? `mattermost-${id}`,
        mimeType: info?.mime_type,
        size: info?.size,
        url: `${this.config.serverUrl}/api/v4/files/${encodeURIComponent(id)}`,
        headers: { authorization: `Bearer ${this.config.botToken}` },
        fetch: this.fetchFn,
        allowPrivateNetwork: true,
      });
    });
    void dispatchSafely(handler, {
      channel: this.channel,
      target: post.channel_id,
      senderId: post.user_id,
      isDirectMessage: event.data.channel_type === "D",
      text: post.message ?? "",
      ...(post.id ? { messageId: post.id } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    });
  }
}

function toWebSocketUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `${url.pathname.replace(/\/$/, "")}/api/v4/websocket`;
  return url.toString();
}

async function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
  });
}
