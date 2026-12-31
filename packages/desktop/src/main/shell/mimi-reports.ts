import { AgentBridge } from "../agent-bridge.js";
import {
  type PetHostActionExecution,
  mimiClosureRowId,
  mimiCorrectedResult,
  mimiReplyRow,
  mimiTaskWork,
  PetWorkDelegationHost,
  type PetNoticeWiring,
  recordPetDelegationClosureBestEffort,
  createPetRuntimeControlWorker,
} from "@cjhyy/code-shell-pet/host";
import { createExternalRuntimeHostSubmission } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { dlog } from "../desktop-logger.js";
import type {
  MimiShellOptions,
  NativeMimiHost,
  MimiTurnStores,
  MimiSegments,
  MimiReportEndpoints,
} from "./mimi-shell-types.js";
export function connectMimiTasks({
  longTaskStore,
  bridge,
  imExternalSubmissions,
  options,
  petWorkDelegationHost,
  notices,
  reports,
  segments,
}: {
  longTaskStore: NativeMimiHost["mimiTasks"];
  bridge: AgentBridge;
  imExternalSubmissions: Pick<ReturnType<typeof createExternalRuntimeHostSubmission>, "isExternal">;
  options: Pick<MimiShellOptions, "externalRuntime">;
  petWorkDelegationHost: PetWorkDelegationHost;
  notices: PetNoticeWiring;
  reports: MimiReportEndpoints;
  segments: MimiSegments;
}) {
  return longTaskStore.configure({
    worker: createPetRuntimeControlWorker({
      worker: bridge,
      isExternal: imExternalSubmissions.isExternal,
      service: () => options.externalRuntime.control,
      mirror: options.externalRuntime.mirror,
    }),
    launcher: petWorkDelegationHost,
    onDelegationStarted: (task) => notices.armDelegationRule(task),
    onTaskInterrupted: async (task) => {
      if (!task.waitingFor) return;
      const text = task.waitingFor;
      const id = `interrupted:${task.id}:${task.attempt}:${task.revision}`;
      const row = mimiReplyRow(
        id,
        { text, attachments: [] },
        { answers: task.requestClientMessageId, work: mimiTaskWork(task) },
      );
      if (row) await reports.chat([row]);
      await notices.notifyTaskClosed(task, { text, chatRow: id });
    },
    onTaskClosed: async (task) => {
      if (task.status === "cancelled") return notices.notifyTaskClosed(task);
      let message: string | undefined;
      let continued = false;
      let userMessageId = task.closureDecision?.replyTo?.userMessageId;
      let closureHostActions: PetHostActionExecution[] | undefined;
      try {
        if (reports.dispatcher) {
          const report = await reports.dispatcher.reportLongTaskClosure(task);
          if (report.superseded) return;
          message = report.text;
          userMessageId = report.replyTo?.userMessageId;
          continued = report.continued;
          closureHostActions = report.hostActions;
        }
      } catch (error) {
        const current = await longTaskStore.get(task.id);
        if (!current || current.attempt !== task.attempt || current.status !== task.status) return;
        if (current.closureClaim || current.closureDecision?.replyTo) throw error;
        // The notice router still templates a result from the task's facts
        // when Mimi cannot compose one (for example while the worker restarts).
        dlog("main", "pet.longTask.reply.failed", { error: String(error), taskId: task.id });
      }

      // A successful continuation is an internal manager hand-off. Otherwise
      // the closure's GatewayReply is a DRAFT (text + validated files/button):
      // the router delivers it as the one owner-facing message for the chain.
      if (continued && !userMessageId) return;
      const enriched =
        message === undefined
          ? undefined
          : await reports.render(message, closureHostActions, {
              attachmentKinds: task.completionTarget?.replyAttachmentKinds,
            });
      // The closure is one row of Mimi's chat, at the time it happened. It
      // answers the owner message that asked for the work (or the one Mimi
      // replied to), never the internal launch id.
      const row =
        enriched &&
        mimiReplyRow(mimiClosureRowId(task), enriched, {
          ...((userMessageId ?? task.requestClientMessageId) && {
            answers: userMessageId ?? task.requestClientMessageId,
          }),
          work: mimiTaskWork(task),
        });
      if (row) {
        const chatFailed = (error: unknown) =>
          dlog("main", "pet.longTask.chat.failed", { taskId: task.id, error: String(error) });
        await reports.chat([row]).catch(chatFailed);
        // The Host corrects the row when a task's result changes; one that
        // changed while Mimi was still writing found no row yet.
        const current = await longTaskStore.get(task.id).catch(() => undefined);
        const corrected =
          current?.attempt === task.attempt ? mimiCorrectedResult(current) : undefined;
        if (corrected)
          await reports.chatUpdate(row.id, { text: corrected, edited: true }).catch(chatFailed);
      }
      await notices.notifyTaskClosed(task, {
        ...(userMessageId && { answeredInChat: true, continued }),
        ...(enriched ? { text: enriched.text } : {}),
        ...(row && { chatRow: row.id }),
        ...(enriched && (enriched.button || enriched.attachments.length > 0)
          ? {
              media: {
                ...(enriched.button ? { button: enriched.button } : {}),
                ...(enriched.attachments.length > 0 ? { attachments: enriched.attachments } : {}),
              },
            }
          : {}),
      });
    },
    onTaskWorkMemory: async (task) => {
      const recorded = await recordPetDelegationClosureBestEffort(
        segments.controller,
        {
          dedupeKey: `${task.id}:${task.attempt}:${task.status}`,
          objective: task.objective,
          outcome: task.status === "completed" ? "completed" : "failed",
          ...(task.workspacePath ? { workspace: task.workspacePath } : {}),
          sessionRef: task.sessionId,
        },
        (error) =>
          dlog("main", "pet.longTask.memory.failed", { taskId: task.id, error: String(error) }),
      );
      if (!recorded) throw new Error("Pet work-memory distillation remains pending");
    },
    onBackgroundError: (operation, error) => {
      dlog("main", `pet.longTask.${operation}.failed`, { error: String(error) });
    },
  });
}

