import { randomUUID } from "node:crypto";
import {
  sessionAccessRevoked,
  sessionItemLimits as limits,
  sessionV3,
  sessionV3Notifications,
  type SessionSubscriptionMethod,
  type SessionV3NotificationName,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "./session-directory-service.js";
import { LiveOutput, SessionLiveSource } from "./session-live-output.js";
import type { LiveBatch, LiveParams } from "./session-live-read.js";
export { SessionLiveSource, type LiveBatch, type LiveParams };
const epoch = randomUUID();
const subscribe = "session-v2/sessions/subscribe";
export type LiveNotice = { method: SessionV3NotificationName; params: Record<string, unknown> };
export type LiveAnswer =
  | { error: { code: number; message: string } }
  | {
      result: SessionV3Result<SessionSubscriptionMethod>;
      assertCurrent(): void;
      delivered(): void;
      cancel(): void;
    };
type Options = {
  hostId?: string;
  source: SessionLiveSource;
  remote?: boolean;
  relay?: boolean;
  current?(): boolean;
  read(params: LiveParams, refresh: boolean): Promise<LiveBatch>;
  send(notice: LiveNotice): boolean;
  resync?(): void;
};
const revoked = () => new DirectoryError(sessionAccessRevoked, "会话访问已失效");
const failure = (error: unknown) => ({
  error:
    error instanceof DirectoryError
      ? { code: error.code, message: error.message }
      : { code: -32603, message: "会话订阅暂不可用" },
});
class Watch {
  readonly id = randomUUID();
  private n = 0;
  private unwatch: () => void;
  private output: LiveOutput;
  private scope?: string;
  private expiry?: ReturnType<typeof setTimeout>;
  private wake?: ReturnType<typeof setTimeout>;
  // A status read can start before a delta arrives. Its completion must not
  // release that fragment early, or restart the merge window from scratch.
  private deltaDue = 0;
  private dirty = false;
  private refresh = false;
  private busy = true;
  active = false;
  closed = false;
  constructor(
    readonly params: LiveParams,
    private options: Options,
    private remove: () => void,
  ) {
    this.output = new LiveOutput(params, (method, body) => this.emit(method, body));
    this.unwatch = options.source.watch(params.sessionId, (immediate, command) => {
      try {
        if (command === "gap") {
          this.fail(Error("Output publication failed"));
          return;
        }
        if (command === "revoked") {
          this.close("revoked");
          return;
        }
        if (command) this.output.command(command);
        if (!immediate && !this.deltaDue)
          this.deltaDue =
            performance.now() + (options.relay ? limits.relayDeltaMs : limits.localDeltaMs);
        this.invalidate(immediate);
      } catch (error) {
        this.fail(error);
      }
    });
  }
  assertCurrent() {
    if (this.closed || this.options.current?.() === false) throw revoked();
  }
  private emit(method: SessionV3NotificationName, body: object) {
    this.assertCurrent();
    const params = sessionV3Notifications[method].parse({
      ...body,
      subscriptionId: this.id,
      n: this.n + 1,
    });
    const notice = { method, params };
    if (
      Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", ...notice })) > limits.pageBytes ||
      !this.options.send(notice)
    )
      throw Error("Stream stopped");
    this.n++;
  }
  close(reason?: "revoked" | "removed" | "limit") {
    if (this.closed) return;
    let missed = false;
    if (reason && this.active)
      try {
        this.emit("session-v2/session/unsubscribed", { sessionId: this.params.sessionId, reason });
      } catch {
        missed = true;
      }
    this.closed = true;
    clearTimeout(this.wake);
    clearTimeout(this.expiry);
    this.unwatch();
    this.remove();
    if (missed && this.options.current?.() !== false) this.options.resync?.();
  }
  private invalidate(immediate: boolean) {
    this.dirty = true;
    this.refresh ||= immediate;
    if (this.busy || this.closed) return;
    if (this.refresh) {
      clearTimeout(this.wake);
      this.wake = undefined;
      this.busy = true;
      queueMicrotask(() => void this.flush());
    } else if (!this.wake) {
      this.wake = setTimeout(
        () => {
          this.wake = undefined;
          this.busy = true;
          void this.flush();
        },
        Math.max(0, Math.ceil(this.deltaDue - performance.now())),
      );
      this.wake.unref?.();
    }
  }
  async read(refresh: boolean) {
    this.assertCurrent();
    const before = this.options.source.tail(this.params.sessionId);
    const result = await this.options.read({ ...this.params }, refresh);
    const batch = {
      ...result,
      assertCurrent: () => {
        result.assertCurrent();
        // Even after the last worker proof a replacement can arrive while the
        // transport is accepting the reply. Do not join those two streams.
        const now = this.options.source.tail(this.params.sessionId);
        if (
          now !== before &&
          now?.identity &&
          (!result.watermark || (result.identity && result.identity !== now.identity))
        )
          throw new DirectoryError(-32021, "会话已变化，请重新打开");
      },
    };
    this.assertCurrent();
    batch.assertCurrent();
    this.scope ??= batch.scope;
    if (this.scope !== batch.scope) throw revoked();
    return batch;
  }
  deliver(batch: LiveBatch) {
    const initial = !this.active;
    this.active = true;
    try {
      this.assertCurrent();
      batch.assertCurrent();
      const ready = performance.now() >= this.deltaDue;
      if (ready) this.deltaDue = 0;
      this.output.apply(batch, this.options.source.tail(this.params.sessionId), initial, ready);
      if (batch.status || batch.expiresAt !== undefined) {
        clearTimeout(this.expiry);
        if (batch.expiresAt !== undefined) {
          this.expiry = setTimeout(
            () => this.invalidate(true),
            Math.min(2147483647, Math.max(0, batch.expiresAt - Date.now())),
          );
          this.expiry.unref?.();
        }
      }
      this.busy = false;
      if (batch.advanced || this.refresh || this.deltaDue)
        this.invalidate(!!batch.advanced || this.refresh);
    } catch (error) {
      this.fail(error);
    }
  }
  private async flush() {
    const refresh = this.refresh;
    this.dirty = this.refresh = false;
    try {
      this.deliver(await this.read(refresh));
    } catch (error) {
      this.fail(error);
    }
  }
  private fail(error: unknown) {
    if (this.closed) return;
    if (error instanceof DirectoryError && error.code === -32012 && this.dirty) {
      this.busy = false;
      this.invalidate(true);
      return;
    }
    if (
      error instanceof DirectoryError &&
      (error.code === sessionAccessRevoked || error.code === -32021)
    ) {
      this.close(error.code === sessionAccessRevoked ? "revoked" : "removed");
      return;
    }
    this.close();
    if (this.active) this.options.resync?.();
  }
}

/** One instance per physical transport. Register first, hold publication until
 * that same transport accepts the response, and retire on renegotiation. */
export class SessionLiveConnection {
  private active = new Map<string, Watch>();
  private pending = new Map<string, Watch>();
  constructor(private options: Options) {}
  get watching() {
    return this.active.size > 0 || this.pending.size > 0;
  }
  has(id: string) {
    return this.active.has(id) || this.pending.has(id);
  }
  close() {
    this.revoke(undefined, false);
  }
  revoke(sessionId?: string, notify = true) {
    for (const watches of [this.pending, this.active])
      for (const [id, watch] of watches) {
        if (sessionId === undefined || sessionId === id)
          watch.close(notify ? "revoked" : undefined);
      }
  }
  async request(method: SessionSubscriptionMethod, raw: unknown): Promise<LiveAnswer> {
    const parsed = sessionV3[method].params.safeParse(raw);
    if (!parsed.success) return { error: { code: -32602, message: "无效的订阅参数" } };
    const params = parsed.data;
    if (
      (this.options.hostId && params.hostId !== this.options.hostId) ||
      this.options.current?.() === false
    )
      return failure(revoked());
    if ("subscriptionId" in params) {
      for (const watch of this.active.values())
        if (watch.id === params.subscriptionId && watch.params.hostId === params.hostId)
          watch.close();
      return { result: {}, delivered() {}, assertCurrent() {}, cancel() {} };
    }
    const { sessionId } = params;
    if (!this.pending.has(sessionId) && this.pending.size >= limits.pendingRequests)
      return { error: { code: -32012, message: "请稍后重试" } };
    this.pending.get(sessionId)?.close();
    const watch = new Watch(params, this.options, () => {
      if (this.pending.get(sessionId) === watch) this.pending.delete(sessionId);
      if (this.active.get(sessionId) === watch) this.active.delete(sessionId);
    });
    this.pending.set(sessionId, watch);
    try {
      const batch = await watch.read(true);
      const oldest =
        this.options.remote &&
        !this.active.has(sessionId) &&
        this.active.size >= limits.remoteSubscriptions
          ? this.active.values().next().value
          : undefined;
      const result = sessionV3[subscribe].result.parse({
        subscriptionId: watch.id,
        epoch,
        watermark: batch.watermark,
        ...(oldest && { evicted: oldest.params.sessionId }),
      });
      const assertCurrent = () => {
        watch.assertCurrent();
        batch.assertCurrent();
      };
      return {
        result,
        assertCurrent,
        cancel: () => watch.close(),
        delivered: () => {
          if (watch.closed || watch.active) return;
          this.active.get(sessionId)?.close();
          if (this.options.remote && this.active.size >= limits.remoteSubscriptions)
            this.active.values().next().value?.close("limit");
          if (watch.closed) return;
          this.pending.delete(sessionId);
          this.active.set(sessionId, watch);
          watch.deliver(batch);
        },
      };
    } catch (error) {
      const closed = watch.closed;
      watch.close();
      return failure(closed ? revoked() : error);
    }
  }
}
