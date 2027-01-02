import { isExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { isPermissionMode } from "@cjhyy/code-shell-core/session-v2";
import type { RunAdmission } from "@cjhyy/code-shell-host/session-v2";
import type { OwnerRunFields } from "@cjhyy/code-shell-pet/host";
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

/** Host tasks can pin a target. Changing a pin requires a fresh target check. */
export function nativeHostRunFields(admission: RunAdmission, pin?: string) {
  const model = admission.modelExplicit ? admission.model : undefined;
  if (isExternalRuntimeModelKey(model) || (model && pin && pin !== model))
    throw new Error("会话模型已改变，请重新确认执行目标。");
  return {
    permissionMode: admission.permissionMode,
    planMode: admission.planMode,
    ...(model && { model }),
    ...(admission.effort && { effort: admission.effort }),
  };
}

/** What the Host lets a native turn run with; throws with its reason when it refuses the turn. */
export async function admittedRunFields(
  admit: AdmitRun,
  request: RunAdmissionRequest,
  pin?: string,
) {
  const settings = await admit(request);
  const fields = nativeHostRunFields(settings.admission, pin);
  await settings.assertCurrent();
  return fields;
}

/**
 * A native Session's own settings, read as a message from a chat or a notice is
 * sent. `hostMode` is the most the turn may have: whatever the Session allows
 * for its owner, accepting edits for anyone else.
 */
export function ownerRunFieldsThrough(admit: AdmitRun): OwnerRunFields {
  return (sessionId, fromOwner) =>
    admittedRunFields(admit, {
      sessionId,
      version: 3,
      requested: {},
      hostMode: fromOwner ? "bypassPermissions" : "acceptEdits",
      continues: true,
    });
}

/**
 * A turn the worker starts itself. `permissionMode` is the most it may have;
 * without one it gets the Session's own. A refused wake keeps its results in
 * the worker's mailbox for the next turn. `team` tells a lead what its team's
 * record says about the results it is about to read.
 */
export function backgroundHostAction(
  admit: AdmitRun,
  refusal: (sessionId: string) => string | undefined,
  team?: (sessionId: string, args: object) => Promise<object>,
) {
  const assertFree = (sessionId: string) => {
    const reason = refusal(sessionId);
    if (reason) throw Error(reason);
  };
  return async (sessionId: string, args: Record<string, unknown>) => {
    assertFree(sessionId);
    const mode = args.permissionMode;
    if (mode !== undefined && !isPermissionMode(mode)) throw Error("无效的后台运行权限。");
    const fields = await admittedRunFields(admit, {
      sessionId,
      version: 3,
      requested: {},
      ...(mode && { hostMode: mode, continues: true }),
    });
    const progress = args.received ? await team?.(sessionId, args) : undefined;
    assertFree(sessionId);
    return { ok: true, ...fields, ...progress };
  };
}
