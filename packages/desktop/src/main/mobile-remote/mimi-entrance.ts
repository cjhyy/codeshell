/** The phone app's Mimi entrance (see workbench.ts); kept free of Electron for tests. */
export type MobileMimiChat = (
  message: string,
  mobileApp?: { clientMessageId?: string; accepted?(): void },
) => Promise<{ text: string; suppressReply?: boolean }>;

export interface MobileMimiReply {
  text: string;
  queued: boolean;
  /** Newer desktops: the message reached Mimi; the reply is in Mimi's Session. */
  accepted?: true;
  sessionId?: string;
}

/** Phone-chosen ids (see runMobileAppTurn); anything else is never looked up. */
const MOBILE_CLIENT_MESSAGE_ID = /^mobile-[A-Za-z0-9_-]{8,100}$/;

export type MobileMimiReplyStatus =
  | { status: "pending" }
  | { status: "done"; text: string; queued: boolean }
  | { status: "failed" }
  | { status: "unknown" };

/**
 * The final text of recent accepted phone turns, by the phone's own message id.
 * Only a safety net for a phone whose read-only view of Mimi's Session failed:
 * the Session remains the normal display. Bounded and in memory only.
 */
export class MobileMimiReplies {
  private readonly entries = new Map<
    string,
    { value: MobileMimiReplyStatus; settledAt?: number }
  >();
  constructor(
    private readonly limit = 64,
    private readonly ttlMs = 30 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  track(clientMessageId: unknown, turn: Promise<{ text: string; suppressReply?: boolean }>): void {
    if (typeof clientMessageId !== "string" || !MOBILE_CLIENT_MESSAGE_ID.test(clientMessageId))
      return;
    const entry: { value: MobileMimiReplyStatus; settledAt?: number } = {
      value: { status: "pending" },
    };
    this.entries.delete(clientMessageId);
    this.entries.set(clientMessageId, entry);
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    const settle = (value: MobileMimiReplyStatus) => {
      entry.value = value;
      entry.settledAt = this.now();
    };
    turn.then(
      (reply) =>
        settle({
          status: "done",
          text: typeof reply?.text === "string" ? reply.text : "",
          queued: reply?.suppressReply === true,
        }),
      () => settle({ status: "failed" }),
    );
  }

  lookup(clientMessageId: unknown): MobileMimiReplyStatus {
    const now = this.now();
    for (const [id, entry] of this.entries)
      if (entry.settledAt !== undefined && now - entry.settledAt > this.ttlMs)
        this.entries.delete(id);
    if (typeof clientMessageId !== "string") return { status: "unknown" };
    return this.entries.get(clientMessageId)?.value ?? { status: "unknown" };
  }
}

/**
 * Newer phones send `ack: "accepted"`, read the reply from Mimi's Session and
 * only need to know the message arrived. Older phones send neither field and
 * wait for {text, queued} exactly as before. Rejects only before acceptance.
 */
export async function sendMobileMimiMessage(
  body: { message: string; ack?: unknown; clientMessageId?: unknown },
  deps: {
    chat: MobileMimiChat;
    mimiSessionId(): Promise<string | undefined>;
    onLateFailure?(error: unknown): void;
    /** Keeps the accepted turn's final text for the phone's fallback lookup. */
    replies?: MobileMimiReplies;
    /**
     * An accepted turn finished after the phone stopped waiting on this request:
     * Mimi answered, or could not. A queued reply answers later, elsewhere.
     */
    settled?(outcome: "mimiReply" | "mimiFailed"): void;
  },
): Promise<MobileMimiReply> {
  const ackOnAccept = body.ack === "accepted";
  let accept!: () => void;
  const accepted = new Promise<"accepted">((resolve) => {
    accept = () => resolve("accepted");
  });
  const turn = deps.chat(body.message, {
    ...(typeof body.clientMessageId === "string" && { clientMessageId: body.clientMessageId }),
    accepted: () => accept(),
  });
  if (!ackOnAccept) {
    const reply = await turn;
    return { text: reply.text, queued: reply.suppressReply === true };
  }
  const reply = await Promise.race([accepted, turn]);
  if (reply === "accepted") {
    // The turn continues in Mimi's Session; a later failure is not this
    // request's to report.
    turn.then(
      (reply) => {
        if (reply?.suppressReply !== true) deps.settled?.("mimiReply");
      },
      (error) => {
        deps.onLateFailure?.(error);
        deps.settled?.("mimiFailed");
      },
    );
    deps.replies?.track(body.clientMessageId, turn);
  }
  const sessionId = await deps.mimiSessionId();
  return {
    text: reply === "accepted" ? "" : reply.text,
    queued: reply !== "accepted" && reply.suppressReply === true,
    accepted: true,
    ...(sessionId && { sessionId }),
  };
}
