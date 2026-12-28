import { expect, test } from "bun:test";
import { recheckFinding, reviewFingerprint, reviewPatch } from "./independent-review.js";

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

test("a reviewer reply with a long gap in it does not take long to read", async () => {
  let replied = 0;
  const result = await reviewPatch({
    sessionId: "fixture-review",
    evidence,
    signal: new AbortController().signal,
    assertCurrent() {},
    async infer() {
      replied = performance.now();
      return "```json\n[" + " ".repeat(200_000) + "]\n```";
    },
  });
  expect(performance.now() - replied).toBeLessThan(1_000);
  expect(result.findings).toEqual([]);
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

test("resuming a fixed patch reviews only the batches without completed receipts", async () => {
  const chunks = Array.from({ length: 7 }, (_, i) => {
    const path = "file-" + i + ".ts";
    return [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1,1 +1,1 @@",
      "-old",
      "+" + "a".repeat(11_000),
    ].join("\n");
  });
  const reviewed: string[] = [];
  const input = {
    sessionId: "fixture-review",
    evidence: [{ rootId: "root-a", diff: chunks.join("\n") }],
    signal: new AbortController().signal,
    assertCurrent() {},
    async infer(prompt: string) {
      reviewed.push(JSON.parse(prompt).hunks[0].newPath);
      return "[]";
    },
  };
  const first = await reviewPatch(input);
  expect(first.progress?.totalBatches).toBe(7);
  expect(first.completedBatches).toBe(6);
  const repeated = await reviewPatch({ ...input, resume: first });
  expect(repeated.completedBatches).toBe(7);
  expect(new Set(reviewed).size).toBe(7);
  expect(reviewed).toHaveLength(7);
  await expect(reviewPatch({ ...input, evidence, resume: first })).rejects.toThrow(
    "The original patch is no longer available",
  );
});

test("a repair recheck requires a line from the current file", async () => {
  const previous = {
    priority: "P2" as const,
    title: "Issue",
    scenario: "Trigger",
    remedy: "Repair",
    rootId: "root-a",
    path: "test.ts",
    side: "after" as const,
    line: 20,
  };
  const signal = new AbortController().signal;
  await expect(
    recheckFinding({
      previous,
      evidence,
      signal,
      assertCurrent() {},
      async infer() {
        return '{"status":"resolved","line":99,"detail":"outside the patch"}';
      },
    }),
  ).resolves.toEqual({ status: "evidence-changed" });
  await expect(
    recheckFinding({
      previous,
      evidence,
      signal,
      assertCurrent() {},
      async infer() {
        return '{"status":"resolved","line":20,"detail":"repair covers the trigger"}';
      },
    }),
  ).resolves.toEqual({ status: "resolved", line: 20, detail: "repair covers the trigger" });
});
