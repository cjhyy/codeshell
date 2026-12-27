import { CHANNEL_MESSAGE_FORMATS, formatOutgoingMessage, textWithButton } from "./message-format.js";
import type { ChannelRunLifecycle } from "./channel.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  PUBLIC,
  stripMentionsText,
  type ConversationReference,
  type IMessageActivity,
} from "@microsoft/teams.api";
import { App } from "@microsoft/teams.apps";
import type { ChannelMessageHandler, OutgoingMessage, WebhookChannelAdapter } from "./channel.js";
import { BUILTIN_CHANNEL_CAPABILITIES } from "./channel.js";
import { waitForAbort } from "./lifecycle.js";
import { mediaKind, outgoingAttachments, remoteAttachment, safeAttachmentName } from "./media.js";
import { keepDamagedCopy } from "./owner-file.js";
import { readRequestBody, sendResponse } from "./webhook.js";

export interface TeamsAdapterConfig {
  appId: string;
  appPassword: string;
  appType?: string;
  tenantId?: string;
  statePath?: string;
}

const MAX_TEAMS_STATE_BYTES = 4 * 1024 * 1024;
const MAX_TEAMS_REFERENCES = 1_000;
const MAX_TEAMS_REFERENCE_BYTES = 64 * 1024;

export class TeamsAdapter implements WebhookChannelAdapter {
  readonly channel = "teams";
  readonly capabilities = BUILTIN_CHANNEL_CAPABILITIES.teams;
  readonly combinesTextAndAttachmentsAtomically = true;
  readonly webhookPath = "/webhooks/teams";
  private readonly app: App;
  private initialization?: Promise<void>;
  private readonly turn = new AsyncLocalStorage<{
    handler: ChannelMessageHandler;
    reference?: ConversationReference;
  }>();
  private readonly references = new Map<string, ConversationReference>();
  /** Saved rows this version cannot use. Kept by every write. */
  private unread: Record<string, unknown> = {};
  /** Whether the saved list has been read. Nothing may be written over it before that. */
  private loaded = false;
  private damaged = false;
  private readonly statePath?: string;

  constructor(config: TeamsAdapterConfig) {
    this.statePath = config.statePath;
    const appId = config.appId.trim();
    const mode = (config.appType ?? "MultiTenant").toLowerCase();
    const managed = mode === "userassignedmsi";
    if (!managed && mode !== "multitenant" && mode !== "singletenant") {
      throw new Error("Unsupported Teams app type");
    }
    if (!appId || (!managed && !config.appPassword?.trim())) {
      throw new Error("Teams requires an explicit app identity");
    }
    const tenantId = mode === "multitenant" ? PUBLIC.loginTenant : config.tenantId?.trim();
    if (!tenantId) throw new Error("Teams requires a tenant ID for this app type");
    this.app = new App({
      clientId: appId,
      clientSecret: managed ? "" : config.appPassword,
      managedIdentityClientId: managed ? appId : undefined,
      tenantId,
      cloud: PUBLIC,
      serviceUrl: "https://smba.trafficmanager.net/teams",
      messagingEndpoint: this.webhookPath,
      skipAuth: false,
    });
    if (this.app.credentials?.clientId !== appId) throw new Error("Teams identity unavailable");
    // The SDK invokes this callback only after checking the Bot Framework service token.
    this.app.server.onRequest = async ({ body }) => {
      if (body.type === "message") await this.receive(body as IMessageActivity);
      return { status: 200 };
    };
    try {
      this.loadReferences();
    } catch (error) {
      logState("could not be read", error);
    }
  }

  async run(
    _handler: ChannelMessageHandler,
    signal: AbortSignal,
    lifecycle?: ChannelRunLifecycle,
  ): Promise<void> {
    await (this.initialization ??= this.app.initialize());
    lifecycle?.ready();
    return waitForAbort(signal);
  }

