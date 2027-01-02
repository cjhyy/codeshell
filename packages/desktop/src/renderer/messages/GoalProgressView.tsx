import React, { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import {
  CircleDot,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Hourglass,
  MessageCircleQuestion,
} from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type { GoalProgressMessage } from "../types";
import { useT } from "../i18n/I18nProvider";

const TaskDetail = lazy(async () => ({
  default: (await import("../panels/BackgroundShellPanel")).BackgroundShellPanel,
}));
type WaitingTask = NonNullable<NonNullable<GoalProgressMessage["waiting"]>["tasks"]>[number];
function isTaskLink(task: WaitingTask): task is WaitingTask & { id: string } {
  return (
    typeof task.id === "string" &&
    task.id.length > 0 &&
    task.id.length <= 256 &&
    ["job", "shell", "subagent"].includes(task.kind)
  );
}

/** Options the "再续" button passes up — mirrors core's GoalExtension. */
export interface GoalExtendOpts {
  addTurns?: number;
  addStopBlocks?: number;
  addTokenBudget?: number;
  addTimeBudgetMs?: number;
  operationId?: string;
}

/** How often an open background-wait marker refreshes its "已等" time. */
const WAIT_TICK_MS = 10_000;

/** `45s` / `12m` / `2h 05m` — minute precision is enough for a wait. */
export function formatWaitDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Default bumps offered by the "再续" button, per limit dimension. */
const EXTEND_TURNS = 50;
const EXTEND_STOP_BLOCKS = 15;

/**
 * Goal-mode progress marker bar — one per judge verdict.
 *
 *   ◎ 目标未达成 · 第 N 轮 — 还差:{gaps}      (status "not_met")
 *   ✓ 目标已达成 · 共 N 轮                     (status "met")
 *   ⚠ 目标续跑已达上限(N 轮) · 已停下          (status "exhausted")
 *   ⏲ 目标接近续跑上限 · 还剩 N 次   [再续 N 次] (status "approaching_limit")
 *   ⌛ 等待后台任务 · 第 N 轮 · 已等 12m — 任务  (parked on background work;
 *      becomes "等了后台任务 20m" once the next run starts)
 *
 * Counting the "目标未达成" bars tells the user how many rounds the goal ran;
 * the trailing "目标已达成 · 共 N 轮" repeats the total. Copy is the judge's
 * voice (mirrors goal-stop-hook's 「目标尚未达成 / 还差」). `gaps` is whatever
 * the judge already produced — no extra LLM call.
 */
function GoalProgressViewImpl({
  message,
  onExtend,
  sessionId,
}: {
  sessionId?: string | null;
  message: GoalProgressMessage;
  /** Extend the running goal (TODO 3.1). opts target the nearest ceiling. */
  onExtend?: (opts: GoalExtendOpts) => void | Promise<void>;
}) {
  const { t } = useT();
  const { status, round, gaps } = message;
  // One-shot disable after clicking. Each marker is a fresh component (fresh
  // id), and the reducer replaces/prunes this marker once the run advances, so
  // no persistent "already extended" state is needed.
  const [extension, setExtension] = useState<"sending" | "extended">();
  // Clicking again after a failure asks for the same extension, never a second one.
  const operationId = useRef<string>(undefined);
  const [selectedTask, setSelectedTask] = useState<{
    sessionId: string;
    task: WaitingTask & { id: string };
  }>();
  const detail = selectedTask?.sessionId === sessionId && selectedTask?.task;
  // An open background wait ticks; an ended one is fixed at its duration.
  const waitOpen = !!message.waiting && message.waitEndedAtMs === undefined;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!waitOpen) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), WAIT_TICK_MS);
    return () => clearInterval(timer);
  }, [waitOpen]);

  if (message.waiting) {
    const elapsed = formatWaitDuration((message.waitEndedAtMs ?? now) - message.waiting.sinceMs);
    const tasks = message.waiting.tasks ?? [];
    const hasLinks = !!sessionId && tasks.some(isTaskLink);
    const taskTitle =
      tasks.length > 0
        ? [t("msg.goal.waitingTasksTitle"), ...tasks.map((task) => `• ${task.label}`)].join("\n")
        : undefined;
    return (
      <div
        className="flex items-center gap-1.5 px-4 py-1 text-xs text-muted-foreground"
        data-goal-wait={waitOpen ? "open" : "ended"}
      >
        <Hourglass size={12} className="shrink-0" />
        <span className="shrink-0">
          {t(waitOpen ? "msg.goal.waitingBackground" : "msg.goal.waitedBackground", {
            count: round,
            elapsed,
          })}
        </span>
        {hasLinks && (
          <span className="flex min-w-0 flex-wrap gap-x-2">
            {tasks.map((task, index) =>
              isTaskLink(task) ? (
                <button
                  key={task.kind + ":" + task.id}
                  type="button"
                  className="max-w-full truncate text-primary underline-offset-2 hover:underline"
                  title={task.label}
                  onClick={() => setSelectedTask({ sessionId: sessionId!, task })}
                >
                  {task.label}
                </button>
              ) : (
                <span key={index}>{task.label}</span>
              ),
            )}
          </span>
        )}
        {detail && sessionId && (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) setSelectedTask(undefined);
            }}
          >
            <DialogContent aria-describedby={undefined} className="flex max-h-[80vh] flex-col">
              <DialogHeader>
                <DialogTitle>{detail.label}</DialogTitle>
              </DialogHeader>
              <Suspense fallback={null}>
                <TaskDetail
                  sessionId={sessionId}
                  target={detail}
                  onProgressOpened={() => setSelectedTask(undefined)}
                />
              </Suspense>
            </DialogContent>
          </Dialog>
        )}
        {!hasLinks && tasks.length > 0 && (
          <span className="truncate text-muted-foreground/80" title={taskTitle}>
            —{" "}
            {tasks.length === 1
              ? tasks[0]!.label
              : t("msg.goal.waitingTasks", { count: tasks.length })}
          </span>
        )}
      </div>
    );
  }

  // The question itself lives above the composer while it is open; the stream
  // keeps one short record, and the asked text only once it is closed.
  if (message.waitingForUser !== undefined) {
    const closed = message.questionClosed === true;
    return (
      <div
        className="flex items-center gap-1.5 px-4 py-1 text-xs text-muted-foreground"
        data-goal-question={closed ? "closed" : "open"}
      >
        <MessageCircleQuestion size={12} className="shrink-0" />
        <span className="shrink-0">
          {t(closed ? "msg.goal.askedUser" : "msg.goal.waitingUser", { count: round })}
        </span>
        {closed && (
          <span className="truncate text-muted-foreground/80" title={message.waitingForUser}>
            — {message.waitingForUser}
          </span>
        )}
      </div>
    );
  }

  // Approaching a stop ceiling while still running — offer a one-click extend so
  // an unattended goal isn't truncated. The button targets whichever limit is
  // closest (`nearest`): the stop-block cap (the common case) or maxTurns.
  if (status === "approaching_limit") {
    const byStopBlocks = message.nearest === "stopBlocks";
    const label = byStopBlocks
      ? t("msg.goal.extendTimes", { count: EXTEND_STOP_BLOCKS })
      : t("msg.goal.extendTurns", { count: EXTEND_TURNS });
    const remaining = byStopBlocks ? message.stopBlocksRemaining : message.turnsRemaining;
    const headline = byStopBlocks
      ? t("msg.goal.approachingStopLimit")
      : t("msg.goal.approachingTurnLimit");
    const remainingText =
      remaining != null
        ? byStopBlocks
          ? t("msg.goal.remainingTimes", { count: remaining })
          : t("msg.goal.remainingTurns", { count: remaining })
        : "";
    // Always bump turns a little too, so a stop-block extend doesn't later hit
    // maxTurns; the streak reset makes the extra harmless.
    const opts: GoalExtendOpts = byStopBlocks
      ? { addStopBlocks: EXTEND_STOP_BLOCKS, addTurns: EXTEND_TURNS }
      : { addTurns: EXTEND_TURNS };
    return (
      <div className="flex items-center gap-1.5 px-4 py-1 text-xs text-status-warn">
        <Clock size={12} className="shrink-0" />
        <span className="shrink-0">
          {headline}
          {remainingText}
        </span>
        {onExtend &&
          (extension === "extended" ? (
            <span className="text-muted-foreground">{t("msg.goal.extended", { label })}</span>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="h-5 px-1.5 py-0 text-[11px]"
              disabled={extension === "sending"}
              onClick={() => {
                setExtension("sending");
                void Promise.resolve(onExtend({ ...opts, operationId: (operationId.current ??= crypto.randomUUID()) })).then(
                  () => setExtension("extended"),
                  () => setExtension(undefined),
                );
              }}
            >
              {label}
            </Button>
          ))}
      </div>
    );
  }

  if (status === "met") {
    return (
      <div className="flex items-center gap-1.5 px-4 py-1 text-xs text-status-ok">
        <CheckCircle2 size={12} />
        <span>{t("msg.goal.metRounds", { count: round })}</span>
      </div>
    );
  }

  if (status === "exhausted") {
    return (
      <div className="flex items-center gap-1.5 px-4 py-1 text-xs text-status-warn">
        <AlertTriangle size={12} />
        <span>{t("msg.goal.exhausted", { count: round })}</span>
      </div>
    );
  }

  // not_met — one re-prompt round.
  return (
    <div className="flex items-center gap-1.5 px-4 py-1 text-xs text-muted-foreground">
      <CircleDot size={12} className="shrink-0" />
      <span className="shrink-0" data-goal-round="">
        {t("msg.goal.notMetRound", { count: round })}
      </span>
      {gaps ? (
        <span className="truncate text-muted-foreground/80" title={gaps}>
          {t("msg.goal.gap", { gaps })}
        </span>
      ) : (
        <span className="text-muted-foreground/80">{t("msg.goal.keepGoing")}</span>
      )}
    </div>
  );
}

// Memoized — see Markdown / ToolCard for the rationale.
export const GoalProgressView = memo(GoalProgressViewImpl);
