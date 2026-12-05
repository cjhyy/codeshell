import type { WorkbenchController } from "./workbench-types.js";

/** Both host controllers store drafts synchronously before send reads them. */
export function submitWorkbenchPanelPrompt(
  controller: WorkbenchController,
  request: { prompt: string; sessionId: string; workspaceKey: string; modelTraceSource?: string },
): { accepted: true } {
  if (
    !controller.panelSessionId ||
    !request.sessionId ||
    request.workspaceKey !== controller.workspaceKey ||
    request.sessionId !== controller.panelSessionId ||
    request.sessionId !== controller.activeId
  )
    throw new Error("当前工作区或对话已经变化，请先打开面板关联的对话，再返回面板发送。");
  if (controller.connection !== "open" || controller.loading)
    throw new Error("工作台尚未连接，请连接后重新发送面板任务。");
  if (controller.sendBlockedReason) throw new Error(controller.sendBlockedReason);
  if (controller.readOnly) throw new Error("当前对话为只读，无法发送面板任务。");
  if (
    controller.running ||
    controller.chat.run === "running" ||
    controller.chat.run === "waiting" ||
    controller.approvals.some(
      (approval) =>
        !approval.asynchronous && (!approval.sessionId || approval.sessionId === request.sessionId),
    )
  )
    throw new Error("当前对话仍在处理任务，请完成后再发送面板任务。");
  if (controller.uncertain || controller.uploading || controller.uploadBusy)
    throw new Error("当前消息或附件仍在发送，请等待结果后重试。");
  if (controller.draft.length > 0 || controller.files.length > 0)
    throw new Error("当前对话还有草稿或附件，请先处理它们，再发送面板任务。");
  if (!request.prompt.trim() || request.prompt.length > 20000)
    throw new Error("面板任务内容无效。");
  controller.setDraft(request.prompt);
  if (
    !controller.send(
      request.modelTraceSource ? { modelTraceSource: request.modelTraceSource } : undefined,
    )
  ) {
    // The synchronous setter/send pair cannot interleave with another input
    // event. A declined sender has not consumed our just-inserted draft.
    controller.setDraft("");
    throw new Error("当前对话暂时无法接收任务，请稍后重新发送。");
  }
  return { accepted: true };
}
