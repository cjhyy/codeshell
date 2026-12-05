import type { Message } from "../types.js";

/** The instruction head is rebuilt for each run. Keep all transcript messages. */
export function stripInjectedContextMessages(
  messages: Message[],
  userContextMsg: Message | null,
): Message[] {
  return messages.slice(userContextMsg && messages[0] === userContextMsg ? 1 : 0);
}
