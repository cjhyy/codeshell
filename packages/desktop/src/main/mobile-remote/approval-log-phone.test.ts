import { describe, expect, test } from "bun:test";
import { kernelDecisionLog } from "../../host/composition/approval-log.js";
import { APPROVAL_LOG_LIMITS, type ApprovalLogVia } from "../../shared/approval-log.js";
import { logPhoneDecision, phoneApprovalLog, phoneVia } from "./approval-log-phone.js";

const later = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A trusted-device store that counts its reads. */
function devices(names: Record<string, string>) {
  const store = {
    reads: 0,
    listDevices() {
      store.reads++;
      return Object.entries(names).map(([id, name]) => ({ id, name }));
    },
  };
  return store;
}

describe("a phone's decisions in the approval log", () => {
  test("a native decision is one Host call, and the phone is named only after delivery", async () => {
    const calls: unknown[] = [];
    const store = devices({ "phone-1": "Pixel" });
    const log = phoneApprovalLog({
      callBusiness: async (method, input) => void calls.push([method, input]),
      devices: store,
      failed: (error) => {
        throw error;
      },
    });
    const before = Date.now();
    logPhoneDecision(log, "phone-1", {
      sessionId: "s1",
      requestId: "r1",
      decision: { approved: false, reason: "Not on main" },
    });
    // The decision's own delivery goes first: no device file is read yet.
    expect(store.reads).toBe(0);
    expect(calls).toEqual([]);
    await later();
    expect(store.reads).toBe(1);
    expect(calls).toEqual([
      [
        "approvalLog/recordDecision",
        {
          sessionId: "s1",
          requestId: "r1",
          decision: { approved: false, reason: "Not on main" },
          via: { kind: "phone", device: "Pixel" },
          at: expect.any(Number),
        },
      ],
    ]);
    const [[, { at }]] = calls as [[string, { at: number }]];
    expect(at).toBeGreaterThanOrEqual(before);
  });

  test("a long phone name is shortened to what the Host accepts, never splitting a character", async () => {
    // Pairing allows 512 characters; the log keeps 100 code units.
    const name = "📱".repeat(300);
    const via = phoneVia(
      phoneApprovalLog({
        callBusiness: async () => undefined,
        devices: devices({ p: name }),
        failed: () => undefined,
      }),
      "p",
    )();
    const device = (via as Extract<ApprovalLogVia, { kind: "phone" }>).device!;
    expect(via.kind).toBe("phone");
    expect(device.length).toBeLessThanOrEqual(APPROVAL_LOG_LIMITS.device);
    expect(device.endsWith("…")).toBe(true);
    expect(() => encodeURIComponent(device)).not.toThrow();
    // The Host takes it as is.
    const written: unknown[] = [];
    const host = kernelDecisionLog(
      Promise.resolve({
        request: async <T>(command: string, payload?: unknown) => {
          written.push([command, payload]);
          return { ids: ["id"] } as T;
        },
      }),
      (decision) => ({
        at: decision.at,
        via: decision.via,
        result: "approved",
        toolName: "",
        summary: "",
      }),
    );
    const grant = {
      requestId: "call",
      permit: new Int32Array(new SharedArrayBuffer(4)),
      signal: new AbortController().signal,
      assertCurrent() {},
    };
    await expect(
      host["approvalLog/recordDecision"](
        { sessionId: "s1", requestId: "r1", decision: { approved: true }, via, at: 1 },
        grant,
      ),
    ).resolves.toEqual({ recorded: true });
    expect(written).toHaveLength(1);
  });

  test("a phone that cannot be named is still a phone, and the failure is reported", () => {
    const failures: unknown[] = [];
    const unreadable = new Error("Trusted device store is corrupt");
    const log = phoneApprovalLog({
      callBusiness: async () => undefined,
      devices: {
        listDevices: () => {
          throw unreadable;
        },
      },
      failed: (error) => failures.push(error),
    });
    expect(phoneVia(log, "phone-1")()).toEqual({ kind: "phone" });
    expect(failures).toEqual([unreadable]);
    // Unknown and absent devices are unnamed without touching the store's errors.
    const known = phoneApprovalLog({
      callBusiness: async () => undefined,
      devices: devices({ "phone-1": "Pixel" }),
      failed: (error) => failures.push(error),
    });
    expect(phoneVia(known, "phone-2")()).toEqual({ kind: "phone" });
    expect(phoneVia(known, undefined)()).toEqual({ kind: "phone" });
    expect(failures).toEqual([unreadable]);
  });

  test("a record the Host refuses, or a broken logger, never reaches the phone's handler", async () => {
    const failures: unknown[] = [];
    const refused = new Error("Approval log storage unavailable");
    const log = phoneApprovalLog({
      callBusiness: async () => {
        throw refused;
      },
      devices: devices({}),
      failed: (error) => failures.push(error),
    });
    expect(() =>
      logPhoneDecision(log, "phone-1", {
        sessionId: "s1",
        requestId: "r1",
        decision: { approved: true },
      }),
    ).not.toThrow();
    await later();
    await later();
    expect(failures).toEqual([refused]);
    const silent = phoneApprovalLog({
      callBusiness: async () => {
        throw refused;
      },
      devices: devices({}),
      failed: () => {
        throw new Error("logger down");
      },
    });
    logPhoneDecision(silent, "phone-1", {
      sessionId: "s1",
      requestId: "r1",
      decision: { approved: true },
    });
    await later();
    await later();
  });
});
