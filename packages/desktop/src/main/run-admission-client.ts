import type { RunAdmission } from "@cjhyy/code-shell-host/session-v2";
import type { CallShellBusiness } from "../shared/shell-business-contracts.js";
import type { RunAdmissionRequest } from "./desktop-host/session-run-admission.js";

/** A turn's Host-decided settings, with the check to repeat right before dispatch. */
export type AdmittedRunSettings = { admission: RunAdmission; assertCurrent(): Promise<void> };
export type AdmitRun = (request: RunAdmissionRequest) => Promise<AdmittedRunSettings>;

/** Main-side senders ask the Desktop Host, which owns the directory. */
export function admitRunThroughHost(call: CallShellBusiness): AdmitRun {
  return async (request) => {
    const admission = await call("session/admitRun", request);
    return {
      admission,
      assertCurrent: () => call("session/assertRunAdmission", { request, admission }),
    };
  };
}
