import { currentWorkbenchText } from "./workbench-i18n.js";
import type { WorkbenchController } from "./workbench-types.js";

/** Both host controllers store drafts synchronously before send reads them. */
export function submitWorkbenchPanelPrompt(
  controller: WorkbenchController,
  request: { prompt: string; sessionId: string; workspaceKey: string; modelTraceSource?: string },
): { accepted: true } {
  const translate = currentWorkbenchText;
  if (
    !controller.panelSessionId ||
    !request.sessionId ||
    request.workspaceKey !== controller.workspaceKey ||
    request.sessionId !== controller.panelSessionId ||
    request.sessionId !== controller.activeId
  )
    throw new Error(translate("panelTargetChanged"));
  if (controller.connection !== "open" || controller.loading)
    throw new Error(translate("panelDisconnected"));
  if (controller.sendBlockedReason) throw new Error(controller.sendBlockedReason);
  if (controller.readOnly) throw new Error(translate("panelReadOnly"));
  if (
    controller.running ||
    controller.chat.run === "running" ||
    controller.chat.run === "waiting" ||
    controller.approvals.some(
      (approval) =>
        !approval.asynchronous && (!approval.sessionId || approval.sessionId === request.sessionId),
    )
  )
    throw new Error(translate("panelBusy"));
  if (controller.uncertain || controller.uploading || controller.uploadBusy)
    throw new Error(translate("panelSending"));
  if (controller.draft.length > 0 || controller.files.length > 0)
    throw new Error(translate("panelDraft"));
  if (!request.prompt.trim() || request.prompt.length > 20000)
    throw new Error(translate("panelInvalid"));
  controller.setDraft(request.prompt);
  if (
    !controller.send(
      request.modelTraceSource ? { modelTraceSource: request.modelTraceSource } : undefined,
    )
  ) {
    // The synchronous setter/send pair cannot interleave with another input
    // event. A declined sender has not consumed our just-inserted draft.
    controller.setDraft("");
    throw new Error(translate("panelRejected"));
  }
  return { accepted: true };
}
