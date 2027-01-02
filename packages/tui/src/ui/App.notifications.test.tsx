import { expect, test } from "bun:test";
import { ChatSessionManager, Engine } from "@cjhyy/code-shell-core";
import { notificationQueue } from "@cjhyy/code-shell-core/internal";
import { openLocalSession } from "@cjhyy/code-shell-host/session-v2";
import { connectLocalSession } from "@cjhyy/code-shell-session-client";
import React, { act } from "react";
import { flush, mount } from "../../../../tests/render-fixtures.js";
import { createTerminalComposition } from "../cli/commands/terminal-composition.js";
import { App } from "./App.js";
import { chatStore } from "./store.js";

test.each([true, false])(
  "background wake belongs to the local service (Esc = %s)",
  async (stop) => {
    const sid = "terminal-wake-" + stop;
    const tasks: string[] = [];
    const engine = new Engine({
      llm: { provider: "openai", model: "test", apiKey: "test" },
      composition: createTerminalComposition(),
      settingsScope: "isolated",
    });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    engine.run = async (task, opts) => {
      tasks.push(task);
      opts?.onStream?.({
        type: "session_started",
        sessionId: sid,
        runId: "wake-" + tasks.length,
        promptTokens: 0,
      });
      started();
      if (stop && task === "first" && !opts?.signal?.aborted) {
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      const reason = opts?.signal?.aborted ? "aborted_streaming" : "completed";
      opts?.onStream?.({ type: "turn_complete", reason });
      return {
        text: "ok",
        sessionId: sid,
        reason,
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
    const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const saved = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = true;
    let h: ReturnType<typeof mount> | undefined;
    try {
      await act(async () => {
        h = mount(
          <App
            client={client}
            model="test"
            effort="medium"
            maxTurns={4}
            cwd={process.env.CODE_SHELL_TEST_HOME!}
            maxContextTokens={16000}
            sessionId={sid}
            prefill="first"
          />,
        );
        await flush();
      });
      await act(async () => {
        h!.stdin.write("\r");
        await ready;
        await flush();
      });
      await act(async () => {
        if (stop) h!.stdin.write("\x1b[27u");
        await flush();
        await chatManager.get(sid)?.settled;
      });
      expect(chatManager.get(sid)?.wasCancelledSinceLastTurn()).toBe(stop);
      await act(async () => {
        notificationQueue.enqueue(
          {
            agentId: "a1",
            description: "check",
            status: "completed",
            finalText: "done",
            enqueuedAt: Date.now(),
          },
          sid,
        );
        await flush();
        await flush();
        await chatManager.get(sid)?.settled;
      });
      if (stop) {
        expect(tasks).toEqual(["first"]);
        expect(notificationQueue.getSnapshot(sid)).toHaveLength(1);
      } else {
        expect(tasks).toHaveLength(2);
        expect(tasks[1]).toContain("background-agents-completed");
        expect(tasks[1]).toContain("system-reminder");
      }
    } finally {
      await act(async () => h?.unmount());
      if (saved === undefined) delete env.IS_REACT_ACT_ENVIRONMENT;
      else env.IS_REACT_ACT_ENVIRONMENT = saved;
      await shutdown();
      client.close();
      notificationQueue.drainAll(sid);
      chatStore.clear();
    }
  },
);
