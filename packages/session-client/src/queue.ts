import type { SessionV3Params, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient } from "./index.js";

export type QueueAction = SessionV3Params<"session-v2/sessions/queue">["action"];
export type QueueSnapshot = SessionV3Result<"session-v2/sessions/queue">;
export type QueueItem = QueueSnapshot["items"][number];
type Enqueue = Extract<QueueAction, { kind: "enqueue" }>;
type Resolution = Extract<QueueAction, { kind: "resolve" }>["outcome"];

/** A projection bound to a single authenticated client. Nothing in this
 * object constitutes permission to start a run. The Host arbitrates each
 * edit and hands out a one-use token before any delivery attempt. */
export class SessionQueue {
  private snapshot?: QueueSnapshot;
  private disposed = false;
  private missing = false;
  get unsupported() {
    return this.missing;
  }
  private dirty = false;
  private refreshing?: Promise<void>;
  private readonly stop: () => void;
  private readonly epoch: symbol;
  private port: SessionClient["hello"];

  constructor(
    private readonly client: SessionClient,
    readonly sessionId: string,
    private readonly changed: (snapshot?: QueueSnapshot) => void,
  ) {
    this.epoch = client.authorityEpoch;
    this.port = client.hello;
    const off = client.observeQueue(sessionId, () => void this.refresh());
    const detach = client.observe(() => {
      if (!this.current()) return this.close();
      if (this.port === client.hello) return;
      this.port = client.hello;
      this.missing = false;
      this.snapshot = undefined;
      this.changed();
      if (this.port) void this.refresh();
    });
    this.stop = () => {
      off();
      detach();
    };
    void this.refresh();
  }

  private authorized() {
    return this.client.authorityEpoch === this.epoch && !this.client.isRevoked(this.sessionId);
  }

  private current() {
    return !this.disposed && this.authorized();
  }

  get state(): QueueSnapshot | undefined {
    return this.snapshot;
  }

  private async request(action: QueueAction, port = this.port, resend = false) {
    // A view can go away while its connection still owns a claim. Closing
    // the view stops new work, but cannot strand that claim on the Host.
    const bound = () =>
      port && port === this.port && port === this.client.hello && this.authorized();
    if (!bound() || (this.disposed && action.kind !== "resolve"))
      throw Error("Queue binding changed");
    const { token, ...next } = await this.client.queue(this.sessionId, action, resend);
    if (!bound()) throw Error("Queue binding changed");
    if (this.disposed) {
      if (action.kind === "claim" || action.kind === "resolve") return token;
      throw Error("Queue view closed");
    }
    const previous = this.snapshot;
    if (previous && previous.generation !== next.generation) {
      this.close();
      throw Error("Session replaced");
    }
    if (!previous || previous.version < next.version) {
      this.snapshot = next;
      this.changed(next);
    }
    return token;
  }

  /** A transport may confirm the view after the first queue read started.
   * Let that read finish before deciding if another read is still needed. */
  async refreshIfMissing(): Promise<void> {
    const port = this.port;
    if (this.refreshing) await this.refreshing;
    if (port === this.port && !this.snapshot && !this.refreshing) await this.refresh();
  }

  refresh(): Promise<void> {
    if (!this.current() || !this.port || this.missing) return Promise.resolve();
    this.dirty = true;
    return (this.refreshing ??= (async () => {
      while (this.dirty && this.current() && this.port) {
        this.dirty = false;
        const binding = this.port;
        try {
          await this.request({ kind: "read" });
        } catch (e) {
          if (this.port !== binding || !this.current()) continue;
          // Only a read-only probe may select the old submit path. Never
          // infer non-delivery from an enqueue or claim failure.
          if (!this.snapshot && (e as { code?: number })?.code === -32601) {
            this.missing = true;
            break;
          }
          if ((e as { code?: number })?.code === -32010 && this.snapshot) {
            this.snapshot = undefined;
            this.changed();
          }
        }
      }
    })().finally(() => {
      this.refreshing = undefined;
    }));
  }

  private require() {
    if (!this.snapshot) throw Error("Queue unavailable");
    return { generation: this.snapshot.generation, expected: this.snapshot.version };
  }

  private async edit(action: QueueAction, port = this.port, resend = false) {
    try {
      return await this.request(action, port, resend);
    } catch (error) {
      void this.refresh();
      throw error;
    }
  }

  /** `resend`: a person is sending a missing input again under its own key. */
  async enqueue(
    item: Enqueue["item"],
    priority?: "goal",
    resend = false,
    deliver?: Enqueue["deliver"],
  ) {
    if (!this.snapshot) await this.refresh();
    // A Host that does not report why a message waits cannot choose its turn either.
    const choice = deliver && this.snapshot?.waitInfo ? { deliver } : undefined;
    await this.edit(
      { kind: "enqueue", generation: this.require().generation, item, priority, ...choice },
      this.port,
      resend,
    );
  }
  /** Interrupt only the observed turn. The Host selects and combines the exact queue revision. */
  async guide(expectedRunId: string, item?: Enqueue["item"], resend = false) {
    const fence = this.require();
    await this.edit(
      item
        ? { kind: "enqueue", ...fence, item, guideRunId: expectedRunId }
        : { kind: "guide", ...fence, expectedRunId },
      this.port,
      resend,
    );
  }
  async copyText(id: string) {
    const view = this.snapshot;
    if (!this.current() || !view?.items.some((i) => i.id === id && i.copyable))
      throw Error("Queue entry unavailable");
    const result = await this.client.queue(this.sessionId, {
      kind: "copyText",
      id,
      ...this.require(),
    });
    if (
      !this.current() ||
      this.snapshot !== view ||
      result.generation !== view.generation ||
      result.version !== view.version ||
      !result.copiedText
    )
      throw Error("Queue binding changed");
    return result.copiedText;
  }
  async cancel(id: string) {
    await this.edit({ kind: "cancel", id, ...this.require() });
  }
  async retry(id: string) {
    await this.edit({ kind: "retry", id, ...this.require() });
  }
  async move(id: string, to: number) {
    await this.edit({ kind: "move", id, to, ...this.require() });
  }
  async pause() {
    await this.edit({ kind: "pause", ...this.require() });
  }
  async resume() {
    await this.edit({ kind: "resume", ...this.require() });
  }

  async claim(id: string, mode: "offer" | "send", relay?: string[]) {
    const fence = this.require();
    const port = this.port;
    const token = await this.edit({
      kind: "claim",
      ...fence,
      id,
      mode,
      ...(relay?.length && { relay }),
    });
    if (!token) throw Error("Queue claim refused");
    let settled = false;
    const finish = async (outcome: Resolution) => {
      if (settled) throw Error("Queue claim already settled");
      settled = true;
      await this.edit({ kind: "resolve", generation: fence.generation, token, id, outcome }, port);
    };
    if (this.disposed) {
      // No caller has seen this claim, so delivery could not have started.
      await finish("queued");
      throw Error("Queue view closed");
    }
    return finish;
  }

  close() {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.snapshot = undefined;
    this.changed();
  }
}
