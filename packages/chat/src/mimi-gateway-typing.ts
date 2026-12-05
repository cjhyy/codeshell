import { randomUUID } from "node:crypto";
import type { ChannelAdapter, ChannelMessage } from "./channel.js";

type Route = Pick<ChannelMessage, "channel" | "target" | "senderId" | "messageId">;

/** Only a live inbound reply and its admitted Mimi turn together can start typing. */
export class MimiGatewayTyping {
  private readonly requests = new Map<string, { route: Route; start(): void; finish(): void }>();
  private readonly targets = new WeakMap<ChannelAdapter, Map<string, number>>();
  private closed = false;

  register(adapter: ChannelAdapter, message: ChannelMessage) {
    if (this.closed || !adapter.setTyping || !adapter.capabilities?.outbound.typing) return;
    const id = randomUUID();
    const { channel, target, senderId, messageId } = message;
    const route = { channel, target, senderId, messageId };
    let active = false;
    let counts = this.targets.get(adapter);
    if (!counts) this.targets.set(adapter, (counts = new Map()));
    const signal = (on: boolean) => {
      void Promise.resolve()
        .then(() => adapter.setTyping!(target, on))
        .catch(() => {});
    };
    const start = () => {
      if (active) return;
      active = true;
      const count = counts.get(target) ?? 0;
      counts.set(target, count + 1);
      if (!count) signal(true);
    };
    const finish = () => {
      if (!this.requests.delete(id) || !active) return;
      const count = (counts.get(target) ?? 1) - 1;
      if (count) counts.set(target, count);
      else {
        counts.delete(target);
        signal(false);
      }
    };
    this.requests.set(id, { route, start, finish });
    return { id, finish };
  }

  admit(id: string, origin: Route): void {
    const request = this.requests.get(id);
    if (!request) return;
    const route = request.route;
    if (
      origin.channel === route.channel &&
      origin.target === route.target &&
      origin.senderId === route.senderId &&
      origin.messageId === route.messageId
    )
      request.start();
  }

  close(): void {
    this.closed = true;
    for (const request of this.requests.values()) request.finish();
  }
}
