import type { ChannelAdapter, ChannelMessageHandler } from "./channel.js";
import { isWebhookChannelAdapter } from "./channel.js";
import { raceAbort } from "./lifecycle.js";
import {
  WebhookIngressServer,
  type WebhookIngressConfig,
  type WebhookRegistration,
} from "./webhook.js";

type Runner = { stop: AbortController; done: Promise<void> };

/** A credential change replaces a transport, not the inbox or a running turn.
 * Settle the previous owner before polling that account or binding its port. */
export class GatewayRunners {
  private readonly workers = new Map<ChannelAdapter, Runner>();
  private ingress?: Runner;
  private closed = false;
  private fail!: (error: unknown) => void;
  private readonly failed = new Promise<never>((_, reject) => {
    this.fail = reject;
  });

  constructor(
    private readonly webhook: WebhookIngressConfig,
    private readonly health: () => Record<string, unknown>,
    private readonly supervise: (
      id: string,
      adapter: ChannelAdapter,
      receive: ChannelMessageHandler,
      signal: AbortSignal,
    ) => Promise<void>,
  ) {
    void this.failed.catch(() => undefined);
  }

  async wait(signal: AbortSignal) {
    if (this.workers.size) await raceAbort(this.failed, signal);
  }

  private start(run: (signal: AbortSignal) => Promise<void>): Runner {
    const stop = new AbortController();
    const done = run(stop.signal).catch((error) => {
      this.fail(error);
    });
    return { stop, done };
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.workers.values()];
    if (this.ingress) all.push(this.ingress);
    for (const runner of all) runner.stop.abort();
    await Promise.allSettled(all.map((runner) => runner.done));
  }

  async replace(
    current: Map<string, ChannelAdapter>,
    next: Map<string, ChannelAdapter>,
    receive: (id: string, adapter: ChannelAdapter) => ChannelMessageHandler,
  ): Promise<void> {
    const old = [...current].filter(([id, adapter]) => next.get(id) !== adapter);
    const added = [...next].filter(([id, adapter]) => current.get(id) !== adapter);
    let rebind = old.some(([, adapter]) => isWebhookChannelAdapter(adapter));
    const retiring = old.map(([, adapter]) => this.workers.get(adapter)!);
    if (this.ingress && (rebind || added.some(([, adapter]) => isWebhookChannelAdapter(adapter)))) {
      retiring.push(this.ingress);
    }
    for (const runner of retiring) runner.stop.abort();
    if (retiring.length) await Promise.all(retiring.map((runner) => runner.done));
    if (this.closed) return;
    for (const [id, adapter] of old) {
      current.delete(id);
      this.workers.delete(adapter);
    }
    for (const [id, adapter] of added) {
      if (isWebhookChannelAdapter(adapter)) rebind = true;
      current.set(id, adapter);
      this.workers.set(
        adapter,
        this.start((signal) => {
          const handle = receive(id, adapter);
          return this.supervise(
            id,
            adapter,
            async (message) => {
              if (!signal.aborted) await handle(message);
            },
            signal,
          );
        }),
      );
    }
    if (rebind) {
      const hooks: WebhookRegistration[] = [];
      for (const [id, adapter] of next) {
        if (!isWebhookChannelAdapter(adapter)) continue;
        const handle = receive(id, adapter);
        hooks.push({
          adapter,
          handler: async (message) => {
            if (current.get(id) === adapter && !this.closed) await handle(message);
          },
        });
      }
      this.ingress = hooks.length
        ? this.start((signal) =>
            new WebhookIngressServer(this.webhook, hooks, this.health).run(signal),
          )
        : undefined;
    }
  }
}