export function subscribeMimiReports({
  bridge,
  reports,
  turnStores,
  notices,
}: {
  bridge: AgentBridge;
  reports: MimiReportEndpoints;
  turnStores: MimiTurnStores;
  notices: PetNoticeWiring;
}) {
  const processingPetReports = new Set<string>();
  const deliveredPetReports = turnStores.reports;
  return bridge.subscribePetReports(async (event) => {
    if (processingPetReports.has(event.reportId)) return;
    processingPetReports.add(event.reportId);
    try {
      if (await deliveredPetReports.has(event.reportId)) return;
      const task = await notices.longTasks.activeForSession(event.sessionId);
      if (!reports.dispatcher) throw new Error("Mimi dispatch service is unavailable");
      const report = await reports.dispatcher.reportSessionMessage(
        {
          sourceSessionId: event.sessionId,
          reportId: event.reportId,
          message: event.message,
          ...(event.attachmentPaths ? { attachmentPaths: event.attachmentPaths } : {}),
          ...(event.deliveryRequest ? { deliveryRequest: event.deliveryRequest } : {}),
        },
        task,
      );
      // Mimi's draft for an IM-started task's origin, or (a Session asked her
      // to deliver it) what she sent: one row of her chat, written before the
      // send so the send's delivery is written back to it.
      const shown = event.deliveryRequest
        ? report.hostActions?.length
          ? await reports.render(report.text, report.hostActions, { attachmentKinds: [] })
          : undefined
        : report.routedToOrigin
          ? await reports.render(report.text, report.hostActions, {
              attachmentKinds: task?.completionTarget?.replyAttachmentKinds,
            })
          : undefined;
      const row = shown && mimiReplyRow(`report:${event.reportId}`, shown);
      const written =
        row &&
        (await reports.chat([row]).then(
          () => true,
          (error: unknown) => {
            dlog("main", "pet.report.chat.failed", {
              reportId: event.reportId,
              error: String(error),
            });
            return false;
          },
        ));
      if (!event.deliveryRequest)
        // The delivery plan names everyone else; the router sends (quiet hours, caps, digest).
        await notices.notifySessionReport({
          sessionId: event.sessionId,
          reportId: event.reportId,
          message: event.message,
          ...(task ? { task } : {}),
          ...(shown ? { composed: shown } : {}),
          ...(row && written ? { chatRow: row.id } : {}),
        });
      await deliveredPetReports.mark(event.reportId);
      dlog("main", "pet.report.delivered_to_mimi", {
        reportId: event.reportId,
        sourceSessionId: event.sessionId,
        routedToOrigin: report.routedToOrigin,
        ...(task ? { taskId: task.id } : {}),
        attachmentCount: event.attachmentPaths?.length ?? 0,
        ...(event.deliveryRequest ? { deliveryChannel: event.deliveryRequest.channel } : {}),
      });
    } catch (error) {
      dlog("main", "pet.report.failed", {
        reportId: event.reportId,
        sessionId: event.sessionId,
        error: String(error),
      });
      throw error;
    } finally {
      processingPetReports.delete(event.reportId);
    }
  });
}