  async handleWebhook(
    request: IncomingMessage,
    response: ServerResponse,
    handler: ChannelMessageHandler,
    maxBodyBytes: number,
  ): Promise<void> {
    if (request.method !== "POST") {
      sendResponse(response, 405, "Method not allowed");
      return;
    }
    const raw = await readRequestBody(request, maxBodyBytes);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    } catch {
      sendResponse(response, 400, "Invalid JSON");
      return;
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendResponse(response, 400, "Invalid activity");
      return;
    }
    await (this.initialization ??= this.app.initialize());
    const { status, body: result } = await this.turn.run({ handler }, () =>
      this.app.server.handleRequest({
        headers: { authorization: request.headers.authorization ?? "" },
        body,
      }),
    );
    sendResponse(
      response,
      status,
      result === undefined ? "" : JSON.stringify(result),
      "application/json",
    );
  }

  private async receive(activity: IMessageActivity): Promise<void> {
    const turn = this.turn.getStore();
    if (!turn) throw new Error("Teams activity received outside a webhook request");
    const target = activity.conversation?.id;
    const senderId = activity.from?.id;
    if (!target || !senderId || !activity.recipient?.id || !activity.serviceUrl) return;
    const reference: ConversationReference = {
      channelId: activity.channelId,
      serviceUrl: activity.serviceUrl,
      activityId: activity.id,
      conversation: activity.conversation,
      user: activity.from,
      bot: activity.recipient,
      locale: activity.locale,
    };
    if (!validTeamsConversationReference(target, reference)) return;
    const text =
      stripMentionsText(activity, { accountId: activity.recipient.id }) || activity.text || "";
    const attachments = (activity.attachments ?? []).flatMap((attachment, index) => {
      const contentType = attachment.contentType?.toLowerCase() ?? "";
      if (
        contentType.startsWith("application/vnd.microsoft.card.") ||
        contentType === "text/html"
      ) {
        return [];
      }
      const downloadInfo =
        contentType === "application/vnd.microsoft.teams.file.download.info" &&
        attachment.content &&
        typeof attachment.content === "object"
          ? (attachment.content as {
              downloadUrl?: string;
              fileType?: string;
              uniqueId?: string;
            })
          : undefined;
      const url = downloadInfo?.downloadUrl ?? attachment.contentUrl;
      if (!url) return [];
      const mimeType =
        downloadInfo?.fileType && downloadInfo.fileType.includes("/")
          ? downloadInfo.fileType
          : contentType === "application/vnd.microsoft.teams.file.download.info"
            ? undefined
            : attachment.contentType;
      const id = downloadInfo?.uniqueId ?? `${activity.id ?? target}:${index}`;
      return [
        remoteAttachment({
          id,
          kind: mediaKind(mimeType, attachment.name),
          name: safeAttachmentName(attachment.name, `teams-${id}`),
          mimeType,
          url,
        }),
      ];
    });
    if (!text && attachments.length === 0) return;
    turn.reference = reference;
    this.references.set(target, reference);
    try {
      this.saveReferences();
    } catch (error) {
      // The message is handled all the same, and the next one saves again.
      logState("could not be saved", error);
    }
    await turn.handler({
      channel: this.channel,
      target,
      senderId,
      isDirectMessage: activity.conversation.conversationType === "personal",
      text,
      ...(activity.id ? { messageId: activity.id } : {}),
      ...(attachments.length ? { attachments } : {}),
    });
  }

  async send(target: string, source: OutgoingMessage): Promise<void> {
    const message = formatOutgoingMessage(source, CHANNEL_MESSAGE_FORMATS[this.channel]);
    const text = textWithButton(message, CHANNEL_MESSAGE_FORMATS.teams);
    const outgoing = outgoingAttachments(message, this.capabilities.outbound.attachments);
    const maximum = this.capabilities.outbound.maxAttachmentBytes ?? 1024 * 1024;
    if (outgoing.some((attachment) => attachment.data.byteLength > maximum)) {
      throw new Error(`Teams 内联图片不能超过 ${maximum} 字节`);
    }
    const attachments = outgoing.map((attachment) => ({
      contentType: attachment.mimeType,
      contentUrl: `data:${attachment.mimeType};base64,${Buffer.from(attachment.data).toString("base64")}`,
      name: safeAttachmentName(attachment.name),
    }));
    const live = this.turn.getStore()?.reference;
    if (live?.conversation.id !== target && !this.references.has(target)) this.loadReferences();
    const reference = live?.conversation.id === target ? live : this.references.get(target);
    if (!reference) throw new Error(`Teams 会话 ${target} 尚无 conversation reference`);
    const replyToId = reference.activityId;
    const activities = `${reference.serviceUrl.replace(/\/+$/, "")}/v3/conversations/${encodeURIComponent(target)}/activities`;
    await this.app.api.http.post(
      replyToId ? `${activities}/${encodeURIComponent(replyToId)}` : activities,
      {
        type: "message",
        channelId: reference.channelId,
        serviceUrl: reference.serviceUrl,
        from: reference.bot,
        recipient: reference.user,
        conversation: reference.conversation,
        locale: reference.locale,
        replyToId,
        text,
        ...(attachments.length ? { attachments } : {}),
      },
    );
  }

  /** Throws while the saved list is there but cannot be read, so that no write replaces it. */
  private loadReferences(): void {
    if (!this.statePath || this.loaded) return;
    const raw = readTeamsState(this.statePath);
    let rows: unknown;
    try {
      rows = raw === undefined ? {} : JSON.parse(raw);
    } catch {
      // Damaged, like any other content that is not a list of conversations.
    }
    this.damaged = !rows || typeof rows !== "object" || Array.isArray(rows);
    if (this.damaged) {
      logState("start over", `${this.statePath} is damaged; a copy is kept when it is replaced`);
      rows = {};
    }
    const seen = [...this.references];
    for (const [target, reference] of Object.entries(rows as Record<string, unknown>)) {
      if (validTeamsConversationReference(target, reference)) {
        this.references.set(target, reference);
      } else this.unread[target] = reference;
    }
    // What arrived since the start is newer than what was saved.
    for (const [target, reference] of seen) {
      this.references.delete(target);
      this.references.set(target, reference);
    }
    this.loaded = true;
  }

  private saveReferences(): void {
    if (!this.statePath) return;
    this.loadReferences();
    const entries = [...this.references.entries()]
      .filter(([target, reference]) => validTeamsConversationReference(target, reference))
      .slice(-MAX_TEAMS_REFERENCES);
    const serialized = `${JSON.stringify({ ...this.unread, ...Object.fromEntries(entries) })}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_TEAMS_STATE_BYTES) {
      throw new Error("Teams conversation state is too large");
    }
    const parent = dirname(this.statePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const parentInfo = lstatSync(parent);
    if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
      throw new Error("Teams conversation state parent must be a real directory");
    }
    try {
      const targetInfo = lstatSync(this.statePath);
      if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
        throw new Error("Teams conversation state must be a regular file");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const temporary = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, serialized, { encoding: "utf-8", mode: 0o600, flag: "wx" });
      if (this.damaged) keepDamagedCopy(this.statePath);
      renameSync(temporary, this.statePath);
      this.damaged = false;
      if (process.platform !== "win32") chmodSync(this.statePath, 0o600);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

function logState(outcome: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[chat] Teams conversations ${outcome}: ${detail}`);
}

