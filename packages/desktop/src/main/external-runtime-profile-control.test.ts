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
  await expect(control.runTool(async () => invoked++, "Sessions")).rejects.toThrow("used up");
  await expect(control.runTool(async () => invoked++, "Sessions")).rejects.toThrow("limit");
  await nextTick();
  expect(invoked).toBe(1);
  expect(interrupted).toBe(1);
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
