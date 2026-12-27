import { bindInboxAccount } from "./inbox-account.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  BUILTIN_CHANNEL_CAPABILITIES,
  isWebhookChannelAdapter,
  type ChannelAdapter,
  type ChannelCapabilities,
  type ChannelMessageHandler,
  type ChannelRunLifecycle,
  type ChannelSendOptions,
  type ChatCommandDefinition,
  type OutgoingMessage,
  type WebhookChannelAdapter,
} from "./channel.js";
import type { ConfiguredChannel } from "./config.js";

type ChannelName = ConfiguredChannel["channel"];

export type ChannelAdapterModuleLoader = (channel: ChannelName) => Promise<unknown>;

export interface ChannelAdapterFactoryOptions {
  discordCommands?: readonly ChatCommandDefinition[];
  /**
   * Advanced module-resolution seam for custom hosts and tests. The default
   * loader dynamically imports only the selected channel module.
   */
  moduleLoader?: ChannelAdapterModuleLoader;
}

const WEBHOOK_PATHS: Partial<Record<ChannelName, string>> = {
  line: "/webhooks/line",
  whatsapp: "/webhooks/whatsapp",
  teams: "/webhooks/teams",
};

const ADAPTER_DEPENDENCY_HINTS: Partial<Record<ChannelName, string>> = {
  discord: "discord.js",
  slack: "@slack/socket-mode and @slack/web-api",
  lark: "@larksuiteoapi/node-sdk",
  dingtalk: "dingtalk-stream",
  wecom: "@wecom/aibot-node-sdk",
  mattermost: "ws",
  teams: "@microsoft/teams.apps and @microsoft/teams.api",
};

export class ChannelAdapterLoadError extends Error {
  readonly code = "CHAT_ADAPTER_LOAD_FAILED";

  constructor(
    readonly channel: ChannelName,
    cause: unknown,
  ) {
    const dependency = ADAPTER_DEPENDENCY_HINTS[channel];
    const recovery = dependency
      ? `The default @cjhyy/code-shell-chat installation includes ${dependency}; reinstall the package or add the missing dependency.`
      : "Reinstall @cjhyy/code-shell-chat if its adapter files are incomplete.";
    const detail =
      cause instanceof Error && cause.message.trim() ? ` Cause: ${cause.message.trim()}` : "";
    super(`Failed to load chat adapter "${channel}". ${recovery}${detail}`, { cause });
    this.name = "ChannelAdapterLoadError";
  }
}

/**
 * Load and construct exactly one configured adapter. Desktop and other host applications
 * should prefer this entry so constructor/configuration failures happen during
 * startup instead of on the first message.
 */
export async function createChannelAdapterAsync(
  config: ConfiguredChannel,
  options: ChannelAdapterFactoryOptions = {},
): Promise<ChannelAdapter> {
  const loaded = await loadChannelAdapterModule(config.channel, options.moduleLoader);
  return bindInboxAccount(instantiateChannelAdapter(config, loaded, options), config);
}

/**
 * Backwards-compatible synchronous entry. It returns a lightweight proxy and
 * loads only the selected adapter on the first run/send/webhook operation.
 * New hosts should prefer createChannelAdapterAsync().
 */
export function createChannelAdapter(
  config: ConfiguredChannel,
  options: ChannelAdapterFactoryOptions = {},
): ChannelAdapter {
  const load = () => createChannelAdapterAsync(config, options);
  const webhookPath = WEBHOOK_PATHS[config.channel];
  return bindInboxAccount(
    webhookPath
      ? new LazyWebhookChannelAdapter(config.channel, webhookPath, load)
      : new LazyChannelAdapter(config.channel, load),
    config,
  );
}

async function loadChannelAdapterModule(
  channel: ChannelName,
  moduleLoader: ChannelAdapterModuleLoader = loadDefaultChannelAdapterModule,
): Promise<unknown> {
  try {
    return await moduleLoader(channel);
  } catch (error) {
    if (error instanceof ChannelAdapterLoadError) throw error;
    throw new ChannelAdapterLoadError(channel, error);
  }
}

async function loadDefaultChannelAdapterModule(channel: ChannelName): Promise<object> {
  switch (channel) {
    case "telegram":
      return import("./telegram.js");
    case "discord":
      return import("./discord.js");
    case "slack":
      return import("./slack.js");
    case "lark":
      return import("./lark.js");
    case "dingtalk":
      return import("./dingtalk.js");
    case "wecom":
      return import("./wecom.js");
    case "wechat": {
      const [{ WechatAdapter }, { FileWechatStateStore, wechatCredentialFingerprint }] =
        await Promise.all([import("./wechat.js"), import("./wechat-storage.js")]);
      return { WechatAdapter, FileWechatStateStore, wechatCredentialFingerprint };
    }
    case "matrix":
      return import("./matrix.js");
    case "mattermost":
      return import("./mattermost.js");
    case "line":
      return import("./line.js");
    case "whatsapp":
      return import("./whatsapp.js");
    case "teams":
      return import("./teams.js");
  }
}

