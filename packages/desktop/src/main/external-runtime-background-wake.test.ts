import { expect, test } from "bun:test";
import {
  scheduleBackgroundWake,
  type BackgroundWakeResult,
} from "./external-runtime-background-wake.js";

function fixture(sessionId = "a", inFlight = new Set<string>()) {
  const attempts: ReturnType<typeof Promise.withResolvers<BackgroundWakeResult>>[] = [];
  const state = { owner: {}, pending: true, eligible: true, skips: 0 };
  const drained = Promise.withResolvers<void>();
  const schedule = () =>
    scheduleBackgroundWake(sessionId, inFlight, {
      hasPending: () => {
        if (!state.pending && !inFlight.has(sessionId)) drained.resolve();
        return state.pending;
      },
      canWake: () => state.eligible,
      currentOwner: () => state.owner,
      onSkip: () => {
        state.skips++;
      },
      wake: () => {
        const attempt = Promise.withResolvers<BackgroundWakeResult>();
        attempts.push(attempt);
        return attempt.promise;
      },
    });
  return { schedule, attempts, inFlight, state, drained: drained.promise };
}

test("reserves a wake synchronously and releases only its own Session", async () => {
  const a = fixture();
  const b = fixture("b", a.inFlight);
  const first = a.schedule();
  expect(a.attempts).toHaveLength(1);
  expect(a.schedule()).toBeUndefined();
  const other = b.schedule();
  expect(b.attempts).toHaveLength(1);
  expect(a.inFlight).toEqual(new Set(["a", "b"]));
  b.state.pending = false;
  b.attempts[0]!.resolve("accepted");
  await other;
  expect(a.inFlight).toEqual(new Set(["a"]));
  a.attempts[0]!.resolve("unaccepted");
  await first;
  expect(a.attempts).toHaveLength(1);
  expect(a.inFlight.size).toBe(0);
});

test.each(["unaccepted", "failed"] as const)(
  "%s wake waits for another signal unless the runtime changed while busy",
  async (outcome) => {
    for (const replaced of [false, true]) {
      const { schedule, attempts, state, inFlight, drained } = fixture();
      const first = schedule();
      if (replaced) state.owner = {};
      expect(schedule()).toBeUndefined();
      if (outcome === "failed") attempts[0]!.reject(new Error("synthetic failure"));
      else attempts[0]!.resolve(outcome);
      await first;

      expect(attempts).toHaveLength(replaced ? 2 : 1);
      expect(inFlight.has("a")).toBe(replaced);
      schedule();
      expect(attempts).toHaveLength(2);
      state.pending = false;
      attempts[1]!.resolve("accepted");
      await drained;
      expect(inFlight.size).toBe(0);
      expect(attempts).toHaveLength(2);
    }
  },
);

test.each(["accepted", "skipped"] as const)(
  "%s wake rechecks a racing completion once on release",
  async (outcome) => {
    const { schedule, state, attempts, inFlight, drained } = fixture();
    const first = schedule();
    state.pending = false;
    attempts[0]!.resolve(outcome);
    await attempts[0]!.promise;
    state.pending = true;
    expect(schedule()).toBeUndefined();
    expect(attempts).toHaveLength(1);
    await first;
    expect(attempts).toHaveLength(2);
    expect(inFlight.has("a")).toBe(true);
    state.pending = false;
    attempts[1]!.resolve("accepted");
    await drained;
    expect(inFlight.size).toBe(0);
    expect(attempts).toHaveLength(2);
  },
);

test("rechecks eligibility silently on release and reports only a blocked new signal", async () => {
  const { schedule, state, attempts, inFlight } = fixture();
  const first = schedule();
  state.eligible = false;
  state.owner = {};
  schedule();
  attempts[0]!.resolve("unaccepted");
  await first;
  expect(state.skips).toBe(0);
  expect(inFlight.size).toBe(0);
  schedule();
  expect(state.skips).toBe(1);
  state.pending = false;
  schedule();
  expect(state.skips).toBe(1);
  expect(attempts).toHaveLength(1);
});
