import React, { useCallback, useEffect, useRef, useState } from "react";
import type { BackgroundWorkInfo } from "../../preload/types";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";
import { CCConversationView } from "./CCConversationView";
import { BACKGROUND_WORK_CHANGED_EVENT } from "../tool-cards/DriveAgentJobsContext";
import type { OpenCliSessionRequest } from "./types";
import { TaskDeliveryReview } from "../messages/TaskDeliveryReview";

type Job = Extract<BackgroundWorkInfo, { kind: "job" }>;
type TaskRequest = OpenCliSessionRequest & { jobId: string; sourceSessionId: string };
type Linked = Awaited<ReturnType<Window["codeshell"]["ccRoom"]["openLinkedSession"]>>;

export function driveAgentTaskIsTerminal(status: Job["status"] | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function taskDuration(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Host verifies the owner and start-time attempt before invoking cancellation. */
export async function stopDriveAgentTask(job: Job): Promise<boolean> {
  const result = await window.codeshell.cancelBackgroundJob(
    job.sourceSession.sessionId,
    job.jobId,
    job.startedAt,
  );
  // The parent session's inline row for this worker re-reads now, not at its next poll.
  window.dispatchEvent(new Event(BACKGROUND_WORK_CHANGED_EVENT));
  return result.cancelled;
}

/** One stable job page. Opening it only observes the existing CLI transcript. */
export function DriveAgentTaskView({
  request,
  active,
  onOpenRequestConsumed,
  onShowSessionList,
}: {
  request: TaskRequest;
  active: boolean;
  onOpenRequestConsumed?: (nonce: number) => void;
  onShowSessionList?: (cliKind: TaskRequest["cliKind"]) => void;
}) {
  const { t, lang } = useT();
  const [job, setJob] = useState<Job | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [linked, setLinked] = useState<Linked | null>(null);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [connectionRevision, setConnectionRevision] = useState(0);
  const [takenOver, setTakenOver] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmingMark, setConfirmingMark] = useState(false);
  const [marking, setMarking] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  const refresh = useCallback(() => setRefreshRevision((value) => value + 1), []);
  const consumeRef = useRef(onOpenRequestConsumed);
  consumeRef.current = onOpenRequestConsumed;

  useEffect(() => {
    if (!request.consumed) consumeRef.current?.(request.nonce);
  }, [request.nonce, request.consumed]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Both reset on a successful read: a long task survives sporadic worker
    // timeouts, while a job that never appears or a host that stays
    // unreachable stops polling after ten consecutive attempts.
    let missingAttempts = 0;
    let failedAttempts = 0;
    let reading = false;
    const read = async () => {
      if (cancelled || reading) return;
      if (timer) clearTimeout(timer);
      reading = true;
      let shouldPoll = false;
      try {
        const result = await window.codeshell.listBackgroundWork(request.sourceSessionId, {
          scope: "all",
        });
        if (cancelled) return;
        const found =
          result.items.find(
            (item): item is Job =>
              item.kind === "job" &&
              item.jobId === request.jobId &&
              item.sourceSession.sessionId === request.sourceSessionId,
          ) ?? null;
        setJob(found);
        setReadFailed(false);
        setLoaded(true);
        failedAttempts = 0;
        if (found) missingAttempts = 0;
        shouldPoll = found
          ? found.status === "running" || found.status === "cancelling"
          : ++missingAttempts < 10;
      } catch {
        if (cancelled) return;
        setReadFailed(true);
        setLoaded(true);
        shouldPoll = ++failedAttempts < 10;
      } finally {
        reading = false;
        if (!cancelled && shouldPoll) timer = setTimeout(() => void read(), 3000);
      }
    };
    const onChange = () => void read();
    void read();
    window.addEventListener("codeshell:files-changed", onChange);
    const off = window.codeshell.taskInbox?.onChanged?.(onChange);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener("codeshell:files-changed", onChange);
      off?.();
    };
  }, [active, request.jobId, request.sourceSessionId, refreshRevision]);

  const externalSessionId = job?.externalSessionId ?? request.externalSessionId;
  const cwd = job?.cwd ?? request.cwd;
  const cliKind =
    job?.cli === "claude" ? "claude-code" : job?.cli === "codex" ? "codex" : request.cliKind;
  const cliLabel = cliKind === "codex" ? "Codex" : "Claude Code";
  const status = readFailed ? "unknown" : (job?.status ?? "unknown");
  const terminal = driveAgentTaskIsTerminal(status);
  const running = status === "running" || status === "cancelling";
  const runningRef = useRef(running);
  runningRef.current = running;
  useEffect(() => {
    setLinked(null);
    setTakenOver(false);
    setConnectionFailed(false);
  }, [externalSessionId, cwd, cliKind]);

  useEffect(() => {
    if (!active || !externalSessionId || linked) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    setConnectionFailed(false);
    const connect = async () => {
      try {
        const result = await window.codeshell.ccRoom.openLinkedSession(
          externalSessionId,
          cwd,
          cliKind,
          { jobId: request.jobId, sourceSessionId: request.sourceSessionId },
        );
        if (!cancelled) {
          setLinked(result);
          setConnectionFailed(false);
        }
      } catch {
        if (cancelled) return;
        attempts += 1;
        if (attempts >= 5) setConnectionFailed(true);
        // A live CLI may flush its transcript later than its session identity.
        // Keep trying at a lower rate while visible, then give the final flush
        // a fresh retry window when the task leaves its running state.
        if (attempts < 5 || runningRef.current)
          timer = setTimeout(() => void connect(), attempts < 5 ? 1500 : 10_000);
      }
    };
    void connect();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    active,
    externalSessionId,
    cwd,
    cliKind,
    linked,
    // Learning that an initially unknown task is running must not restart an
    // in-flight connection. Completion still gives the final flush a retry.
    terminal,
    connectionRevision,
    request.jobId,
    request.sourceSessionId,
  ]);

  useEffect(() => {
    if (!active || !running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, running]);

  const returnToChat = () =>
    window.dispatchEvent(
      new CustomEvent("codeshell:return-from-cli-task", {
        detail: { sourceSessionId: request.sourceSessionId, jobId: request.jobId },
      }),
    );
  const stop = async () => {
    if (!job || stopping || status !== "running") return;
    setStopping(true);
    setActionError(null);
    try {
      if (!(await stopDriveAgentTask(job))) setActionError(t("panels.shells.taskStopUnavailable"));
    } catch (error) {
      setActionError(
        t("panels.shells.taskStopFailed", {
          error: String(error instanceof Error ? error.message : error),
        }),
      );
    } finally {
      setStopping(false);
      refresh();
    }
  };
  const markInterrupted = async () => {
    if (!job || marking || status !== "unknown") return;
    setMarking(true);
    setActionError(null);
    try {
      const result = await window.codeshell.markBackgroundJobInterrupted(
        job.sourceSession.sessionId,
        job.jobId,
        job.startedAt,
      );
      if (!result.marked) setActionError(t("panels.shells.taskMarkUnavailable"));
      window.dispatchEvent(new Event(BACKGROUND_WORK_CHANGED_EVENT));
    } catch (error) {
      setActionError(
        t("panels.shells.taskMarkFailed", {
          error: String(error instanceof Error ? error.message : error),
        }),
      );
    } finally {
      setMarking(false);
      setConfirmingMark(false);
      refresh();
    }
  };
  const takeOver = async () => {
    if (!linked || !externalSessionId || !terminal) return;
    setActionError(null);
    try {
      // Refresh immediately before takeover; Host independently rejects live owners.
      const latest = await window.codeshell.listBackgroundWork(request.sourceSessionId, {
        scope: "all",
      });
      const current = latest.items.find(
        (item): item is Job =>
          item.kind === "job" &&
          item.jobId === request.jobId &&
          item.sourceSession.sessionId === request.sourceSessionId,
      );
      if (!current || !driveAgentTaskIsTerminal(current.status)) {
        refresh();
        throw new Error(t("panels.shells.taskUnknownTakeover"));
      }
      const result = await window.codeshell.ccRoom.takeOverLinkedSession(
        linked.roomId,
        externalSessionId,
        linked.cwd,
        cliKind,
      );
      setLinked({ ...linked, ...result });
      setTakenOver(true);
    } catch (error) {
      setActionError(
        t("panels.room.takeOverFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      throw error;
    }
  };
  const statusLabel = !loaded
    ? t("panels.shells.taskLoading")
    : status === "completed"
      ? t("panels.shells.jobCompleted")
      : status === "failed"
        ? t("panels.shells.jobFailed")
        : status === "cancelled"
          ? t("panels.shells.jobCancelled")
          : status === "cancelling"
            ? t("panels.shells.jobCancelling")
            : status === "running"
              ? t("panels.shells.jobRunning")
              : t("panels.shells.jobUnknown");
  const progress = job?.progress;
  const finalText = driveAgentTaskIsTerminal(job?.status) ? job?.finalText : undefined;
  const clock = job?.finishedAt ?? now;
  const denied = progress?.permissionDenials ?? 0;
  const sandboxBlocked = progress?.sandboxBlocked ?? 0;
  const failedCommands = progress?.failedCommands ?? 0;
  const blocked = progress?.blocked === "permission";
  const awaitingApproval = running ? progress?.awaitingApprovalSince : undefined;
  // Waiting on the user is an explanation, not silence.
  const quiet =
    running &&
    !awaitingApproval &&
    now - (progress?.lastActivityAt ?? job?.startedAt ?? now) >= 60_000;

  return (
    <section aria-label={t("panels.shells.taskProgress")} className="flex h-full min-h-0 flex-col">
      <div className="space-y-2 border-b border-border px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{cliLabel}</span>
          <span
            data-drive-agent-status={status}
            className={status === "failed" ? "text-status-err" : "text-muted-foreground"}
          >
            {statusLabel}
          </span>
          <div className="ml-auto flex gap-1">
            {job?.hasWorktreeDelivery && (
              <TaskDeliveryReview
                key={job.jobId}
                parentSessionId={job.sourceSession.sessionId}
                job={{ id: job.jobId, startedAt: job.startedAt }}
              />
            )}
            <Button size="sm" variant="ghost" onClick={refresh}>
              {t("panels.common.refresh")}
            </Button>
            {status === "running" && job?.canCancel !== false && (
              <Button size="sm" variant="outline" disabled={stopping} onClick={() => void stop()}>
                {stopping ? t("panels.shells.jobCancelling") : t("panels.common.stop")}
              </Button>
            )}
            {onShowSessionList && (
              <Button size="sm" variant="ghost" onClick={() => onShowSessionList(cliKind)}>
                {t("panels.shells.taskAllSessions", { cli: cliLabel })}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={returnToChat}>
              {t("panels.shells.taskBack")}
            </Button>
          </div>
        </div>
        <p
          className="line-clamp-2 break-words font-medium"
          title={job?.description ?? request.title}
        >
          {job?.description ?? request.title ?? request.jobId}
        </p>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
          {job && (
            <span>
              {status === "unknown"
                ? t("panels.shells.taskStartedAt", {
                    time: new Date(job.startedAt).toLocaleString(lang === "zh" ? "zh-CN" : "en-US"),
                  })
                : t("panels.shells.taskElapsed", { duration: taskDuration(clock - job.startedAt) })}
            </span>
          )}
          {progress ? (
            <span>
              {!running
                ? t("panels.shells.taskLastActivityAt", {
                    time: new Date(progress.lastActivityAt).toLocaleTimeString(
                      lang === "zh" ? "zh-CN" : "en-US",
                    ),
                  })
                : t("panels.shells.taskLastActivity", {
                    duration: taskDuration(now - progress.lastActivityAt),
                  })}
            </span>
          ) : (
            running && <span>{t("panels.shells.taskNoActivity")}</span>
          )}
          {running && progress?.phase && (
            <span>{t(`panels.shells.taskPhase.${progress.phase}`)}</span>
          )}
        </div>
        {/* Once the transcript is shown below, the raw CLI summary only repeats it. */}
        {!linked && progress?.summary && (
          <p className="break-words text-muted-foreground">{progress.summary}</p>
        )}
        {awaitingApproval && (
          <p data-drive-agent-permission="awaiting" className="text-status-warn">
            {t("panels.shells.taskAwaitingApproval", {
              duration: taskDuration(now - awaitingApproval),
            })}
          </p>
        )}
        {(blocked || denied > 0) && (
          <p
            data-drive-agent-permission={blocked ? "blocked" : "denied"}
            className={blocked ? "text-status-err" : "text-status-warn"}
          >
            {t(
              blocked
                ? "panels.shells.taskPermissionBlocked"
                : running
                  ? "panels.shells.taskPermissionDenied"
                  : "panels.shells.taskPermissionDeniedDone",
              { count: denied },
            )}
          </p>
        )}
        {sandboxBlocked > 0 && (
          <p data-drive-agent-permission="sandbox" className="text-status-warn">
            {t(
              running ? "panels.shells.taskSandboxBlocked" : "panels.shells.taskSandboxBlockedDone",
              {
                count: sandboxBlocked,
              },
            )}
          </p>
        )}
        {failedCommands > 0 && (
          <p data-drive-agent-failed-commands className="text-muted-foreground">
            {t("panels.shells.taskFailedCommands", { count: failedCommands })}
          </p>
        )}
        {quiet && <p className="text-status-warn">{t("panels.shells.taskQuiet")}</p>}
        {readFailed && (
          <p className="text-status-warn">{t("panels.shells.taskStatusUnavailable")}</p>
        )}
        {loaded && status === "unknown" && !readFailed && (
          <p className="text-muted-foreground">
            {t(
              job?.unknownReason === "other-process"
                ? "panels.shells.taskUnknownOtherProcess"
                : job?.unknownReason === "orphaned-process"
                  ? "panels.shells.taskUnknownOrphaned"
                  : "panels.shells.taskUnknownHint",
            )}
          </p>
        )}
        {loaded && status === "unknown" && !readFailed && job && (
          <div className="flex flex-wrap items-center gap-2">
            {confirmingMark ? (
              <>
                <span className="text-status-warn">{t("panels.shells.taskMarkConfirm")}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={marking}
                  onClick={() => void markInterrupted()}
                >
                  {t("panels.shells.taskMarkEnded")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirmingMark(false)}>
                  {t("panels.common.cancel")}
                </Button>
              </>
            ) : (
              <Button size="sm" variant="outline" onClick={() => setConfirmingMark(true)}>
                {t("panels.shells.taskMarkEnded")}
              </Button>
            )}
          </div>
        )}
        {actionError && (
          <p role="alert" className="text-status-err">
            {actionError}
          </p>
        )}
        {linked && finalText && (
          <details>
            <summary className="cursor-pointer">{t("panels.shells.taskResult")}</summary>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words py-2">
              {finalText}
            </pre>
          </details>
        )}
      </div>
      {linked && externalSessionId ? (
        <div className="min-h-0 flex-1">
          <CCConversationView
            roomId={linked.roomId}
            cwd={linked.cwd}
            sessionId={externalSessionId}
            mode={linked.mode}
            cliKind={cliKind}
            cliLabel={cliLabel}
            active={active}
            observing={!takenOver}
            hideHeader
            latestRequest={request.nonce}
            observeHint={
              !terminal
                ? t(running ? "panels.shells.taskRunningHint" : "panels.shells.taskUnknownTakeover")
                : undefined
            }
            onTakeOver={terminal ? takeOver : undefined}
            onBack={returnToChat}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-4 text-sm">
          {finalText && (
            <section aria-label={t("panels.shells.taskResult")} className="mb-4 space-y-2">
              <h3 className="font-medium">{t("panels.shells.taskResult")}</h3>
              <pre className="whitespace-pre-wrap break-words font-sans">{finalText}</pre>
            </section>
          )}
          <p className="text-muted-foreground" role="status">
            {connectionFailed
              ? t("panels.shells.taskConnectionFailed")
              : externalSessionId
                ? t("panels.shells.taskConnecting")
                : running || !loaded
                  ? t("panels.shells.taskStarting")
                  : terminal
                    ? t("panels.shells.taskNoTranscript")
                    : t("panels.shells.taskUnknownHint")}
          </p>
          {connectionFailed && (
            <Button
              variant="outline"
              size="sm"
              className="mt-3"
              onClick={() => setConnectionRevision((value) => value + 1)}
            >
              {t("panels.common.retry")}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