function instantiateChannelAdapter(
  config: ConfiguredChannel,
  loaded: unknown,
  options: ChannelAdapterFactoryOptions,
): ChannelAdapter {
  switch (config.channel) {
    case "telegram": {
      const TelegramAdapter = readModuleExport<typeof import("./telegram.js").TelegramAdapter>(
        loaded,
        config.channel,
        "TelegramAdapter",
      );
      return new TelegramAdapter(config, {
        log: (message) => console.error(`[chat] ${message}`),
      });
    }
    case "discord": {
      const DiscordAdapter = readModuleExport<typeof import("./discord.js").DiscordAdapter>(
        loaded,
        config.channel,
        "DiscordAdapter",
      );
      return new DiscordAdapter(config, { commands: options.discordCommands });
    }
    case "slack": {
      const SlackAdapter = readModuleExport<typeof import("./slack.js").SlackAdapter>(
        loaded,
        config.channel,
        "SlackAdapter",
      );
      return new SlackAdapter(config);
    }
    case "lark": {
      const LarkAdapter = readModuleExport<typeof import("./lark.js").LarkAdapter>(
        loaded,
        config.channel,
        "LarkAdapter",
      );
      return new LarkAdapter(config);
    }
    case "dingtalk": {
      const DingTalkAdapter = readModuleExport<typeof import("./dingtalk.js").DingTalkAdapter>(
        loaded,
        config.channel,
        "DingTalkAdapter",
      );
      return new DingTalkAdapter(config);
    }
    case "wecom": {
      const WeComAdapter = readModuleExport<typeof import("./wecom.js").WeComAdapter>(
        loaded,
        config.channel,
        "WeComAdapter",
      );
      return new WeComAdapter(config);
    }
    case "wechat": {
      const WechatAdapter = readModuleExport<typeof import("./wechat.js").WechatAdapter>(
        loaded,
        config.channel,
        "WechatAdapter",
      );
      const FileWechatStateStore = readModuleExport<
        typeof import("./wechat-storage.js").FileWechatStateStore
      >(loaded, config.channel, "FileWechatStateStore");
      const wechatCredentialFingerprint = readModuleExport<
        typeof import("./wechat-storage.js").wechatCredentialFingerprint
      >(loaded, config.channel, "wechatCredentialFingerprint");
      return new WechatAdapter(config, {
        stateStore: new FileWechatStateStore(
          config.statePath,
          wechatCredentialFingerprint(config.token),
        ),
        log: (message) => console.error(`[chat] ${message}`),
      });
    }
    case "matrix": {
      const MatrixAdapter = readModuleExport<typeof import("./matrix.js").MatrixAdapter>(
        loaded,
        config.channel,
        "MatrixAdapter",
      );
      return new MatrixAdapter(config);
    }
    case "mattermost": {
      const MattermostAdapter = readModuleExport<
        typeof import("./mattermost.js").MattermostAdapter
      >(loaded, config.channel, "MattermostAdapter");
      return new MattermostAdapter(config);
    }
    case "line": {
      const LineAdapter = readModuleExport<typeof import("./line.js").LineAdapter>(
        loaded,
        config.channel,
        "LineAdapter",
      );
      return new LineAdapter(config);
    }
    case "whatsapp": {
      const WhatsAppAdapter = readModuleExport<typeof import("./whatsapp.js").WhatsAppAdapter>(
        loaded,
        config.channel,
        "WhatsAppAdapter",
      );
      return new WhatsAppAdapter(config);
    }
    case "teams": {
      const TeamsAdapter = readModuleExport<typeof import("./teams.js").TeamsAdapter>(
        loaded,
        config.channel,
        "TeamsAdapter",
      );
      return new TeamsAdapter(config);
    }
  }
}

function readModuleExport<T>(loaded: unknown, channel: ChannelName, exportName: string): T {
  const value =
    loaded && typeof loaded === "object"
      ? (loaded as Readonly<Record<string, unknown>>)[exportName]
      : undefined;
  if (typeof value !== "function") {
    throw new Error(`Chat adapter module "${channel}" does not export ${exportName}`);
  }
  return value as T;
}

class LazyChannelAdapter implements ChannelAdapter {
  private adapterPromise?: Promise<ChannelAdapter>;
  readonly capabilities: ChannelCapabilities;
  readonly supportsOutgoingAttachments: boolean;

  constructor(
    readonly channel: string,
    private readonly loader: () => Promise<ChannelAdapter>,
  ) {
    this.capabilities =
      BUILTIN_CHANNEL_CAPABILITIES[channel as keyof typeof BUILTIN_CHANNEL_CAPABILITIES];
    this.supportsOutgoingAttachments = this.capabilities.outbound.attachments.length > 0;
  }

  async run(
    handler: ChannelMessageHandler,
    signal: AbortSignal,
    lifecycle?: ChannelRunLifecycle,
  ): Promise<void> {
    const adapter = await this.load();
    return adapter.run(handler, signal, lifecycle);
  }

  async send(
    target: string,
    message: OutgoingMessage,
    options?: ChannelSendOptions,
  ): Promise<void> {
    const adapter = await this.load();
    return options ? adapter.send(target, message, options) : adapter.send(target, message);
  }

  async setTyping(target: string, on: boolean): Promise<void> {
    const adapter = await this.load();
    await adapter.setTyping?.(target, on);
  }

  protected load(): Promise<ChannelAdapter> {
    this.adapterPromise ??= this.loader();
    return this.adapterPromise;
  }
}

class LazyWebhookChannelAdapter extends LazyChannelAdapter implements WebhookChannelAdapter {
  constructor(
    channel: string,
    readonly webhookPath: string,
    loader: () => Promise<ChannelAdapter>,
  ) {
    super(channel, loader);
  }

  async handleWebhook(
    request: IncomingMessage,
    response: ServerResponse,
    handler: ChannelMessageHandler,
    maxBodyBytes: number,
  ): Promise<void> {
    const adapter = await this.load();
    if (!isWebhookChannelAdapter(adapter)) {
      throw new Error(`Loaded chat adapter "${this.channel}" does not implement webhook ingress`);
    }
    return adapter.handleWebhook(request, response, handler, maxBodyBytes);
  }
}
