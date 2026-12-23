import { expect, test } from "bun:test";
import { ChatSessionManager, Engine } from "@cjhyy/code-shell-core";
import { openLocalSession } from "@cjhyy/code-shell-host/session-v2";
import { connectLocalSession } from "@cjhyy/code-shell-session-client";
import { createTerminalComposition } from "./terminal-composition.js";

test("TUI receives acceptance before completion and reuses the selected local session", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const engine = new Engine({
    llm: { provider: "openai", model: "test", apiKey: "test" },
    composition: createTerminalComposition(),
    settingsScope: "isolated",
  });
  // Only the engine run is a fixture. The protocol, lane and SDK are real.
  engine.run = async (task, options) => {
    calls.push(task);
    if (task === "first") await held;
    const sessionId = options!.sessionId!;
    options?.onStream?.({ type: "turn_complete", reason: "completed" });
    return {
      text: task,
      sessionId,
      reason: "completed",
      turnCount: 1,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    };
  };
  const chatManager = new ChatSessionManager({
    runtime: {} as never,
    engineFactory: () => engine,
    maxSessions: 1,
  });
  const { port, shutdown } = openLocalSession({ chatManager });
  const client = connectLocalSession(port);
  const sessionId = "terminal-resumed";
  const completed: string[] = [];
  client.onStreamEvent((line) => {
    if (line.event.type === "turn_complete") completed.push(line.sessionId);
  });
  try {
    const cancelled = client.submitInput({ sessionId, task: "never delivered" });
    const stop = client.cancel(sessionId);
    expect(await cancelled.acceptance).toBe("rejected");
    await expect(cancelled.completion).rejects.toMatchObject({ code: "SESSION_COMMAND_STOPPED" });
    await stop;
    const first = client.submitInput({ sessionId, task: "first" });
    expect(await first.acceptance).toBe("accepted");
    expect(completed).toEqual([]);
    release();
    expect(await first.completion).toMatchObject({ text: "first", sessionId });
    expect(await client.run("second", sessionId)).toMatchObject({ text: "second", sessionId });
    expect(completed).toEqual([sessionId, sessionId]);
    expect(calls).toEqual(["first", "second"]);
  } finally {
    release();
    await shutdown();
    client.close();
  }
});
