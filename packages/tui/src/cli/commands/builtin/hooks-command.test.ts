import { expect, test } from "bun:test";
import { ErrorCodes } from "@cjhyy/code-shell-core";
import type { CommandContext } from "../registry.js";
import { CommandRegistry } from "../registry.js";
import { utilityCommands } from "./utility-commands.js";

async function list(input: string, query: (type: string, id?: string) => Promise<unknown>) {
  const commands = new CommandRegistry();
  commands.registerAll(utilityCommands);
  const messages: string[] = [];
  const ctx = {
    sessionId: "current",
    client: { query },
    addStatus: (text: string) => messages.push(text),
  };
  await commands.dispatch(input, ctx as unknown as CommandContext);
  return messages;
}

test("the command displays registered callbacks in execution order with terminal-safe labels", async () => {
  const output = await list("/hooks", async (type, id) => {
    expect([type, id]).toEqual(["hooks", "current"]);
    return {
      data: [
        {
          event: "on_stop",
          handlers: ["plugin:fixture:Stop", "settings shell hook", "custom\u001b[2J\nname"],
        },
      ],
    };
  });
  expect(output).toEqual([
    "Session hooks (3):\n  on_stop: plugin:fixture:Stop, settings shell hook, custom name",
  ]);
});

test("a fresh session shows workspace hooks, and an explicit workspace request skips the session", async () => {
  const calls: Array<string | undefined> = [];
  const query = async (_type: string, id?: string) => {
    calls.push(id);
    if (id) throw Object.assign(new Error("missing"), { code: ErrorCodes.SessionNotFound });
    return { data: [] };
  };
  expect(await list("/hooks", query)).toEqual(["Workspace has no registered hooks."]);
  expect(await list("/hooks workspace", query)).toEqual(["Workspace has no registered hooks."]);
  expect(calls).toEqual(["current", undefined, undefined]);
});

test("a closed session reports the original worker error and does not query another scope", async () => {
  let calls = 0;
  const query = async () => {
    calls++;
    throw Object.assign(new Error("session closed"), { code: ErrorCodes.SessionClosed });
  };
  expect(await list("/hooks", query)).toEqual(["Cannot list hooks: session closed"]);
  expect(await list("/hooks unknown", query)).toEqual(["Usage: /hooks [workspace]"]);
  expect(calls).toBe(1);
});