/** The saved list, or undefined when there is none. */
function readTeamsState(statePath: string): string | undefined {
  let fd: number | undefined;
  try {
    const entry = lstatSync(statePath);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(`Teams conversation state must be a regular file: ${statePath}`);
    }
    fd = openSync(statePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_TEAMS_STATE_BYTES) {
      throw new Error(`Teams conversation state is too large: ${statePath}`);
    }
    return readFileSync(fd, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function validTeamsConversationReference(
  target: string,
  value: unknown,
): value is ConversationReference {
  if (!target || target.length > 4_096 || /[\0\r\n]/u.test(target)) return false;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_TEAMS_REFERENCE_BYTES) return false;
  const reference = value as Record<string, unknown>;
  if (reference.channelId !== "msteams" || typeof reference.serviceUrl !== "string") return false;
  if (reference.serviceUrl.length > 2_048) return false;
  try {
    const url = new URL(reference.serviceUrl);
    if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return false;
    if (url.hostname === "localhost" || url.hostname.endsWith(".localhost")) return false;
    if (
      /^(?:127\.|0\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(url.hostname)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  const conversation = reference.conversation;
  return (
    Boolean(conversation) &&
    typeof conversation === "object" &&
    !Array.isArray(conversation) &&
    (conversation as Record<string, unknown>).id === target
  );
}
