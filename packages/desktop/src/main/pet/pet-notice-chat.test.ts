import { describe, expect, test } from "bun:test";
import {
  chatDeliveryFailure,
  noticeChatRowId,
  resendLabel,
  waitsForOwnerAfter,
} from "./pet-notice-chat.js";

const HOUR = 3_600_000;
const plus8 = () => 480;

describe("a resend's opening line", () => {
  /** 12:00 at UTC+8. */
  const NOON = Date.UTC(2026, 10, 9, 4, 0, 0);

  test("names when it was meant to go out, in the owner's time", () => {
    expect(resendLabel(NOON, NOON + 3 * HOUR, plus8)).toBe("补发 · 12:00");
  });

  test("adds the date when that was another day for the owner", () => {
    // 23:30 at UTC+8, resent at 00:10 there: the same UTC day, another day for the owner.
    expect(resendLabel(Date.UTC(2026, 10, 8, 15, 30), Date.UTC(2026, 10, 8, 16, 10), plus8)).toBe(
      "补发 · 11月8日 23:30",
    );
    expect(resendLabel(NOON, NOON + 3 * 24 * HOUR, plus8)).toBe("补发 · 11月9日 12:00");
  });

  test("reads the offset at each instant, across a clock change", () => {
    const before = Date.UTC(2026, 2, 28, 22, 30);
    const after = Date.UTC(2026, 2, 28, 22, 45);
    // 23:30 at UTC+1, then 00:45 at UTC+2: another day.
    const offset = (ms: number) => (ms < Date.UTC(2026, 2, 28, 22, 40) ? 60 : 120);
    expect(resendLabel(before, after, offset)).toBe("补发 · 3月28日 23:30");
  });
});

describe("a send that did not go out, as its chat row shows it", () => {
  test("the channel's own reason, trimmed detail, and whether it waits for the owner", () => {
    expect(
      chatDeliveryFailure({
        outcome: "failed",
        reason: "stale_context",
        waiting: true,
        error: "  prepare failed  ",
      }),
    ).toEqual({ state: "waiting", reason: "stale_context", detail: "prepare failed" });
    expect(chatDeliveryFailure({ outcome: "failed", reason: "rejected", waiting: false })).toEqual({
      state: "failed",
      reason: "rejected",
    });
  });

  test("without a reason, the outcome says what it can", () => {
    const reasonOf = (outcome: Parameters<typeof chatDeliveryFailure>[0]["outcome"]) =>
      chatDeliveryFailure({ outcome, waiting: false }).reason;
    expect(reasonOf("expired")).toBe("expired");
    expect(reasonOf("unauthorized")).toBe("unauthorized");
    expect(reasonOf("revoked")).toBe("revoked");
    expect(reasonOf("failed")).toBe("unknown");
    // The outbox could not tell whether it went out.
    expect(reasonOf("unknown")).toBe("unconfirmed");
  });

  test("a long error is cut; a blank one is left out", () => {
    const long = chatDeliveryFailure({ outcome: "failed", waiting: false, error: "x".repeat(900) });
    expect(long.detail).toHaveLength(300);
    expect(
      chatDeliveryFailure({ outcome: "failed", waiting: false, error: "   " }),
    ).not.toHaveProperty("detail");
  });
});

describe("whether a failed send waits for the owner's next message", () => {
  test("an owner notice does, unless the channel refused it outright", () => {
    expect(waitsForOwnerAfter(true, undefined)).toBe(true);
    expect(waitsForOwnerAfter(true, "rate_limited")).toBe(true);
    expect(waitsForOwnerAfter(true, "stale_context")).toBe(true);
    expect(waitsForOwnerAfter(true, "rejected")).toBe(false);
  });

  test("a reply in an IM conversation only when the conversation or login must be refreshed", () => {
    expect(waitsForOwnerAfter(false, "stale_context")).toBe(true);
    expect(waitsForOwnerAfter(false, "auth_expired")).toBe(true);
    expect(waitsForOwnerAfter(false, "rate_limited")).toBe(false);
    expect(waitsForOwnerAfter(false, undefined)).toBe(false);
  });
});

test("the router's own row for a notice is keyed by its record", () => {
  expect(noticeChatRowId("rec-1")).toBe("notice:rec-1");
});
