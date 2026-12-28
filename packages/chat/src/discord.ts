import { CHANNEL_MESSAGE_FORMATS, formatOutgoingMessage } from "./message-format.js";
import type { ChannelRunLifecycle } from "./channel.js";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type ChatInputCommandInteraction,
  type Interaction,
  type Message,
} from "discord.js";
import type {
  ChannelAdapter,
  ChannelMessageHandler,
  ChatCommandDefinition,
  OutgoingMessage,
} from "./channel.js";
import { BUILTIN_CHANNEL_CAPABILITIES } from "./channel.js";
import { retryPushInbox, dispatchSafely, waitForAbort } from "./lifecycle.js";
import { mediaKind, outgoingAttachments, remoteAttachment } from "./media.js";

export interface DiscordAdapterConfig {
  botToken: string;
}

export interface DiscordAdapterOptions {
  commands?: readonly ChatCommandDefinition[];
  fetch?: typeof fetch;
}

export class DiscordAdapter implements ChannelAdapter {
  readonly channel = "discord";
  readonly capabilities = BUILTIN_CHANNEL_CAPABILITIES.discord;
  readonly combinesTextAndAttachmentsAtomically = true;
  private readonly client: Client;
  private readonly interactionContext = new AsyncLocalStorage<{
    interaction: ChatInputCommandInteraction;
    replied: boolean;
  }>();
  private readonly commands: readonly ChatCommandDefinition[];
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly config: DiscordAdapterConfig,
    options: DiscordAdapterOptions = {},
  ) {
    this.commands = options.commands ?? [];
    this.fetchFn = options.fetch ?? fetch;
    this.client = new Client({
      // An interrupted request or 5xx can follow a committed message.
      // Discord REST applies its retry policy to POST as well as GET.
      rest: { retries: 0 },
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel],
    });
  }

  async run(
    handler: ChannelMessageHandler,
    signal: AbortSignal,
    lifecycle?: ChannelRunLifecycle,
  ): Promise<void> {
    handler = retryPushInbox(handler, signal, lifecycle);
    const onMessage = (message: Message) => {
      if (message.author.bot || (!message.content && message.attachments.size === 0)) return;
      const attachments = message.attachments.map((attachment) =>
        remoteAttachment({
          id: attachment.id,
          kind: mediaKind(attachment.contentType ?? undefined, attachment.name),
          name: attachment.name,
          mimeType: attachment.contentType ?? undefined,
          size: attachment.size,
          url: attachment.url,
          fetch: this.fetchFn,
        }),
      );
      void dispatchSafely(handler, {
        channel: this.channel,
        target: message.channelId,
        senderId: message.author.id,
        isDirectMessage: message.channel.type === ChannelType.DM,
        text: message.content,
        messageId: message.id,
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    };
    const onInteraction = (interaction: Interaction) => {
      if (!interaction.isChatInputCommand() || !interaction.channelId) return;
      if (!this.commands.some(({ name }) => name === interaction.commandName)) return;
      void this.handleInteraction(interaction, handler).catch((error) =>
        lifecycle?.unavailable(error),
      );
    };
    this.client.on(Events.MessageCreate, onMessage);
    this.client.on(Events.InteractionCreate, onInteraction);
    const onReady = () => lifecycle?.ready();
    const onUnavailable = () => lifecycle?.unavailable();
    this.client.on(Events.ClientReady, onReady);
    this.client.on(Events.ShardDisconnect, onUnavailable);
    this.client.on(Events.ShardResume, onReady);
    try {
      await this.client.login(this.config.botToken);
      if (this.commands.length > 0) await this.registerCommands();
      if (this.client.isReady()) lifecycle?.ready();
      await waitForAbort(signal);
    } finally {
      this.client.off(Events.ClientReady, onReady);
      this.client.off(Events.ShardDisconnect, onUnavailable);
      this.client.off(Events.ShardResume, onReady);
      this.client.off(Events.MessageCreate, onMessage);
      this.client.off(Events.InteractionCreate, onInteraction);
      this.client.destroy();
    }
  }

  async send(target: string, source: OutgoingMessage): Promise<void> {
    const message = formatOutgoingMessage(source, CHANNEL_MESSAGE_FORMATS[this.channel]);
    const payload = toDiscordPayload(message);
    const interactionState = this.interactionContext.getStore();
    if (interactionState?.interaction.channelId === target) {
      interactionState.replied = true;
      await interactionState.interaction.editReply(payload);
      return;
    }
    const channel = await this.client.channels.fetch(target);
    if (!channel || channel.type === ChannelType.GuildCategory || !channel.isSendable()) {
      throw new Error(`Discord channel ${target} 不支持发送消息`);
    }
    await channel.send(payload);
  }

  private async handleInteraction(
    interaction: ChatInputCommandInteraction,
    handler: ChannelMessageHandler,
  ): Promise<void> {
    const target = interaction.channelId;
    await interaction.deferReply({ ephemeral: interaction.inGuild() });
    const state = { interaction, replied: false };
    const saved = await this.interactionContext.run(state, () =>
      dispatchSafely(handler, {
        channel: this.channel,
        target,
        senderId: interaction.user.id,
        isDirectMessage: interaction.channel?.type === ChannelType.DM,
        text: `/${interaction.commandName}`,
        messageId: interaction.id,
      }),
    );
    if (!saved) {
      await interaction.editReply("消息未保存，请重试。Message not saved. Please try again.");
      return;
    }
    if (!state.replied) await interaction.deleteReply().catch(() => undefined);
  }

  private async registerCommands(): Promise<void> {
    const commands = this.client.application?.commands;
    if (!commands) throw new Error("Discord application command manager 不可用");
    const existing = await commands.fetch();
    for (const command of this.commands) {
      if (!existing.some(({ name }) => name === command.name)) await commands.create(command);
    }
  }
}

function toDiscordPayload(message: OutgoingMessage): {
  content: string;
  components?: Array<ActionRowBuilder<ButtonBuilder>>;
  files?: Array<{ attachment: Buffer; name: string }>;
} {
  const attachments = outgoingAttachments(
    message,
    BUILTIN_CHANNEL_CAPABILITIES.discord.outbound.attachments,
  );
  return {
    content: message.text,
    ...(attachments.length > 0
      ? {
          files: attachments.map((attachment) => ({
            attachment: Buffer.from(attachment.data),
            name: attachment.name,
          })),
        }
      : {}),
    ...(message.button
      ? {
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder()
                .setStyle(ButtonStyle.Link)
                .setLabel(message.button.text)
                .setURL(message.button.url),
            ),
          ],
        }
      : {}),
  };
}
