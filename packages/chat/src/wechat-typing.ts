/** A typing ticket belongs to one adapter account and one active recipient. */
interface TypingSession {
  abort: AbortController;
  ticket?: string;
  lastAttemptTicket?: string;
  renew?: ReturnType<typeof setTimeout>;
  expire?: ReturnType<typeof setTimeout>;
}
export class WechatTyping {
  private readonly active = new Map<string, TypingSession>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly api: {
      ticket(target: string, signal: AbortSignal): Promise<string>;
      send(target: string, ticket: string, on: boolean, signal?: AbortSignal): Promise<void>;
      failed(): void;
    },
    private readonly renewMs = 5_000,
    private readonly maximumMs = 120_000,
  ) {}

  set(target: string, on: boolean): Promise<void> {
    const current = this.active.get(target);
    if (!on) {
      if (!current) return this.pending.get(target) ?? Promise.resolve();
      this.active.delete(target);
      clearTimeout(current.renew);
      clearTimeout(current.expire);
      current.abort.abort();
      // Wait for the earlier start/renew request to settle before sending its cancel.
      return this.enqueue(target, async () => {
        if (current.lastAttemptTicket)
          await this.api.send(target, current.lastAttemptTicket, false);
      });
    }
    if (current) return this.pending.get(target) ?? Promise.resolve();
    const session: TypingSession = { abort: new AbortController() };
    this.active.set(target, session);
    session.expire = setTimeout(() => void this.set(target, false), this.maximumMs);
    session.expire.unref();
    const refresh = () =>
      this.enqueue(target, async () => {
        if (session.abort.signal.aborted) return;
        try {
          session.ticket ??= await this.api.ticket(target, session.abort.signal);
          if (session.abort.signal.aborted) return;
          session.lastAttemptTicket = session.ticket;
          await this.api.send(target, session.ticket, true, session.abort.signal);
        } catch (error) {
          // Fetch a fresh ticket on the next refresh if the platform rejected this one.
          if (!session.abort.signal.aborted) {
            session.ticket = undefined;
            throw error;
          }
        } finally {
          if (!session.abort.signal.aborted) {
            session.renew = setTimeout(() => void refresh(), this.renewMs);
            session.renew.unref();
          }
        }
      });
    return refresh();
  }

  async close(): Promise<void> {
    for (const target of this.active.keys()) void this.set(target, false);
    await Promise.all(this.pending.values());
  }

  private enqueue(target: string, operation: () => Promise<void>): Promise<void> {
    const next = (this.pending.get(target) ?? Promise.resolve())
      .then(operation)
      .catch(() => this.api.failed());
    this.pending.set(target, next);
    void next.then(() => {
      if (this.pending.get(target) === next) this.pending.delete(target);
    });
    return next;
  }
}

/** Bind the recipient-scoped ticket lifecycle to the current adapter's iLink transport. */
export function createWechatTyping(adapter: {
  context(target: string): Promise<string | undefined>;
  stale(): boolean;
  post(
    endpoint: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ typing_ticket?: unknown }>;
  failed(): void;
}): WechatTyping {
  return new WechatTyping({
    async ticket(target, signal) {
      const context = await adapter.context(target);
      if (adapter.stale() || signal.aborted) throw Error("stale typing request");
      const { typing_ticket: ticket } = await adapter.post(
        "ilink/bot/getconfig",
        { ilink_user_id: target, ...(context && { context_token: context }) },
        signal,
      );
      if (typeof ticket !== "string" || !ticket || ticket.length > 4096)
        throw Error("no typing ticket");
      return ticket;
    },
    async send(target, ticket, on, signal) {
      if (adapter.stale() || signal?.aborted) return;
      await adapter.post(
        "ilink/bot/sendtyping",
        { ilink_user_id: target, typing_ticket: ticket, status: on ? 1 : 2 },
        signal,
      );
    },
    failed: adapter.failed,
  });
}
