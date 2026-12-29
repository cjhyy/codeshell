import { expect, test } from "bun:test";
import { timedRequestSignal } from "./request-signal.js";

function legacyRequest(ms: number, ...signals: AbortSignal[]) {
  const original = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
  try {
    Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined });
    return timedRequestSignal(ms, ...signals);
  } finally {
    Object.defineProperty(AbortSignal, "any", original);
  }
}

test.each([timedRequestSignal, legacyRequest])(
  "%p respects the first cancellation and its reason",
  (combine) => {
    const account = new AbortController();
    const caller = new AbortController();
    const request = combine(1000, account.signal, caller.signal);
    try {
      caller.abort("closed");
      account.abort("switched");
      expect(request.signal.aborted).toBe(true);
      expect(request.signal.reason).toBe("closed");
      const next = combine(1000, account.signal, caller.signal);
      expect(next.signal.reason).toBe("switched");
      next.dispose();
    } finally {
      request.dispose();
    }
  },
);

test("finishing a fallback request detaches the caller", () => {
  const caller = new AbortController();
  const request = legacyRequest(1000, caller.signal);
  request.dispose();
  caller.abort();
  expect(request.signal.aborted).toBe(false);
});

test("a fallback deadline still reports a timeout without aborting the caller", async () => {
  const caller = new AbortController();
  const request = legacyRequest(5, caller.signal);
  try {
    await new Promise<void>((resolve) =>
      request.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    expect(request.signal.reason.name).toBe("TimeoutError");
    expect(caller.signal.aborted).toBe(false);
  } finally {
    request.dispose();
  }
});
