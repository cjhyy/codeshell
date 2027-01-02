import { describe, expect, test } from "bun:test";
import {
  createBoundSessionRunner,
  sessionOutcomeStreamOf,
  type BoundExternalSessionRunner,
  type BoundSessionTurnResult,
} from "@cjhyy/code-shell-pet/host";

/** The real runner over the real outcome deriver; only the Host and the worker stream are fakes. */
function harness(
  onTurn?: (turn: BoundSessionTurnResult) => void | Promise<void>,
  options?: Partial<Parameters<typeof createBoundSessionRunner>[2]>,
) {
  const queued: unknown[] = [];
  const turns: BoundSessionTurnResult[] = [];
  const taps = new Set<(line: string, entry?: { sessionId: string; event: unknown }) => void>();
  const sessions = sessionOutcomeStreamOf((listener) => {
    taps.add(listener);
    return () => taps.delete(listener);
  });
  const runner = createBoundSessionRunner(
    sessions,
    (turn) => {
      turns.push(turn);
      return onTurn?.(turn);
    },
    {
      ownerRunFields: async () => ({}),
      queueNative: async (input) => void queued.push(input),
      ...options,
    },
  );
  const emit = (sessionId: string, event: unknown) => {
    for (const tap of taps) tap("", { sessionId, event });
  };
  return { runner, queued, turns, emit };
}

const input = { sessionId: "s-1", text: "继续", clientMessageId: "c" };
const external = (run: BoundExternalSessionRunner["run"]): BoundExternalSessionRunner => ({
  isExternal: (id) => id === "s-codex",
  run,
});

describe("handing a message over", () => {
  test("a native message goes to the Host queue and says what it waits for", async () => {
    const { runner, queued } = harness();
    await runner.queueNextTurn({ ...input, fromOwner: true });
    expect(queued).toEqual([{ ...input, fromOwner: true }]);
    const held = harness(undefined, { queueNative: async () => "已排队，队列已暂停。" });
    expect(await held.runner.queueNextTurn(input)).toContain("暂停");
  });

  test("a refusal is definite before the queue, unknown while it is asked", async () => {
    const refused = harness(undefined, {
      ownerRunFields: async () => {
        throw Error("模型已改变");
      },
    });
    await expect(refused.runner.queueNextTurn(input)).rejects.toMatchObject({
      message: "模型已改变",
      uncertain: false,
    });
    expect(refused.queued).toEqual([]);
    const gone = harness(undefined, {
      queueNative: async () => {
        throw Error("host gone");
      },
    });
    const error = await gone.runner.queueNextTurn(input).catch((reason) => reason);
    expect(error.message).toBe("host gone");
    expect(error.uncertain).toBeUndefined();
  });

  test("an external Session never falls back to a native API", async () => {
    const received: unknown[] = [];
    const message = { ...input, sessionId: "s-codex", fromOwner: true as const };
    for (const [run, expected] of [
      [async () => ({ started: true }), undefined],
      [
        async () => ({ started: false, reason: "External quota unavailable" }),
        { message: "External quota unavailable", uncertain: false },
      ],
      // It failed on the way: the runtime may have the message.
      [
        async () => {
          throw Error("External CLI is not logged in");
        },
        { message: "External CLI is not logged in", uncertain: true },
      ],
    ] as const) {
      const { runner, queued } = harness(undefined, {
        external: external(async (value) => {
          received.push(value);
          return run();
        }),
      });
      const sent = runner.queueNextTurn(message);
      if (expected) await expect(sent).rejects.toMatchObject(expected);
      else await sent;
      expect(queued).toEqual([]);
    }
    expect(received).toEqual([message, message, message]);
  });

  test("an unreadable provider identity sends nothing", async () => {
    const { runner, queued } = harness(undefined, {
      external: {
        isExternal: () => {
          throw new Error("Provider identity is unavailable");
        },
        run: async () => ({ started: true }),
      },
    });
    await expect(runner.queueNextTurn(input)).rejects.toThrow("Provider identity is unavailable");
    expect(queued).toEqual([]);
  });
});

