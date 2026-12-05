import { expect, test } from "bun:test";
import { reviewFingerprint, reviewPatch } from "./independent-review.js";

const evidence = [
  {
    rootId: "root-a",
    diff: [
      "diff --git a/test.ts b/test.ts",
      "--- a/test.ts",
      "+++ b/test.ts",
      "@@ -20,1 +20,1 @@",
      "-before",
      "+after",
    ].join("\n"),
  },
];

test("independent review accepts only references to patch lines sent in that batch", async () => {
  const result = await reviewPatch({
    sessionId: "fixture-review",
    evidence,
    signal: new AbortController().signal,
    assertCurrent() {},
    async infer(prompt) {
      const { hunks } = JSON.parse(prompt);
      expect(hunks[0].lines[1].newLine).toBe(20);
      const finding = { priority: "P2", title: "Issue", scenario: "Trigger", remedy: "Repair" };
      return JSON.stringify([
        { ...finding, ref: hunks[0].lines[1].ref },
        { ...finding, ref: 999 },
      ]);
    },
  });
  expect(result.fingerprint).toBe(reviewFingerprint(evidence));
  expect(result.completedBatches).toBe(1);
  expect(result.findings).toEqual([
    {
      priority: "P2",
      title: "Issue",
      scenario: "Trigger",
      remedy: "Repair",
      rootId: "root-a",
      path: "test.ts",
      line: 20,
      side: "after",
    },
  ]);
});

test("independent review propagates cancellation during model inference", async () => {
  const controller = new AbortController();
  await expect(
    reviewPatch({
      sessionId: "fixture-review",
      evidence,
      signal: controller.signal,
      assertCurrent() {},
      async infer() {
        controller.abort(new Error("Fixture cancelled"));
        return "[]";
      },
    }),
  ).rejects.toThrow("Fixture cancelled");
});
