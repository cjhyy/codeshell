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
  /** The turn this Session is running, where its runtime can read a message meanwhile. */
  running?(): string | undefined;
  /** Hand one message to that turn. `queueOnly`: it stays queued, the turn only
   * learns that something waits. `pending`: read at the turn's next step. */
  append?(item: DispatchItem, runId: string, queueOnly: boolean): Promise<Insertion>;
};
type Insertion = "inserted" | "pending" | "queued" | "stale" | "unsupported" | "unknown";
type Port = Pick<QueueDispatchPort, "queue" | "running">;
/** A message in the running turn. The turn ends the claim: read, or handed back. */
type Inserted = {
  port: Port;
  sessionId: string;
  runId: string;
  ended: number;
  claim: { id: string; generation: string; token: string };
};
/** Scans without the turn before its silence about a message is taken as unknown. */
const SILENT_SCANS = 5;
const RETRY_MS = 3000;
const MAX_TRIES = 5;

/** What a running turn may read by itself. A Goal answer or a summary needs its own turn. */
const insertable = ({ deliver, text, payload }: DispatchItem) =>
  deliver === "current" && !!text.trim() && !payload?.goalReplyKey && !payload?.suppressGoal;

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
  private inserted: Inserted[] = [];
  /** What the running turn of a Session was already offered. */
  private readonly offers = new Map<
    string,
    { runId: string; items: Map<string, { tries: number; next: number }> }
  >();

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
    await this.settleInserted();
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

  /** A turn that ended normally has answered for every message in it. Only one
   * that broke off leaves a claim, and nobody can tell then: the person decides. */
  private async settleInserted() {
    for (const entry of [...this.inserted]) {
      if (entry.port.running?.() === entry.runId) continue;
      if (++entry.ended < SILENT_SCANS) continue;
      this.inserted = this.inserted.filter((other) => other !== entry);
      await entry.port
        .queue({ kind: "resolve", ...entry.claim, outcome: "unconfirmed" })
        .catch(() => {}); // Already answered.
    }
  }

  private async insert(
    { sessionId }: DispatchHead,
    port: Port & Required<Pick<QueueDispatchPort, "append">>,
    runId: string,
  ) {
    let snapshot = await port.queue({ kind: "read" });
    if (snapshot.sessionId !== sessionId || snapshot.paused) return;
    let offers = this.offers.get(sessionId);
    if (offers?.runId !== runId) this.offers.set(sessionId, (offers = { runId, items: new Map() }));
    let queueOnly = false;
    for (const { id } of snapshot.items) {
      if (this.closed || port.running?.() !== runId) return;
      const item = snapshot.items.find((entry) => entry.id === id);
      if (!item || item.status === "rejected") continue;
      if (!item.mine || item.held) return;
      // With the turn already, or of unknown fate. Neither is ever offered again.
      if (item.status !== "queued") continue;
      // Nothing may overtake a message that waits for a turn of its own.
      if (!insertable(item)) queueOnly = true;
      const offer = offers.items.get(id) ?? { tries: 0, next: 0 };
      if (offer.tries >= MAX_TRIES || offer.next > Date.now()) {
        queueOnly = true;
        continue;
      }
      offers.items.set(id, offer);
      offer.tries++;
      offer.next = Date.now() + RETRY_MS;
      if (queueOnly) {
        offer.tries = MAX_TRIES;
        await port.append(item, runId, true);
        continue;
      }
      const { generation, version } = snapshot;
      // Stored before the runtime can have it, so no restart delivers it twice.
      snapshot = await port.queue({
        kind: "claim",
        mode: "offer",
        id,
        generation,
        expected: version,
      });
      const { token } = snapshot;
      if (!token) return;
      const claim = { id, generation, token };
      const answer = await port.append(item, runId, false).catch(() => "unknown" as const);
      if (answer === "pending") {
        const { queue, running } = port;
        this.inserted.push({ port: { queue, running }, sessionId, runId, ended: 0, claim });
        continue;
      }
      const waits = answer === "queued" || answer === "unsupported";
      if (waits) offer.tries = MAX_TRIES;
      if (waits || answer === "stale") queueOnly = true;
      snapshot = await port
        .queue({
          kind: "resolve",
          ...claim,
          outcome:
            answer === "inserted" ? "delivered" : answer === "unknown" ? "unconfirmed" : "queued",
        })
        .catch(() => port.queue({ kind: "read" }));
    }
  }

  async dispatch(head: DispatchHead) {
    if (this.closed) return;
    const port = await this.source.authorize(head);
    if (!port) return;
    try {
      const runId = port.append && port.running?.();
      if (!runId) this.offers.delete(head.sessionId);
      if (runId) return await this.insert(head, { ...port, append: port.append! }, runId);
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
