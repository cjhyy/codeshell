import { describe, expect, it } from "bun:test";
import type { Message } from "../types.js";
import { stripInjectedContextMessages } from "./injected-context-cache.js";

describe("stripInjectedContextMessages", () => {
  it("removes the exact instruction head and keeps all transcript messages", () => {
    const userContext: Message = { role: "user", content: "same" };
    const equalButDurable: Message = { role: "user", content: "same" };
    const reminder: Message = { role: "user", content: "current runtime status" };
    const messages = [userContext, equalButDurable, { role: "assistant", content: "answer" } as Message, reminder];

    expect(stripInjectedContextMessages(messages, userContext)).toEqual([
      equalButDurable,
      { role: "assistant", content: "answer" },
      reminder,
    ]);
    expect(messages).toHaveLength(4);
  });

  it("keeps a user-context object that is no longer the first message", () => {
    const userContext: Message = { role: "user", content: "context" };
    const first: Message = { role: "user", content: "real" };
    expect(stripInjectedContextMessages([first, userContext], userContext)).toEqual([
      first,
      userContext,
    ]);
  });
});
