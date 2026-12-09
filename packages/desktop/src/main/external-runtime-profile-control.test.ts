import { expect, test } from "bun:test";
import { ExternalRuntimeProfileControl } from "./external-runtime-profile-control.js";

const nextTick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

test("a committed reply interrupts after returning the tool result and completes once", async () => {
  let interrupted = 0;
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 6 },
    () => true,
    async () => {
      interrupted++;
    },
  );
  expect(
    await control.runTool(async () => {
      control.runYield.request("reply_committed");
      return "accepted";
    }),
  ).toBe("accepted");
  expect(interrupted).toBe(0);
  await nextTick();
  expect(interrupted).toBe(1);
  expect(control.terminalReason("aborted_tools")).toBe("completed");
  await expect(control.runTool(async () => "repeat")).rejects.toThrow("already committed");
  await nextTick();
  expect(interrupted).toBe(1);
});

test("a manager's tool budget refuses the next invocation and terminates the provider", async () => {
  let invoked = 0,
    interrupted = 0;
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 2 },
    () => true,
    async () => {
      interrupted++;
    },
  );
  await control.runTool(async () => {
    invoked++;
  });
  await control.runTool(async () => {
    invoked++;
  });
  await expect(
    control.runTool(async () => {
      invoked++;
    }),
  ).rejects.toThrow("limit");
  await nextTick();
  expect(invoked).toBe(2);
  expect(interrupted).toBe(1);
  expect(control.terminalReason("aborted_streaming")).toBe("max_turns");
});

test("a stale or user-cancelled turn cannot interrupt or relabel its successor", async () => {
  let current = true,
    interrupted = 0;
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 6 },
    () => current,
    async () => {
      interrupted++;
    },
  );
  await control.runTool(async () => {
    control.runYield.request("reply_committed");
  });
  current = false;
  await nextTick();
  expect(interrupted).toBe(0);
  expect(control.terminalReason("aborted_streaming")).toBe("aborted_streaming");
});

test("a spent budget still lets the reserved reply tool answer once", async () => {
  let interrupted = 0;
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 2, finalReplyToolNames: ["GatewayReply"] },
    () => true,
    async () => {
      interrupted++;
    },
  );
  await control.runTool(async () => "list", "Sessions");
  await control.runTool(async () => "describe", "Sessions");
  await nextTick();
  expect(interrupted).toBe(0);
  await expect(control.runTool(async () => "describe", "Sessions")).rejects.toThrow(
    "Call GatewayReply now",
  );
  await nextTick();
  expect(interrupted).toBe(0);
  expect(
    await control.runTool(async () => {
      control.runYield.request("reply_committed");
      return "accepted";
    }, "GatewayReply"),
  ).toBe("accepted");
  await nextTick();
  expect(interrupted).toBe(1);
  expect(control.terminalReason("aborted_tools")).toBe("completed");
});

test("a spent budget ends the turn when the manager keeps calling other tools", async () => {
  let invoked = 0,
    interrupted = 0;
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 1, finalReplyToolNames: ["GatewayReply"] },
    () => true,
    async () => {
      interrupted++;
    },
  );
  await control.runTool(async () => invoked++, "Sessions");
  const limit = ExternalRuntimeProfileControl.REFUSALS_BEFORE_STOP;
  for (let i = 0; i < limit; i++)
    await expect(control.runTool(async () => invoked++, "Sessions")).rejects.toThrow("used up");
  await nextTick();
  expect(interrupted).toBe(0);
  await expect(control.runTool(async () => invoked++, "Sessions")).rejects.toThrow("limit");
  await nextTick();
  expect(invoked).toBe(1);
  expect(interrupted).toBe(1);
  expect(control.terminalReason("completed")).toBe("max_turns");
});

test("one parallel batch past the budget is refused without cutting the model off", async () => {
  // Codex sends several calls in one response; all of them are refused before
  // the model reads any refusal, so none of them may end the turn.
  let interrupted = 0;
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 1, finalReplyToolNames: ["GatewayReply"] },
    () => true,
    async () => {
      interrupted++;
    },
  );
  await control.runTool(async () => undefined, "Sessions");
  const batch = await Promise.allSettled(
    Array.from({ length: 5 }, () => control.runTool(async () => undefined, "Sessions")),
  );
  await nextTick();
  expect(batch.every((item) => item.status === "rejected")).toBe(true);
  expect(interrupted).toBe(0);
  await control.runTool(async () => "sent", "GatewayReply");
  await nextTick();
  expect(interrupted).toBe(1);
});

test("a text-reply route is told to answer in text and completes when it does", async () => {
  let interrupted = 0;
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 1, finalReplyToolNames: ["GatewayReply"], replyAsText: () => true },
    () => true,
    async () => {
      interrupted++;
    },
  );
  await control.runTool(async () => undefined, "Sessions");
  const refusal = control.runTool(async () => undefined, "Sessions");
  await expect(refusal).rejects.toThrow("normal assistant text");
  await expect(refusal).rejects.not.toThrow("Call GatewayReply");
  await nextTick();
  expect(interrupted).toBe(0);
  // The provider ended on its own after writing the answer.
  expect(control.terminalReason("completed")).toBe("completed");
  // An interruption is still not an answer.
  expect(control.terminalReason("aborted_streaming")).toBe("max_turns");
});

test("a text-reply route that keeps calling tools still ends as max_turns", async () => {
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 1, replyAsText: () => true },
    () => true,
    async () => {},
  );
  await control.runTool(async () => undefined, "Sessions");
  for (let i = 0; i <= ExternalRuntimeProfileControl.REFUSALS_BEFORE_STOP; i++)
    await expect(control.runTool(async () => undefined, "Sessions")).rejects.toThrow();
  expect(control.terminalReason("completed")).toBe("max_turns");
});

test("a spent budget without a committed final reply still reports max_turns", async () => {
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 1, finalReplyToolNames: ["GatewayReply"] },
    () => true,
    async () => {},
  );
  await control.runTool(async () => undefined, "Sessions");
  await expect(control.runTool(async () => "rejected", "GatewayReply")).resolves.toBe("rejected");
  expect(control.terminalReason("completed")).toBe("max_turns");
});

test("a refused host tool call returns an error result the model can read", async () => {
  const control = new ExternalRuntimeProfileControl(
    { maxToolCalls: 1, finalReplyToolNames: ["GatewayReply"] },
    () => true,
    async () => {},
  );
  await control.call("call-1", "Sessions", async () => ({
    id: "call-1",
    toolName: "Sessions",
  }));
  expect(
    await control.call("call-2", "Sessions", async () => ({
      id: "call-2",
      toolName: "Sessions",
    })),
  ).toMatchObject({
    id: "call-2",
    toolName: "Sessions",
    isError: true,
    error: expect.stringContaining("Call GatewayReply now"),
  });
});
