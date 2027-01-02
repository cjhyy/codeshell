import { expect, test } from "bun:test";
import type { BrowserResult, BrowserTakeoverReceipt } from "@cjhyy/code-shell-core";
import { AutomationHandoff } from "./automation-handoff.js";

const waiting: BrowserTakeoverReceipt = {
  id: "scheduled",
  state: "waiting",
  reason: "login",
  title: "Verify",
  url: "https://example.test/",
};
const signal = new AbortController().signal;

test("the scheduler polls the same receipt until handback, publishes once and consumes the fresh snapshot", async () => {
  const handoff = new AutomationHandoff();
  handoff.observe({ needsHuman: "login", takeover: waiting });
  const complete = Promise.withResolvers<BrowserResult>();
  const polled: string[] = [];
  const events: unknown[] = [];
  const outcome = handoff.pending(
    async (id) => {
      polled.push(id);
      if (polled.length === 1) return { ok: true, takeover: waiting };
      return complete.promise;
    },
    (e) => events.push(e),
    signal,
  );
  await Promise.resolve();
  expect(polled).toEqual(["scheduled", "scheduled"]);
  expect(events).toBeEmpty();
  complete.resolve({
    ok: true,
    takeover: { ...waiting, state: "returned" },
    resumedSnapshot: {
      url: waiting.url,
      elements: [{ ref: "new", role: "button", name: "Verified" }],
    },
  });
  expect(await outcome).toMatchObject({ input: expect.stringContaining("Verified") });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ agentId: "browser-handoff-scheduled", status: "completed" });
  expect(
    handoff.pending(
      async () => ({ ok: false }),
      () => {},
      signal,
    ),
  ).toBeUndefined();
  expect(handoff.blockedWithoutCard).toBe(false);
});

test("closed and unrelated handbacks cannot resume the scheduled model", async () => {
  for (const receipt of [
    { ...waiting, state: "cancelled" as const },
    { ...waiting, id: "another", state: "returned" as const },
  ]) {
    const handoff = new AutomationHandoff();
    handoff.observe({ takeover: waiting });
    const events: unknown[] = [];
    expect(
      await handoff.pending(
        async () => ({
          ok: true,
          takeover: receipt,
          resumedSnapshot: { url: waiting.url, elements: [] },
        }),
        (e) => events.push(e),
        signal,
      ),
    ).toEqual({ cancelled: true });
    expect(events).toHaveLength(1);
    // Another receipt says nothing about this one: it is gone, and nobody cancelled it.
    expect(events[0]).toMatchObject({ status: receipt.id === waiting.id ? "cancelled" : "failed" });
  }
});

test("a stopped task or a lost browser still ends its wait", async () => {
  for (const stopped of [true, false]) {
    const handoff = new AutomationHandoff();
    handoff.observe({ takeover: waiting });
    const stop = new AbortController();
    const events: unknown[] = [];
    const wait = handoff.pending(
      async () => {
        if (!stopped) throw Error("browser gone");
        stop.abort();
        return { ok: true, takeover: waiting };
      },
      (e) => events.push(e),
      stop.signal,
    );
    await expect(wait!).rejects.toThrow();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      browserWork: { kind: "handoff", id: "scheduled" },
      status: stopped ? "cancelled" : "failed",
    });
  }
});

test("unsupported manual operations keep their headless failure outcome", () => {
  const handoff = new AutomationHandoff();
  handoff.observe({ ok: false, code: "NEEDS_HUMAN" });
  expect(handoff.blockedWithoutCard).toBe(true);
  expect(
    handoff.pending(
      async () => ({ ok: false }),
      () => {},
      signal,
    ),
  ).toBeUndefined();
});
