import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { runBunTestShard } from "../../scripts/bun-test-completion.mjs";

// Keep the controlled runtime, provider registry and loopback guard out of
// every other test in the directory batch. Verify the child JUnit report too.
test("paired mobile V2 and Goal producers complete the native and managed cases", async () => {
  const result = await runBunTestShard(
    ["--timeout", "30000", "apps/mobile/scripts/phone-goal.fixture.ts"],
    { cwd: resolve(import.meta.dir, "../..") },
  );
  expect(result.skipped).toBe(0);
  expect(result.tests).toBeGreaterThanOrEqual(16);
}, 60_000);
