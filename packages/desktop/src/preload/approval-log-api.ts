import type { ApprovalLogPage, ApprovalLogQuery } from "../shared/approval-log.js";
import { DesktopHostErrors } from "../shared/desktop-host-protocol.js";
import type { DesktopHostClient } from "./desktop-host-client.js";

export interface ApprovalLogApi {
  /** A page of the Host's approval log, newest first. There is no IPC fallback. */
  list(query?: ApprovalLogQuery): Promise<ApprovalLogPage>;
}

function unavailable(): Promise<never> {
  // contextBridge keeps the message even when it drops the code.
  return Promise.reject(
    Object.assign(new Error(`Desktop Host unavailable (${DesktopHostErrors.reconnecting})`), {
      code: DesktopHostErrors.reconnecting,
    }),
  );
}

/** The approval log lives only in the Host: without its workbench port a read rejects as reconnecting. */
export function createApprovalLogApi(
  host: Pick<DesktopHostClient, "readBusiness"> | undefined,
): ApprovalLogApi {
  return {
    list: (query) => (host ? host.readBusiness("approvals/log", query ?? {}) : unavailable()),
  };
}
