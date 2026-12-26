import type { CronNotice } from "../host/automation/execution-receipts.js";
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { CronJob } from "@cjhyy/code-shell-core/internal";
import type { StateTrouble } from "@cjhyy/code-shell-pet/host";

import { automationLifecycleNotification } from "./automation-notification.js";
import { backgroundNotificationContent } from "./background-notification-content.js";
import { dlog } from "./desktop-logger.js";
import {
  isValidDesktopNotificationSessionId,
  type DesktopNotificationInput,
  type DesktopNotificationOutcome,
} from "./desktop-notifier.js";
import type { GatewayControlEventInput } from "./im-gateway-control-server.js";

export interface DesktopNotificationSink {
  notify(input: DesktopNotificationInput): Promise<DesktopNotificationOutcome>;
}

interface BackgroundResultEnvelope {
  kind: string;
  id: string;
  from?: { sessionId?: unknown };
  to?: { sessionId?: unknown };
  payload: unknown;
}

async function deliver(
  notifier: DesktopNotificationSink | null,
  input: DesktopNotificationInput,
  failureEvent: string,
  details: Record<string, unknown>,
): Promise<void> {
  try {
    const outcome = await notifier?.notify(input);
    if (outcome === "failed") dlog("main", failureEvent, { ...details, outcome });
  } catch (error) {
    dlog("main", failureEvent, { ...details, error: String(error) });
  }
}

export function notifyMissingAutomationResumeTarget(
  notifier: DesktopNotificationSink | null,
  job: CronJob | undefined,
): Promise<void> {
  const notification = job
    ? automationLifecycleNotification({
        type: "job_stopped",
        job,
        reason: "续接的对话已被删除,已停止该定时任务",
      })
    : undefined;
  if (!notification?.deliveryKey) return Promise.resolve();
  return deliver(
    notifier,
    {
      key: notification.deliveryKey,
      title: "定时任务已停止",
      body: "续接的对话已被删除,该定时任务已自动停用。可在自动化面板查看或删除。",
      urgent: true,
    },
    "desktop_notification.automation_stopped.failed",
    { jobId: job?.id },
  );
}

export function notifyAutomationBrowserHandoff(
  notifier: DesktopNotificationSink | null,
  sessionId: string,
  id: string,
): Promise<void> {
  return deliver(
    notifier,
    {
      key: "automation-browser-" + id,
      title: "定时任务等你操作浏览器",
      body: "请在任务窗口完成手动步骤，然后在对话中点击「完成，交还」。",
      urgent: true,
      sessionId,
    },
    "desktop_notification.automation_handoff.failed",
    { sessionId },
  );
}

export function notifyMissedAutomation(
  notifier: DesktopNotificationSink | null,
  notification: GatewayControlEventInput,
  event: CronNotice,
): void {
  if (event.type !== "job_missed" || !notification.deliveryKey) return;
  void deliver(
    notifier,
    {
      key: notification.deliveryKey,
      title: notification.title ?? "定时任务已错过",
      body: notification.text,
      urgent: true,
    },
    "desktop_notification.automation_missed.failed",
    { jobId: event.job.id },
  );
}

/** Each file's path first: a long body is cut at its end. */
const STATE_TROUBLE: Record<
  "zh" | "en",
  Record<StateTrouble["kind"], (trouble: StateTrouble) => { title: string; body: string }>
