import { test, expect } from "bun:test";
import { sanitizeMessages, redactSecrets } from "../logging/sanitize-messages.js";
import { sanitizeTraceValue } from "../model-traces/sanitize.js";
import { withoutContextEvents } from "../session/context-messages.js";
import { constrainModelBudget, snapshotModelBudget } from "./model-attempt-budget.js";
import { replayOwner, withReplayOwner } from "./replay-scope.js";
import { routerFingerprint } from "./openrouter-replay.js";
import type { Message } from "../types.js";

test("replay never escapes to diagnostic messages, recorded provider input, or transcript exports", () => {
  const marker = "NOT_FOR_EXPORT_123";
  const content = [
    {
      type: "reasoning",
      openRouterReplay: { version: 1, fingerprint: "fake", details: [{ signature: marker }] },
    },
    {
      type: "reasoning",
      openaiResponsesReplay: {
        version: 1,
        connection: "local",
        items: [{ kind: "reasoning", encrypted: marker }],
      },
    },
    { type: "text", text: "preserve me" },
  ];
  const history = [{ role: "assistant", content }] as Message[];
  const exported = withoutContextEvents([{ type: "message", data: history[0] }]);
  const trace = sanitizeTraceValue({
    history,
    reasoning_details: [{ data: marker }],
    input: [{ type: "reasoning", encrypted_content: marker }],
    reasoning: marker,
  });
  for (const value of [sanitizeMessages(history), exported, trace, redactSecrets(history)]) {
    expect(JSON.stringify(value)).not.toContain(marker);
    expect(JSON.stringify(value)).toContain("preserve me");
  }
  expect(JSON.stringify(history)).toContain(marker);
});

test("replay identity survives a resume, with concurrent sessions isolated", async () => {
  const id = (sid: string) =>
    withReplayOwner(replayOwner({}, sid), async () => {
      await Promise.resolve();
      return routerFingerprint(
        { provider: "openai", providerKind: "openrouter", model: "x" },
        "",
        [],
      );
    });
  const [a, b, again] = await Promise.all([id("one"), id("two"), id("one")]);
  expect(a).toBe(again);
  expect(a).not.toBe(b);
});

test("parent and Goal limit children without subtracting the same cleanup reserve twice", () => {
  const parent = { deadlineAt: 60_000, cleanupReserveMs: 5000 };
  const run = snapshotModelBudget(parent);
  parent.deadlineAt = 80_000;
  expect(constrainModelBudget(run, 75_000)?.deadlineAt).toBe(60_000);
  const child = constrainModelBudget(run, 40_000);
  expect(constrainModelBudget(child, 70_000)).toEqual({
    deadlineAt: 40_000,
    cleanupReserveMs: 5000,
  });
  for (const bad of [0, -1, NaN, Infinity, 1.25])
    expect(() => snapshotModelBudget({ attemptTimeoutMs: bad })).toThrow();
});
