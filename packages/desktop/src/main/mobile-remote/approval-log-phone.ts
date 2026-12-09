/**
 * A paired phone's decisions in Desktop's approval log. A native session's
 * decision is named by its request and the Host adds what the request asked;
 * an external session's is logged by the approval router. Either way the
 * phone is named only when the record is written, after the decision was
 * delivered: naming it reads the trusted-device file.
 */
import {
  APPROVAL_LOG_LIMITS,
  clipText,
  recordAfterDelivery,
  type ApprovalLogCall,
  type ApprovalLogDecision,
  type ApprovalLogVia,
} from "../../shared/approval-log.js";

export interface PhoneApprovalLog {
  /** A native decision Core accepted; the Host adds what the request asked. */
  record(decision: ApprovalLogDecision): unknown;
  /** The paired phone's name, when known. */
  deviceName(deviceId: string): string | undefined;
  /** A decision that could not be recorded is only reported. */
  failed(error: unknown): void;
}

/** The log as the mobile gateway wires it: the Host's private call and the trusted devices. */
export function phoneApprovalLog(deps: {
  callBusiness: ApprovalLogCall<"approvalLog/recordDecision">;
  devices: { listDevices(): ReadonlyArray<{ id: string; name?: string }> };
  failed(error: unknown): void;
}): PhoneApprovalLog {
  return {
    record: (decision) => deps.callBusiness("approvalLog/recordDecision", decision),
    deviceName: (id) => deps.devices.listDevices().find((device) => device.id === id)?.name,
    failed: (error) => deps.failed(error),
  };
}

/**
 * Names the phone a decision came from when called. Pairing allows longer
 * names than the log keeps, so a long one is shortened (never splitting a
 * character); a lookup that fails is reported and leaves the phone unnamed.
 */
export function phoneVia(
  log: PhoneApprovalLog,
  deviceId: string | undefined,
): () => ApprovalLogVia {
  return () => {
    let device: string | undefined;
    try {
      device = deviceId ? log.deviceName(deviceId) : undefined;
    } catch (error) {
      try {
        log.failed(error);
      } catch {
        // Still a phone, just unnamed.
      }
    }
    return device
      ? { kind: "phone", device: clipText(device, APPROVAL_LOG_LIMITS.device) }
      : { kind: "phone" };
  };
}

/** Keeps a native decision Core accepted from a phone, after delivery and without throwing. */
export function logPhoneDecision(
  log: PhoneApprovalLog,
  deviceId: string | undefined,
  accepted: Pick<ApprovalLogDecision, "sessionId" | "requestId" | "decision">,
): void {
  const at = Date.now();
  const via = phoneVia(log, deviceId);
  recordAfterDelivery(
    (entry: ApprovalLogDecision) => log.record(entry),
    (): ApprovalLogDecision => ({ ...accepted, at, via: via() }),
    (error) => log.failed(error),
  );
}
