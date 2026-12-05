import { expect, test } from "bun:test";
import type { FocusSummaryReply } from "../../shared/focus-items.js";
import { FocusViews } from "./focus-views.js";

const data = async () => ({ items: [], candidates: [] });
const empty: FocusSummaryReply = { summaries: [], suggestions: [] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("background work does not summon a model and the same visible facts share a request", async () => {
  const views = new FocusViews();
  const pending = Promise.withResolvers<FocusSummaryReply>();
  let calls = 0;
  let active: AbortSignal | undefined;
  const generate = async (_input: unknown, signal: AbortSignal) => {
    calls++;
    active = signal;
    return pending.promise;
  };
  expect(await views.summarize(1, "first", true, data, generate)).toBeNull();
  expect(calls).toBe(0);
  views.show(1, "first", () => true);
  views.show(2, "second", () => true);
  const first = views.summarize(1, "first", true, data, generate);
  const second = views.summarize(2, "second", true, data, generate);
  await tick();
  expect(calls).toBe(1);
  views.hide(1, "first");
  expect(active?.aborted).toBe(false);
  pending.resolve(empty);
  expect(await first).toBeNull();
  expect(await second).toEqual(empty);
  expect(await views.summarize(2, "second", true, data, generate)).toBeNull();
  expect(calls).toBe(1);
  views.dispose();
});

test("closing the last visible window cancels in-flight summaries", async () => {
  const views = new FocusViews();
  views.show(1, "view-one", () => true);
  let active: AbortSignal | undefined;
  const result = views.summarize(1, "view-one", false, data, async (_input, signal) => {
    active = signal;
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  await tick();
  views.hide(1, "view-one");
  expect(active?.aborted).toBe(true);
  expect(await result).toBeNull();
});
