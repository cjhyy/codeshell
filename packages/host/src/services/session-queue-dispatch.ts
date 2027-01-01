import type { SessionV3Params, SessionV3Result } from "@cjhyy/code-shell-core/session-v2";

type Queue = "session-v2/sessions/queue";
type Snapshot = SessionV3Result<Queue>;
type Action = SessionV3Params<Queue>["action"];
export type DispatchItem = Snapshot["items"][number];

/** A private wake-up hint. This carries neither content nor a bearer credential. */
export type DispatchHead = {
  sessionId: string;
  projectId: string;
  version: number;
  principal: string;
  grant: string | null;
  dispatchId: string;
};

export type QueueDispatchPort = {
  queue(action: Action): Promise<Snapshot>;
  /** Recheck trust immediately before submitting, including after asynchronous preparation. */
  submit(
    item: DispatchItem,
    hostId: string,
    token: string,
  ): Promise<"accepted" | "rejected" | "unknown">;
  close?(): void;
};

export type QueueDispatchSource = {
  heads(): Promise<DispatchHead[]>;
  authorize(head: DispatchHead): Promise<QueueDispatchPort | undefined>;
};

/** One service for local and remote Hosts. No client subscriptions, cached messages or
 * assumed delivery. Only read/claim races are retried, never a submitted input. */
export class SessionQueueDispatcher {
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;
  private closed = false;
  private cursor = 0;
  private readonly active = new Set<string>();

  constructor(private readonly source: QueueDispatchSource) {}

  start() {
    if (this.started || this.closed) return;
    this.started = true;
    const scan = async () => {
      this.timer = undefined;
      if (this.closed) return;
      try {
        await this.scan();
      } catch {
        // Host startup, storage replacement or shutdown. The next scan reads durable state.
      }
      if (!this.closed) this.timer = setTimeout(scan, 1000);
      this.timer?.unref?.();
    };
    this.timer = setTimeout(scan, 0);
    this.timer.unref?.();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }

  async scan() {
    if (this.closed) return;
    const heads = await this.source.heads();
    // Bound simultaneous runtime preparation. Rotate past blocked or revoked heads.
    for (let i = 0; i < heads.length; i++) {
      if (this.closed || this.active.size >= 8) return;
      const head = heads[this.cursor % heads.length]!;
      this.cursor = (this.cursor + 1) % heads.length;
      if (this.active.has(head.sessionId)) continue;
      this.active.add(head.sessionId);
      // Never let preparation of one runtime block an unrelated Session.
      void this.dispatch(head)
        .catch(() => {}) // Busy, stale or unavailable. Re-read the ledger on the next pass.
        .finally(() => this.active.delete(head.sessionId));
    }
  }

  async dispatch(head: DispatchHead) {
    if (this.closed) return;
    const port = await this.source.authorize(head);
    if (!port) return;
    try {
      const snapshot = await port.queue({ kind: "read" });
      const { sessionId, hostId, generation, version, items } = snapshot;
      const first = items[0];
      if (
        this.closed ||
        sessionId !== head.sessionId ||
        version !== head.version ||
        snapshot.paused ||
        !first?.mine ||
        first.held ||
        first.status !== "queued"
      )
        return;
      const { id } = first;
      const claimed = await port.queue({
        kind: "claim",
        mode: "send",
        id,
        generation,
        expected: version,
      });
      const { token } = claimed;
      if (!token) return;
      let outcome: Extract<Action, { kind: "resolve" }>["outcome"] = "unconfirmed";
      try {
        if (this.closed) {
          outcome = "queued";
          return;
        }
        const status = await port.submit(first, hostId, token);
        if (status === "accepted") outcome = "delivered";
        if (status === "rejected") outcome = "rejected";
      } finally {
        await port.queue({ kind: "resolve", id, generation, token, outcome });
      }
    } finally {
      port.close?.();
    }
  }
}
