import { expect, test } from "bun:test";
import { sessionStatus } from "@cjhyy/code-shell-core/session-v2";
import { liveContext } from "./session-live-output.js";

type Usage = Parameters<typeof liveContext>[1];
const usage = (fields: object) => ({ type: "usage_update", ...fields }) as Usage;

test("a request reading sets the context in use and the submission's cache counts", () => {
  const context = liveContext(
    undefined,
    usage({ promptTokens: 1200, cacheReadTokens: 800, cacheCreationTokens: 50 }),
  );
  expect(context).toEqual({
    promptTokens: 1200,
    cacheReadTokens: 800,
    cacheCreationTokens: 50,
    singleTurnPromptTokens: 1200,
    singleTurnCacheReadTokens: 800,
    singleTurnCacheCreationTokens: 50,
  });
  expect(sessionStatus.shape.context.safeParse(context).success).toBe(true);
});

test("a boundary heartbeat with only totals keeps the last context reading", () => {
  const before = liveContext(undefined, usage({ promptTokens: 1200, cacheReadTokens: 800 }));
  const after = liveContext(
    before,
    usage({ promptTokens: 9999, cumulativePromptTokens: 5000, cumulativeCacheReadTokens: 3000 }),
  );
  expect(after.promptTokens).toBe(1200);
  expect(after.cumulativePromptTokens).toBe(5000);
  expect(after.cumulativeCacheReadTokens).toBe(3000);
});

test("a zero or missing prompt count is not a reading and never fails the status schema", () => {
  const before = liveContext(undefined, usage({ promptTokens: 1200 }));
  expect(liveContext(before, usage({ promptTokens: 0 })).promptTokens).toBe(1200);
  const missing = liveContext(before, usage({ cacheReadTokens: 10 }));
  expect(missing.promptTokens).toBe(1200);
  expect(sessionStatus.shape.context.safeParse(missing).success).toBe(true);
  expect(sessionStatus.shape.context.safeParse(liveContext(undefined, usage({}))).success).toBe(
    true,
  );
});

test("legacy session aliases fill the cumulative totals", () => {
  const context = liveContext(
    undefined,
    usage({ promptTokens: 10, sessionPromptTokens: 70, sessionCacheReadTokens: 40 }),
  );
  expect(context).toMatchObject({ cumulativePromptTokens: 70, cumulativeCacheReadTokens: 40 });
});

test("a compaction of the Session's context lowers the reading; a child's does not", async () => {
  const { SessionLiveSource } = await import("./session-live-output.js");
  const source = new SessionLiveSource();
  source.publish("s", { type: "usage_update", promptTokens: 90_000, cacheReadTokens: 1 });
  source.publish("s", {
    type: "context_compact",
    strategy: "summary",
    before: 1,
    after: 20_000,
    agentId: "child",
  });
  expect(source.tail("s")?.runtime.context?.promptTokens).toBe(90_000);
  source.publish("s", {
    type: "context_compact",
    strategy: "summary",
    before: 90_000,
    after: 20_000,
  });
  expect(source.tail("s")?.runtime.context).toMatchObject({
    promptTokens: 20_000,
    cacheReadTokens: 1,
  });
  // A zero-token abort-time reading leaves the status valid and the reading kept.
  source.publish("s", { type: "usage_update", promptTokens: 0 });
  expect(source.tail("s")?.runtime.context?.promptTokens).toBe(20_000);
});

// Moved from the renderer's compactFeedback: the ring keeps the fixed prompt
// baseline after a manual compaction.
for (const [name, current, compact, expected] of [
  ["keeps the fixed prompt baseline", 60_000, { before: 45_000, after: 20_000 }, 35_000],
  ["never invents a negative baseline", 30_000, { before: 45_000, after: 20_000 }, 20_000],
  ["ignores invalid compaction counts", 10, { before: -1, after: Number.NaN }, 10],
] as const)
  test(`compaction ${name}`, async () => {
    const { SessionLiveSource } = await import("./session-live-output.js");
    const source = new SessionLiveSource();
    source.publish("s", { type: "usage_update", promptTokens: current });
    source.publish("s", { type: "context_compact", strategy: "summary", ...compact });
    expect(source.tail("s")?.runtime.context?.promptTokens).toBe(expected);
  });
