import React from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import { useConfirm } from "../ui/DialogProvider";
import type { PetSessionSummaryRow, PetSessionProjection } from "../../preload/types";
import { PetFollowUpSection } from "./PetFollowUpSection";
import {
  PetLongTaskBulkCleanupButton,
  PetLongTaskCard,
  isLongTaskClearable,
} from "./PetLongTaskSection";
import { PetSessionLatestResult } from "./PetSessionLatestResult";
import { useOptionalPetState } from "./PetStateProvider";
import type { PetWorkItem } from "./petWorkMap";
import {
  groupProgressRowsByProject,
  isTerminalTask,
  progressRowCleanup,
  staleProgressCleanup,
  type ProgressCleanup,
} from "./petProgressCleanup";
import {
  buildPetProgress,
  progressOrder,
  taskProgressState,
  type ProgressRow,
  type ProgressState,
} from "./petProgress";

/** States offered as quick filters at the top of the overview. */
const FILTER_STATES = ["pending", "next", "running"] as const satisfies readonly ProgressState[];

interface Props {
  sessions: readonly PetSessionProjection[];
  items: readonly PetWorkItem[];
  followUps: readonly PetSessionSummaryRow[];
  onOpenItem: (item: PetWorkItem) => void;
  onOpenSession?: (id: string) => void;
  onDismiss: (id: string) => void;
  /** A deep link to the decisions waiting for the user. */
  focusPending?: boolean;
  /** A deep link to one delegated long task. */
  selectedLongTaskId?: string | null;
  /** Hide every completed session row (sessions themselves are kept). */
  onClearCompleted?: () => void;
  /** Hidden session rows that can be brought back. */
  restorableCount?: number;
  onRestoreDismissed?: () => void;
  /** Hide several rows at once (one inbox revision). */
  onDismissMany?: (ids: string[]) => void;
  /** Archive a settled CodeShell session. */
  onArchive?: (item: PetWorkItem) => Promise<void>;
  now?: number;
}

