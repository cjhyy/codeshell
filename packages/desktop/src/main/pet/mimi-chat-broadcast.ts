import { MIMI_CHAT_CHANGED_METHOD, type MimiChatChange } from "@cjhyy/code-shell-pet/browser";

/** Mimi's chat lines, as each Mimi window receives them. */
export const PET_CHAT_EVENT_CHANNEL = "pet:chat-event";

interface ChatWindow {
  isDestroyed(): boolean;
  webContents: { send(channel: string, payload: unknown): void };
}

/**
 * Forwards every line the Desktop Host wrote to Mimi's chat to each Mimi
 * window and each connected phone. Lines arrive already on disk.
 */
export function connectMimiChatBroadcast(
  listeners: Set<(change: MimiChatChange) => void>,
  targets: {
    windows(): readonly ChatWindow[];
    phones?: { broadcastRaw(line: string): void };
  },
): () => void {
  const listener = (change: MimiChatChange) => {
    const event = { kind: "chat-lines" as const, ...change };
    for (const window of targets.windows())
      if (!window.isDestroyed()) window.webContents.send(PET_CHAT_EVENT_CHANNEL, event);
    targets.phones?.broadcastRaw(
      JSON.stringify({ jsonrpc: "2.0", method: MIMI_CHAT_CHANGED_METHOD, params: change }),
    );
  };
  listeners.add(listener);
  return () => listeners.delete(listener);
}
