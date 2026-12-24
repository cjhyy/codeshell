import { MIMI_CHAT_PAGE_MAX, type MimiChatReadInput } from "@cjhyy/code-shell-pet/browser";

/** The phone app's Mimi entrance (see workbench.ts); kept free of Electron for tests. */
export type MobileMimiChat = (
  message: string,
  mobileApp?: { clientMessageId?: string; accepted?(): void },
) => Promise<{ text: string; suppressReply?: boolean }>;

/**
 * Hands a phone message to Mimi and answers once it reached her. Her reply, or
 * why there is none, is a row of her chat log, which the phone reads like
 * every Mimi window. Rejects only when the message never reached her.
 */
export async function sendMobileMimiMessage(
  body: { message: string; clientMessageId?: unknown },
  deps: {
    chat: MobileMimiChat;
    onLateFailure?(error: unknown): void;
    /**
     * A turn that started from this message finished after the request was
     * answered: Mimi replied, or could not. A message merged into a running
     * reply is answered by that reply, so it reports nothing.
     */
    settled?(outcome: "mimiReply" | "mimiFailed"): void;
  },
): Promise<{ accepted: true }> {
  let accept!: () => void;
  const accepted = new Promise<"accepted">((resolve) => {
    accept = () => resolve("accepted");
  });
  const turn = deps.chat(body.message, {
    ...(typeof body.clientMessageId === "string" && { clientMessageId: body.clientMessageId }),
    accepted: () => accept(),
  });
  // An answer to an open item (a decision prompt) ends without reaching her queue.
  if ((await Promise.race([accepted, turn])) === "accepted")
    turn.then(
      (reply) => {
        if (reply?.suppressReply !== true) deps.settled?.("mimiReply");
      },
      (error) => {
        deps.onLateFailure?.(error);
        deps.settled?.("mimiFailed");
      },
    );
  return { accepted: true };
}

/**
 * The query of GET /api/v1/mobile-workbench/mimi/chat: `beforeSeq` pages
 * toward older rows, `limit` caps the page. Undefined when either is present
 * but not a positive integer.
 */
export function mimiChatPageRequest(query: URLSearchParams): MimiChatReadInput | undefined {
  const input: MimiChatReadInput = {};
  for (const key of ["beforeSeq", "limit"] as const) {
    const raw = query.get(key);
    if (raw === null) continue;
    const value = Number(raw);
    if (!raw.trim() || !Number.isSafeInteger(value) || value <= 0) return undefined;
    input[key] = key === "limit" ? Math.min(value, MIMI_CHAT_PAGE_MAX) : value;
  }
  return input;
}
