import { describe, expect, test } from "bun:test";
import { SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";
import { ApprovalLeases, type ApprovalLease } from "./approval-lease.js";

describe("Hub approval leases", () => {
  test("snapshot reads preserve reservations and never reopen submitted approvals", () => {
    let now = 10;
    const changes: ApprovalLease[] = [];
    const leases = new ApprovalLeases(
      (value) => changes.push(value),
      100,
      () => now,
    );
    leases.add({ requestId: "one", sessionId: "session" });
    const claimed = leases.claim("one", "device");
    expect(leases.snapshotLeases()).toEqual([claimed]);
    expect(leases.snapshotLeases()).toEqual([claimed]);
    expect(changes).toHaveLength(1);
    now = 111;
    expect(leases.snapshotLeases()).toEqual([
      { requestId: "one", holderId: null, expiresAt: null },
    ]);
    expect(changes).toHaveLength(1);
    leases.submit("one", "device");
    expect(leases.snapshotLeases()).toEqual([]);
    expect(leases.snapshot()).toEqual([]);
    leases.releaseHolder("device");
    expect(() => leases.claim("one", "other")).toThrow("no longer pending");
  });
  test("first device wins, explicit release and expiry permit another claimant", () => {
    let now = 1_000;
    const changes: ApprovalLease[] = [];
    const leases = new ApprovalLeases(
      (event) => changes.push(event),
      100,
      () => now,
    );
    leases.add({ requestId: "approval", sessionId: "session" });
    leases.claim("approval", "a");
    expect(() => leases.claim("approval", "b")).toThrow(/another device/);
    leases.release("approval", "b");
    expect(() => leases.claim("approval", "b")).toThrow();
    leases.releaseHolder("a");
    leases.claim("approval", "b");
    now += 101;
    expect(leases.claim("approval", "a").holderId).toBe("a");
    expect(changes.filter((event) => event.holderId === null)).toHaveLength(2);
  });

  test("a submitted decision is one-shot even after TTL or disconnect; worker error can retry", () => {
    let now = 0;
    const leases = new ApprovalLeases(
      () => {},
      10,
      () => now,
    );
    leases.add({ requestId: "approval", sessionId: "session" });
    expect(leases.snapshot()).toHaveLength(1);
    leases.submit("approval", "a");
    now = 100;
    leases.releaseHolder("a");
    expect(() => leases.submit("approval", "b")).toThrow(/no longer pending/);
    expect(leases.snapshot()).toHaveLength(0);
    leases.retry("approval");
    leases.submit("approval", "b");
    leases.resolved("approval");
    expect(leases.get("approval")).toBeUndefined();
  });

  test("a republished request replaces its payload and keeps the holder lease", () => {
    let now = 10;
    const leases = new ApprovalLeases(
      () => undefined,
      100,
      () => now,
    );
    leases.add({ requestId: "q", sessionId: "s", expiresAt: 500 });
    const claimed = leases.claim("q", "device");
    // The user chose to keep waiting: same requestId, no deadline.
    leases.add({ requestId: "q", sessionId: "s" });
    expect(leases.get("q")).toEqual({ requestId: "q", sessionId: "s" });
    expect(leases.snapshot()).toEqual([{ requestId: "q", sessionId: "s" }]);
    expect(leases.snapshotLeases()).toEqual([claimed]);
    now = 20;
  });
});

describe("ApprovalLeases live decisions", () => {
  // Synthetic placeholder data only.
  const announce = (requestId: string, extra: Record<string, unknown> = {}) => ({
    requestId,
    sessionId: "s-1",
    request: { toolName: "Bash", args: { command: "placeholder" }, description: "run placeholder" },
    recorded: true,
    item: { turnId: "run-1", itemId: requestId },
    ...extra,
  });
  function live() {
    const written: Array<[string, { requestId: string }]> = [];
    const decisions = new SessionLiveDecisions({
      publish(sessionId, event) {
        written.push([sessionId, event]);
        return true;
      },
    });
    return {
      decisions,
      written,
      leases: new ApprovalLeases(() => {}, 30_000, Date.now, decisions),
    };
  }

  test("two approvals with the same text settle one by one, each at its own item", () => {
    const { decisions, written, leases } = live();
    leases.add(announce("a"));
    leases.add(announce("b"));
    // A republished request replaces its payload and is not a second request.
    leases.add(announce("a"));
    expect(decisions.pending("s-1").pending.approvals).toEqual([
      { requestId: "a", turnId: "run-1", itemId: "a" },
      { requestId: "b", turnId: "run-1", itemId: "b" },
    ]);
    leases.submit("b", "device-1");
    leases.resolved("b");
    leases.resolved("b");
    expect(decisions.pending("s-1").pending.approvals).toEqual([
      { requestId: "a", turnId: "run-1", itemId: "a" },
    ]);
    // The worker recorded the answered request; the Hub wrote nothing.
    expect(written).toEqual([]);
  });

  test("a lost worker ends what it recorded, once; a decision retried is still waiting", () => {
    const { decisions, written, leases } = live();
    leases.add(announce("a"));
    leases.add(announce("auto", { recorded: undefined }));
    leases.add(
      announce("q", {
        recorded: undefined,
        item: { turnId: "run-1", itemId: "call-q" },
        request: { toolName: "__ask_user__", args: { question: "?", toolCallId: "call-q" } },
      }),
    );
    leases.submit("a", "device-1");
    leases.retry("a");
    expect(decisions.counts("s-1")).toEqual({ pendingQuestions: 1, pendingApprovals: 2 });
    leases.clear();
    leases.clear();
    expect(written.map(([sessionId, event]) => [sessionId, event.requestId])).toEqual([
      ["s-1", "a"],
    ]);
    expect(decisions.counts("s-1")).toEqual({ pendingQuestions: 0, pendingApprovals: 0 });
    expect(leases.snapshot()).toEqual([]);
    // The next worker's requests belong to a new generation.
    leases.add(announce("next"));
    expect(decisions.find("s-1", "next")?.generation).toBe(2);
  });
});
