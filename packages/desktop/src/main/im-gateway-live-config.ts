import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  ChannelAdapter,
  ChannelMessage,
  ChatGateway,
  ChatMiddleware,
} from "@cjhyy/code-shell-chat";
import type { ConfiguredChannel, GatewayConfig } from "@cjhyy/code-shell-chat/codeshell";

function transport(config: ConfiguredChannel) {
  return { ...config, allowedTargetIds: undefined, allowedUserIds: undefined };
}

export function sameConnection(a: ConfiguredChannel, b: ConfiguredChannel): boolean {
  return isDeepStrictEqual(transport(a), transport(b));
}

type Binding = { config: ConfiguredChannel; adapter: ChannelAdapter };
type Name = ConfiguredChannel["channel"];

/** Read permissions synchronously at each handoff. The timer only reconciles
 * long-lived transports. It never provides a grace period for revoked access. */
export class LiveGatewayChannels {
  private bound: Map<Name, Binding>;
  private pending?: Map<Name, Binding>;
  private broken = false;
  error?: string;

  constructor(
    private readonly config: GatewayConfig,
    private readonly adapters: ChannelAdapter[],
    private readonly read: () => GatewayConfig,
  ) {
    this.bound = new Map(
      config.channels.map((c, i) => [c.channel, { config: c, adapter: adapters[i]! }]),
    );
  }

  /** A changed connection cannot inherit another bot's pending messages.
   * Keep the inbox stable across allowlist edits and restarts. */
  inboxAccountId = (adapter: ChannelAdapter): string => {
    const entry = (this.pending ?? this.bound).get(adapter.channel as Name);
    if (entry?.adapter !== adapter) throw new Error("Chat adapter has no active binding");
    return createHash("sha256").update(JSON.stringify(transport(entry.config))).digest("hex");
  };

  current(config: ConfiguredChannel): ChannelAdapter | undefined {
    const binding = (this.pending ?? this.bound).get(config.channel);
    if (binding && sameConnection(binding.config, config)) return binding.adapter;
    return undefined;
  }

  get channels(): Name[] {
    return [...this.bound.keys()];
  }

  authorize = (message: ChannelMessage, adapter: ChannelAdapter): boolean => {
    try {
      const channel = this.read().channels.find((c) => c.channel === message.channel);
      return Boolean(
        channel &&
        this.current(channel) === adapter &&
        channel.allowedTargetIds.includes(message.target) &&
        (!channel.allowedUserIds.length || channel.allowedUserIds.includes(message.senderId)),
      );
    } catch {
      return false;
    }
  };

  check: ChatMiddleware = async ({ message, adapter }, next) => {
    if (this.authorize(message, adapter)) await next();
  };

  watch(
    gateway: ChatGateway,
    signal: AbortSignal,
    create: (config: ConfiguredChannel) => Promise<ChannelAdapter>,
    changed: () => void,
  ): void {
    let updating = false;
    const refresh = async () => {
      if (signal.aborted || updating) return;
      updating = true;
      let notify: boolean | undefined;
      try {
        let next: GatewayConfig;
        try {
          next = this.read();
        } catch {
          notify = !this.broken;
          this.broken = true;
          return;
        }
        notify = this.broken || Boolean(this.error);
        this.broken = false;
        if (
          !this.error &&
          isDeepStrictEqual(this.config.channels, next.channels) &&
          isDeepStrictEqual(this.config.notifications, next.notifications)
        )
          return;

        const bindings = new Map<Name, Binding>();
        for (const config of next.channels) {
          const adapter = this.current(config) ?? (await create(config));
          if (signal.aborted) return;
          bindings.set(config.channel, { config, adapter });
        }
        const adapters = [...bindings.values()].map(({ adapter }) => adapter);
        // Reject late callbacks from the previous account even while stopping it.
        this.pending = bindings;
        await gateway.replaceAdapters(adapters);
        if (signal.aborted) return;
        this.bound = bindings;
        this.adapters.splice(0, this.adapters.length, ...adapters);
        this.config.channels = next.channels;
        this.config.notifications.splice(
          0,
          this.config.notifications.length,
          ...next.notifications,
        );
        this.error = undefined;
        notify = true;
      } catch {
        notify = !this.error;
        this.error = "渠道重新连接失败，已暂停该渠道收信，正在重试。";
      } finally {
        this.pending = undefined;
        updating = false;
        if (notify && !signal.aborted) changed();
      }
    };
    const interval = setInterval(() => void refresh(), 1000);
    interval.unref?.();
    signal.addEventListener("abort", () => clearInterval(interval), { once: true });
  }
}
