import { expect, test } from "bun:test";
import { WorkerStreamLag } from "./worker-stream-lag";

const delta = (timestamp: number) => ({ type: "text_delta", text: "x", timestamp });

test("text that reaches Main late is reported once per burst with what was silent", () => {
  const lag = new WorkerStreamLag(() => 7);
  expect(lag.observe("a", delta(1_000), 1_050)).toBeUndefined();
  // A long silence, then everything the worker produced meanwhile.
  expect(lag.observe("a", delta(2_000), 300_000)).toEqual({
    sessionId: "a",
    lagMs: 298_000,
    workerSilentMs: 298_950,
    mainBlockedMs: 7,
  });
  expect(lag.observe("a", delta(3_000), 300_001)).toBeUndefined();
  // Another Session is judged by itself; the worker was not silent here.
  expect(lag.observe("b", delta(3_000), 300_002)).toMatchObject({ workerSilentMs: 1 });
  expect(lag.observe("a", delta(4_000), 331_000)).toMatchObject({ lagMs: 327_000 });
});

test("events that legitimately carry an older time are not lag", () => {
  const lag = new WorkerStreamLag(() => 0);
  expect(lag.observe("a", { type: "assistant_message", timestamp: 1 }, 900_000)).toBeUndefined();
  expect(lag.observe("a", { type: "text_delta", text: "x" }, 900_000)).toBeUndefined();
  expect(lag.observe("a", null, 900_000)).toBeUndefined();
});

test("a blocked Main is measured", async () => {
  const lag = new WorkerStreamLag();
  await new Promise((resolve) => setTimeout(resolve, 600));
  const until = performance.now() + 1_500;
  while (performance.now() < until);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const report = lag.observe("a", delta(1), 60_000);
  expect(report!.mainBlockedMs).toBeGreaterThan(900);
});