describe("observing the live stream", () => {
  test("the turn's final assistant text is reported once", async () => {
    const { turns, emit } = harness();
    emit("s-1", { type: "stream_request_start", turnNumber: 1 });
    emit("s-1", {
      type: "assistant_message",
      message: { role: "assistant", content: "第一步完成" },
    });
    emit("s-1", {
      type: "assistant_message",
      message: { role: "assistant", content: [{ type: "text", text: "已修复登录问题" }] },
    });
    expect(turns).toEqual([]);
    emit("s-1", { type: "turn_complete", reason: "completed" });
    expect(turns).toHaveLength(1);
    expect(turns[0]!.text).toBe("已修复登录问题");
    expect(turns[0]!.sessionId).toBe("s-1");
  });

  test("child events cannot finish the parent or become an IM reply", async () => {
    const { turns, emit } = harness();
    emit("s-1", { type: "session_started", runId: "parent-run", clientMessageId: "parent-input" });
    emit("s-1", {
      type: "assistant_message",
      agentId: "child-1",
      message: { role: "assistant", content: "child result" },
    });
    emit("s-1", {
      type: "turn_complete",
      agentId: "child-1",
      reason: "completed",
      text: "child result",
    });
    await Promise.resolve();
    expect(turns).toEqual([]);
    emit("s-1", {
      type: "turn_complete",
      runId: "parent-run",
      reason: "completed",
      text: "parent answer",
    });
    expect(turns).toEqual([{ sessionId: "s-1", turnId: "parent-run", text: "parent answer" }]);
  });

  test("completion uses authoritative text and deduplicates its stable run identity", () => {
    const { turns, emit } = harness();
    emit("s-1", { type: "session_started", runId: "run-1", clientMessageId: "input-1" });
    emit("s-1", {
      type: "assistant_message",
      message: { role: "assistant", content: "intermediate progress" },
    });
    const final = {
      type: "turn_complete",
      runId: "run-1",
      reason: "completed",
      text: "final answer",
    };
    emit("s-1", final);
    emit("s-1", final);
    expect(turns).toEqual([{ sessionId: "s-1", turnId: "run-1", text: "final answer" }]);
  });

  test("failed publication can retry the same completion instead of being marked delivered", async () => {
    let attempts = 0;
    const { turns, emit } = harness(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("outbox unavailable");
    });
    const final = {
      type: "turn_complete",
      runId: "retry-run",
      reason: "completed",
      text: "answer",
    };
    emit("s-1", final);
    await Promise.resolve();
    await Promise.resolve();
    emit("s-1", final);
    emit("s-1", final);
    await Promise.resolve();
    await Promise.resolve();
    emit("s-1", final);
    expect(attempts).toBe(2);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.turnId).toBe(turns[1]!.turnId);
  });

  test("a failed or stopped turn reports its status without leaking raw errors or progress", () => {
    const { turns, emit } = harness();
    for (const reason of ["model_error", "aborted_streaming"]) {
      emit("s-1", { type: "session_started", runId: reason });
      emit("s-1", {
        type: "assistant_message",
        message: { role: "assistant", content: "intermediate progress" },
      });
      emit("s-1", { type: "error", error: "private provider details" });
      emit("s-1", { type: "turn_complete", runId: reason, reason });
    }
    expect(turns).toHaveLength(2);
    expect(turns[0]!.text).toContain("执行失败");
    expect(turns[1]!.text).toContain("已停止");
    expect(turns.some((turn) => /private|intermediate/.test(turn.text))).toBe(false);
  });

  test("an empty final answer does not send an earlier progress update", () => {
    const { turns, emit } = harness();
    emit("s-1", { type: "session_started", runId: "run-empty" });
    emit("s-1", { type: "assistant_message", message: { role: "assistant", content: "checking" } });
    emit("s-1", { type: "turn_complete", runId: "run-empty", reason: "completed", text: "" });
    expect(turns).toEqual([]);
  });

  test("a late completion from an old run does not take its successor's identity", async () => {
    const { turns, emit } = harness();
    emit("s-1", { type: "session_started", runId: "old-run", clientMessageId: "old-input" });
    emit("s-1", {
      type: "turn_complete",
      runId: "old-run",
      reason: "completed",
      text: "old answer",
    });
    emit("s-1", { type: "session_started", runId: "new-run", clientMessageId: "new-input" });
    emit("s-1", {
      type: "turn_complete",
      runId: "old-run",
      reason: "completed",
      text: "old answer",
    });
    emit("s-1", {
      type: "turn_complete",
      reason: "completed",
      text: "new answer",
    });
    expect(turns.map((turn) => turn.turnId)).toEqual(["old-run", "new-run"]);
  });

  test("a turn that produced no text reports nothing", async () => {
    const { turns, emit } = harness();
    emit("s-1", { type: "stream_request_start", turnNumber: 1 });
    emit("s-1", { type: "turn_complete", reason: "completed" });
    expect(turns).toEqual([]);
  });

  test("tool output never reaches the conversation", async () => {
    const { turns, emit } = harness();
    emit("s-1", { type: "stream_request_start", turnNumber: 1 });
    emit("s-1", { type: "tool_use_start", toolCall: { name: "Read" } });
    emit("s-1", { type: "text_delta", text: "partial" });
    emit("s-1", {
      type: "assistant_message",
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
    });
    emit("s-1", { type: "turn_complete", reason: "completed" });
    expect(turns.map((turn) => turn.text)).toEqual(["done"]);
  });
});
