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
    turn.catch((error) => deps.onLateFailure?.(error));
  }
  const sessionId = await deps.mimiSessionId();
  return {
    text: reply === "accepted" ? "" : reply.text,
    queued: reply !== "accepted" && reply.suppressReply === true,
    accepted: true,
    ...(sessionId && { sessionId }),
  };
}