function ProgressGroup({
  state,
  rows,
  reveal,
  actions,
  children,
}: {
  state: ProgressState;
  rows: readonly ProgressRow[];
  /** A row that must be open and within the displayed limit. */
  reveal?: string | null;
  actions?: React.ReactNode;
  children: (row: ProgressRow) => React.ReactNode;
}) {
  const { t } = useT();
  const [open, setOpen] = React.useState(state !== "completed" && state !== "cancelled");
  const [limit, setLimit] = React.useState(4);
  const id = React.useId();
  const revealIndex = reveal ? rows.findIndex((row) => row.id === reveal) : -1;
  React.useEffect(() => {
    if (revealIndex < 0) return;
    setOpen(true);
    setLimit((value) => Math.max(value, revealIndex + 1));
  }, [revealIndex]);
  return (
    <section
      data-pet-progress-group={state}
      className="border-b border-border/50 pb-2 last:border-0"
    >
      <Button
        type="button"
        variant="ghost"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
        className="h-auto w-full justify-start gap-2 px-2 py-2 text-sm"
      >
        <span
          aria-hidden="true"
          className={`size-2 rounded-full ${{ pending: "bg-status-warn", next: "bg-primary", running: "bg-status-running", completed: "bg-status-ok", cancelled: "bg-muted-foreground" }[state]}`}
        />
        {t(`pet.progress.${state}`)}{" "}
        <span className="text-xs tabular-nums text-muted-foreground">{rows.length}</span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={`ml-auto text-muted-foreground ${open ? "rotate-180" : ""}`}
        />
      </Button>
      {open && (
        <div id={id} className="pl-2">
          {actions}
          {rows.length === 0 && (
            <p className="px-2 pb-2 text-xs text-muted-foreground">{t("pet.progress.none")}</p>
          )}
          {(() => {
            const visible = rows.slice(0, limit);
            const projects = groupProgressRowsByProject(visible);
            if (projects.length < 2) return visible.map(children);
            return projects.map((group) => (
              <div key={`project:${group.project}`} data-pet-progress-project={group.project}>
                <p className="px-2 pb-0.5 pt-2 text-[11px] font-medium text-muted-foreground">
                  {group.project || t("pet.work.unassignedWorkspace")}
                </p>
                {group.rows.map(children)}
              </div>
            ));
          })()}
          {rows.length > limit && (
            <Button size="sm" variant="ghost" onClick={() => setLimit((v) => v + 12)}>
              {t("pet.progress.more", { count: rows.length - limit })}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

export function PetProgressOverview({
  sessions,
  items,
  followUps,
  onOpenItem,
  onOpenSession,
  onDismiss,
  focusPending = false,
  selectedLongTaskId,
  onClearCompleted,
  restorableCount = 0,
  onRestoreDismissed,
  onDismissMany,
  onArchive,
  now: fixedNow,
}: Props) {
  const { t } = useT();
  const confirm = useConfirm();
  const {
    dispatch,
    longTasks,
    delegationReceipts,
    longTaskBusyIds,
    longTaskCleanupBusy,
    longTaskError,
    controlLongTask,
    clearTerminalLongTasks,
    clearLongTask,
    chatState,
  } = useOptionalPetState();
  const [cleaning, setCleaning] = React.useState(false);
  /** Hide rows (restorable), then abandon unfinished delegation steps and clear them. */
  async function runCleanup(plan: ProgressCleanup) {
    if (plan.dismissIds.length) {
      if (onDismissMany) onDismissMany(plan.dismissIds);
      else for (const id of plan.dismissIds) onDismiss(id);
    }
    if (!plan.tasks.length) return;
    setCleaning(true);
    try {
      for (const task of plan.tasks) {
        try {
          if (!isTerminalTask(task)) await controlLongTask(task.id, "cancel");
          await clearLongTask(task.id);
        } catch {
          // One step that cannot be cleared leaves the others to finish; its error shows on its card.
        }
      }
    } finally {
      setCleaning(false);
    }
  }
  const rows = React.useMemo(
    () => buildPetProgress(longTasks.tasks, delegationReceipts, items, sessions, followUps),
    [longTasks.tasks, delegationReceipts, items, sessions, followUps],
  );
  const origins = React.useMemo(
    () =>
      new Map(
        chatState.messages.flatMap((m) =>
          m.kind === "user" && m.clientMessageId && !m.injected && m.text.trim()
            ? [[m.clientMessageId, m.id] as const]
            : [],
        ),
      ),
    [chatState.messages],
  );
  const [selected, setSelected] = React.useState<string | null>(null);
  const [only, setOnly] = React.useState<ProgressState | null>(null);
  const containerRef = React.useRef<HTMLDivElement>(null);
  const counts = React.useMemo(() => {
    const result = new Map<ProgressState, number>();
    for (const row of rows) result.set(row.state, (result.get(row.state) ?? 0) + 1);
    return result;
  }, [rows]);
  const targetTaskRow = selectedLongTaskId
    ? rows.find(
        (row) =>
          row.entry.kind === "delegation" &&
          row.entry.tasks.some((task) => task.id === selectedLongTaskId),
      )?.id
    : undefined;
  // A deep link always wins over the filter being browsed.
  React.useEffect(() => {
    if (!targetTaskRow) return;
    setOnly(null);
    setSelected(targetTaskRow);
  }, [targetTaskRow]);
  React.useEffect(() => {
    if (focusPending) setOnly(null);
  }, [focusPending]);
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const target = targetTaskRow
      ? Array.from(container.querySelectorAll<HTMLElement>("[data-pet-progress-item]")).find(
          (node) => node.dataset.petProgressItem === targetTaskRow,
        )
      : focusPending
        ? container.querySelector<HTMLElement>('[data-pet-progress-group="pending"]')
        : null;
    target?.scrollIntoView?.({ block: targetTaskRow ? "center" : "start" });
  }, [targetTaskRow, focusPending, only]);

  const terminalTaskCount = longTasks.tasks.filter(isLongTaskClearable).length;
  const completedSessionCount = rows.filter(
    (row) => row.state === "completed" && row.entry.kind === "session",
  ).length;

  function openSource(item: PetWorkItem) {
    return (
      <Button
        variant="outline"
        size="sm"
        type="button"
        disabled={Boolean(item.external && !item.navigation.external)}
        onClick={() => onOpenItem(item)}
      >
        {t(item.navigation.requestId ? "pet.pending.open" : "pet.progress.source")}
      </Button>
    );
  }
  function askMimi(item: PetWorkItem) {
    if (!item.navigation.requestId) return null;
    return (
      <Button
        variant="ghost"
        size="sm"
        type="button"
        onClick={() => {
          dispatch({
            type: "insert-chat-prompt",
            draft: t("pet.pending.explainPrompt", {
              title: item.title,
              sessionId: item.navigation.agentSessionId,
              requestId: item.navigation.requestId ?? "",
            }),
          });
          window.dispatchEvent(new Event("codeshell:pet-compose"));
        }}
      >
        {t("pet.pending.explain")}
      </Button>
    );
  }
  function renderRow(row: ProgressRow) {
    const entry = row.entry;
    const origin =
      entry.kind === "delegation"
        ? entry.origins.map((id) => origins.get(id)).find(Boolean)
        : undefined;
    let detail: string | undefined;
    if (entry.kind === "delegation") {
      const current = entry.tasks.find((task) => taskProgressState(task) === row.state);
      const stopped =
        current &&
        (current.status === "interrupted" ||
          current.status === "failed" ||
          current.status === "paused")
          ? t(`pet.longTask.status.${current.status}`)
          : undefined;
      // The raw runtime error stays on the expanded step card.
      const progress =
        entry.requests[0]?.detail ??
        current?.waitingFor ??
        stopped ??
        current?.nextAction ??
        current?.resultSummary ??
        current?.summary;
      detail = [t("pet.progress.steps", { count: entry.tasks.length }), progress]
        .filter(Boolean)
        .join(" · ");
    } else if (entry.kind === "session") {
      detail = [
        t(`pet.work.state.${entry.item.state}`),
        entry.item.detail === row.title ? entry.item.workspace : entry.item.detail,
      ]
        .filter(Boolean)
        .join(" · ");
    } else {
      detail = entry.row.text;
    }
    const expanded = selected === row.id;
    const cleanup = expanded ? progressRowCleanup(row) : null;
    return (
      <div
        key={row.id}
        data-pet-progress-item={row.id}
        className="min-w-0 border-t border-border/35 first:border-0"
      >
        <Button
          variant="ghost"
          type="button"
          aria-expanded={expanded}
          onClick={() => setSelected(expanded ? null : row.id)}
          className="h-auto w-full flex-col items-start gap-0.5 whitespace-normal px-2 py-2 text-left"
        >
          <span className="line-clamp-2 break-words text-[13px] font-medium">{row.title}</span>
          {detail && (
            <span className="line-clamp-1 break-all text-xs font-normal text-muted-foreground">
              {detail}
            </span>
          )}
        </Button>
        {expanded && (
          <div className="space-y-2 border-l-2 border-primary/25 py-1 pl-2">
            {entry.kind === "session" && (
              <>
                {entry.item.external ? (
                  entry.item.detail && <p className="break-words text-xs">{entry.item.detail}</p>
                ) : (
                  <PetSessionLatestResult
                    sessionId={entry.item.navigation.agentSessionId}
                    running={entry.item.group === "running"}
                  />
                )}
                <div className="flex flex-wrap gap-1.5">
                  {openSource(entry.item)}
                  {askMimi(entry.item)}
                  {cleanup && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      data-pet-progress-dismiss={row.id}
                      title={t("pet.progress.dismissHint")}
                      onClick={() => void runCleanup(cleanup)}
                    >
                      {t("pet.progress.dismiss")}
                    </Button>
                  )}
                  {cleanup && onArchive && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      data-pet-progress-archive={row.id}
                      onClick={() => void onArchive(entry.item).catch(() => {})}
                    >
                      {t("pet.progress.archive")}
                    </Button>
                  )}
                </div>
              </>
            )}
            {entry.kind === "follow-up" && (
              <PetFollowUpSection rows={[entry.row]} onOpen={onOpenSession} onDismiss={onDismiss} />
            )}
            {entry.kind === "delegation" && (
              <>
                {origin && (
                  <Button
                    size="sm"
                    variant="outline"
                    type="button"
                    onClick={() => {
                      const node = document.getElementById("pet-chat-origin-" + origin);
                      node?.scrollIntoView({ block: "center" });
                      node?.focus({ preventScroll: true });
                    }}
                  >
                    {t("pet.progress.origin")}
                  </Button>
                )}
                {entry.requests.map((item) => (
                  <div key={item.id} className="space-y-1">
                    <p className="text-xs">{item.detail ?? item.title}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {openSource(item)}
                      {askMimi(item)}
                    </div>
                  </div>
                ))}
                {cleanup && (
                  <Button
                    size="sm"
                    variant="ghost"
                    type="button"
                    disabled={cleaning}
                    data-pet-progress-abandon={row.id}
                    onClick={async () => {
                      const ended = entry.tasks.every(isTerminalTask);
                      const approved = await confirm({
                        title: t(
                          ended ? "pet.progress.clearRecordTitle" : "pet.progress.abandonTitle",
                        ),
                        message: t(
                          ended ? "pet.progress.clearRecordConfirm" : "pet.progress.abandonConfirm",
                          { title: row.title },
                        ),
                        confirmLabel: t(
                          ended ? "pet.progress.clearRecord" : "pet.progress.abandon",
                        ),
                        destructive: true,
                      });
                      if (approved) await runCleanup(cleanup);
                    }}
                  >
                    {t(
                      entry.tasks.every(isTerminalTask)
                        ? "pet.progress.clearRecord"
                        : "pet.progress.abandon",
                    )}
                  </Button>
                )}
                {entry.tasks.map((task) => (
                  <PetLongTaskCard
                    key={task.id}
                    task={task}
                    busy={longTaskBusyIds.has(task.id)}
                    onControl={(id, action) => void controlLongTask(id, action)}
                    onOpenSession={onOpenSession}
                  />
                ))}
              </>
            )}
          </div>
        )}
      </div>
    );
  }
  const completedActions =
    (onClearCompleted && completedSessionCount > 0) ||
    (onRestoreDismissed && restorableCount > 0) ||
    terminalTaskCount > 0 ? (
      <div className="flex flex-wrap justify-end gap-1 px-1 pb-1">
        {onClearCompleted && completedSessionCount > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-pet-progress-clear-completed="true"
            title={t("pet.work.clearCompletedHint")}
            className="h-7 px-2 text-[11px] text-muted-foreground"
            onClick={onClearCompleted}
          >
            {t("pet.work.clearCompleted")}
          </Button>
        )}
        {onRestoreDismissed && restorableCount > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-pet-progress-restore="true"
            className="h-7 px-2 text-[11px] text-muted-foreground"
            onClick={onRestoreDismissed}
          >
            {t("pet.work.restoreDismissed", { count: restorableCount })}
          </Button>
        )}
        {terminalTaskCount > 0 && (
          <PetLongTaskBulkCleanupButton
            count={terminalTaskCount}
            busy={longTaskCleanupBusy}
            onClear={clearTerminalLongTasks}
          />
        )}
      </div>
    ) : undefined;
  // The active filter keeps its chip even after its count reaches zero.
  const stale = staleProgressCleanup(rows, fixedNow ?? Date.now());
  const nextActions =
    stale.count > 0 ? (
      <div className="flex justify-end px-1 pb-1">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={cleaning}
          data-pet-progress-clean-stale="true"
          className="h-7 px-2 text-[11px] text-muted-foreground"
          onClick={async () => {
            const approved = await confirm({
              title: t("pet.progress.cleanStaleTitle"),
              message: t("pet.progress.cleanStaleConfirm", { count: stale.count }),
              confirmLabel: t("pet.progress.cleanStaleAction"),
              destructive: true,
            });
            if (approved) await runCleanup(stale.cleanup);
          }}
        >
          {t("pet.progress.cleanStale", { count: stale.count })}
        </Button>
      </div>
    ) : undefined;
  const chips = FILTER_STATES.filter((state) => state === only || (counts.get(state) ?? 0) > 0);
  return (
    <div ref={containerRef} data-pet-progress="overview" className="space-y-2 px-3 py-3">
      {chips.length > 0 && (
        <div
          role="group"
          aria-label={t("pet.work.filterLabel")}
          className="flex flex-wrap gap-1.5 px-1"
        >
          {chips.map((state) => (
            <Button
              key={state}
              type="button"
              size="sm"
              variant={only === state ? "secondary" : "ghost"}
              aria-pressed={only === state}
              aria-label={t("pet.progress.filterOnly", { label: t(`pet.progress.${state}`) })}
              data-pet-progress-filter={state}
              className="h-7 gap-1.5 rounded-full px-2.5 text-xs"
              onClick={() => setOnly((current) => (current === state ? null : state))}
            >
              {t(`pet.progress.${state}`)}
              <span className="tabular-nums text-muted-foreground">{counts.get(state) ?? 0}</span>
            </Button>
          ))}
          {only && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-pet-progress-filter="all"
              className="h-7 rounded-full px-2.5 text-xs"
              onClick={() => setOnly(null)}
            >
              {t("pet.progress.filterAll")}
            </Button>
          )}
        </div>
      )}
      {longTaskError && (
        <p role="alert" className="text-xs text-status-err">
          {longTaskError}
        </p>
      )}
      {rows.length === 0 && !completedActions ? (
        <p className="px-2 py-3 text-sm text-muted-foreground">{t("pet.progress.empty")}</p>
      ) : (
        progressOrder.map((state) => {
          if (only && state !== only) return null;
          const group = rows.filter((row) => row.state === state);
          if (state === "cancelled" && !group.length) return null;
          return (
            <ProgressGroup
              key={state}
              state={state}
              rows={group}
              reveal={targetTaskRow}
              actions={
                state === "completed"
                  ? completedActions
                  : state === "next"
                    ? nextActions
                    : undefined
              }
            >
              {renderRow}
            </ProgressGroup>
          );
        })
      )}
    </div>
  );
}