> = {
  zh: {
    stopped: ({ file, copy }) => ({
      title: `数据文件已损坏：${basename(file)}`,
      body: `${file} 没有被改动${copy ? "，旁边留了一份副本" : ""}。用到它的功能先停下，修好或移走它就会恢复。`,
    }),
    restarted: ({ file, copy = file }) => ({
      title: `数据文件已损坏：${basename(file)}`,
      body: `原内容保存在 ${copy}，已从空白重新开始。`,
    }),
    full: () => ({
      title: "Mimi 的任务清单满了",
      body: "在工作总览里取消不再需要的任务，之后才能派新任务。",
    }),
    skipped: ({ file }) => ({
      title: `有记录没有显示：${basename(file)}`,
      body: `${file} 里有记录读不懂，或和别的记录冲突。它们没有显示，也没有被删掉，改好以后会回来。`,
    }),
  },
  en: {
    stopped: ({ file, copy }) => ({
      title: `Damaged data file: ${basename(file)}`,
      body: `${file} was left unchanged${copy ? ", with a copy beside it" : ""}. What uses it is paused until you repair or move it.`,
    }),
    restarted: ({ file, copy = file }) => ({
      title: `Damaged data file: ${basename(file)}`,
      body: `Its content is kept in ${copy}. It started over from empty.`,
    }),
    full: () => ({
      title: "Mimi's task list is full",
      body: "Cancel tasks you no longer need in the work overview before starting new ones.",
    }),
    skipped: ({ file }) => ({
      title: `Some entries are not shown: ${basename(file)}`,
      body: `${file} has entries that cannot be read or that conflict. They are not shown and not deleted, and come back once they are corrected.`,
    }),
  },
};

/** Told again on every launch while the trouble lasts. */
const LAUNCH = randomUUID();

/** A state file only the owner can put right (see `reportStateTrouble`). */
export function notifyStateTrouble(
  notifier: DesktopNotificationSink | null,
  trouble: StateTrouble,
  language: "zh" | "en",
): Promise<void> {
  const { file, kind, copy } = trouble;
  return deliver(
    notifier,
    {
      key: ["state-trouble", LAUNCH, kind, copy ?? file].join(":"),
      ...STATE_TROUBLE[language][kind](trouble),
      urgent: true,
    },
    "desktop_notification.state_trouble.failed",
    { kind, file: basename(file) },
  );
}

export function notifyBackgroundResult(
  notifier: DesktopNotificationSink | null,
  envelope: BackgroundResultEnvelope,
): void {
  if (envelope.kind !== "result") return;
  if (!envelope.payload || typeof envelope.payload !== "object") return;
  const payload = envelope.payload as {
    workId?: unknown;
    workKind?: unknown;
    status?: unknown;
    description?: unknown;
    finishedAt?: unknown;
    name?: unknown;
    command?: unknown;
    error?: unknown;
    exitCode?: unknown;
    signal?: unknown;
  };
  if (
    (payload.status !== "completed" &&
      payload.status !== "failed" &&
      payload.status !== "cancelled") ||
    typeof payload.description !== "string" ||
    typeof payload.workId !== "string" ||
    typeof payload.workKind !== "string" ||
    typeof payload.finishedAt !== "number" ||
    !Number.isFinite(payload.finishedAt) ||
    !isValidDesktopNotificationSessionId(envelope.from?.sessionId) ||
    !isValidDesktopNotificationSessionId(envelope.to?.sessionId)
  ) {
    return;
  }
  const deliveryKey = createHash("sha256")
    .update("background-result\0")
    .update(envelope.from.sessionId)
    .update("\0")
    .update(envelope.to.sessionId)
    .update("\0")
    .update(payload.workKind)
    .update("\0")
    .update(payload.workId)
    .update("\0")
    .update(payload.status)
    .update("\0")
    .update(String(payload.finishedAt))
    .digest("hex");
  const content = backgroundNotificationContent({
    ...payload,
    workId: payload.workId,
    workKind: payload.workKind,
    status: payload.status,
  });
  dlog("main", "background_work.finished", {
    sessionId: envelope.to.sessionId,
    sourceSessionId: envelope.from.sessionId,
    workId: payload.workId,
    workKind: payload.workKind,
    status: payload.status,
    finishedAt: payload.finishedAt,
    ...(Number.isSafeInteger(payload.exitCode) ? { exitCode: payload.exitCode } : {}),
    ...(typeof payload.signal === "string" && /^SIG[A-Z0-9]{1,29}$/u.test(payload.signal)
      ? { signal: payload.signal }
      : {}),
    ...content,
    deliveryKey,
  });
  void deliver(
    notifier,
    {
      key: deliveryKey,
      ...content,
      sessionId: envelope.to.sessionId,
    },
    "desktop_notification.background_result.failed",
    { envelopeId: envelope.id, deliveryKey },
  );
}
