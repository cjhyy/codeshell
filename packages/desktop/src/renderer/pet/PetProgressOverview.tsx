import React from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import { useConfirm } from "../ui/DialogProvider";
import type { PetSessionSummaryRow, PetSessionProjection } from "../../preload/types";
import { PetFollowUpSection } from "./PetFollowUpSection";
import { PetMimiDelegation, PetMimiTag } from "./PetMimiDelegation";
import { PetSessionLatestResult } from "./PetSessionLatestResult";
import { useOptionalPetState } from "./PetStateProvider";
import type { PetWorkItem } from "./petWorkMap";
import {
  cleanupAbandonsWork,
  groupProgressRowsByProject,
  isTerminalTask,
  mergeProgressCleanups,
  progressRowCleanup,
  staleProgressCleanup,
  type ProgressCleanup,
} from "./petProgressCleanup";
import {
  buildPetProgress,
  progressOrder,
  rowMimiStatus,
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
  /** A deep link to the session Mimi dispatched for one of its records. */
  selectedLongTaskId?: string | null;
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
    longTaskError,
    controlLongTask,
    clearLongTask,
    chatView,
  } = useOptionalPetState();
  const [cleaning, setCleaning] = React.useState(false);
  /** Hide rows (restorable), then close Mimi's records on them: cancel what is unfinished, clear all. */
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
          // One record that cannot be cleared leaves the others to finish; the error shows above.
        }
      }
    } finally {
      setCleaning(false);
    }
  }
  /** Giving up work that has not ended asks first; hiding settled rows does not. */
  async function cleanRow(row: ProgressRow, plan: ProgressCleanup): Promise<boolean> {
    if (cleanupAbandonsWork(plan)) {
      const approved = await confirm({
        title: t("pet.progress.abandonTitle"),
        message: t("pet.progress.abandonConfirm", { title: row.title }),
        confirmLabel: t("pet.progress.abandon"),
        destructive: true,
      });
      if (!approved) return false;
    }
    await runCleanup(plan);
    return true;
  }
  const rows = React.useMemo(
    () => buildPetProgress(longTasks.tasks, delegationReceipts, items, sessions, followUps),
    [longTasks.tasks, delegationReceipts, items, sessions, followUps],
  );
  // The owner's message in Mimi's chat, by its id (the bubble's anchor).
  const origins = React.useMemo(
    () =>
      new Map(
        [...chatView.entries.values()].flatMap((entry) =>
          entry.who === "you" && entry.text.trim() ? [[entry.id, entry.id] as const] : [],
        ),
      ),
    [chatView],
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
          row.entry.kind === "session" &&
          row.entry.mimi?.tasks.some((task) => task.id === selectedLongTaskId),
      )?.id
    : undefined;
  /** A row the user jumped to from another session of the same request. */
  const [jump, setJump] = React.useState<string | null>(null);
  const revealRow = jump ?? targetTaskRow;
  // A deep link always wins over the filter being browsed.
  React.useEffect(() => {
    if (!targetTaskRow) return;
    setJump(null);
    setOnly(null);
    setSelected(targetTaskRow);
  }, [targetTaskRow]);
  React.useEffect(() => {
    if (focusPending) setOnly(null);
  }, [focusPending]);
  React.useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const target = revealRow
      ? Array.from(container.querySelectorAll<HTMLElement>("[data-pet-progress-item]")).find(
          (node) => node.dataset.petProgressItem === revealRow,
        )
      : focusPending
        ? container.querySelector<HTMLElement>('[data-pet-progress-group="pending"]')
        : null;
    target?.scrollIntoView?.({ block: revealRow ? "center" : "start" });
  }, [revealRow, focusPending, only]);

  const completedRows = rows.filter(
    (row) => row.state === "completed" && row.entry.kind === "session",
  );
  /** Hide every completed session row and close Mimi's ended records, listed or not. */
  function clearCompleted() {
    const listed = new Set(
      rows.flatMap((row) =>
        row.entry.kind === "session" ? (row.entry.mimi?.tasks.map((task) => task.id) ?? []) : [],
      ),
    );
    void runCleanup(
      mergeProgressCleanups([
        ...completedRows.flatMap((row) => progressRowCleanup(row) ?? []),
        {
          dismissIds: [],
          tasks: longTasks.tasks.filter(
            (task) => !listed.has(task.id) && task.status !== "failed" && isTerminalTask(task),
          ),
        },
      ]),
    );
  }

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
    const mimi = entry.kind === "session" ? entry.mimi : undefined;
    let detail: string | undefined;
    if (entry.kind === "session") {
      const status = rowMimiStatus(row);
      detail = [
        status ? t(`pet.longTask.status.${status}`) : t(`pet.work.state.${entry.item.state}`),
        // What Mimi is waiting on says more than the session's last summary.
        (status && mimi?.current.waitingFor) ||
          (entry.item.detail === row.title ? entry.item.workspace : entry.item.detail),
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
          {(detail || mimi) && (
            <span className="flex w-full min-w-0 items-center gap-1.5">
              {mimi && <PetMimiTag sessions={mimi.siblings.length + 1} />}
              {detail && (
                <span className="line-clamp-1 min-w-0 break-all text-xs font-normal text-muted-foreground">
                  {detail}
                </span>
              )}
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
                {mimi && (
                  <PetMimiDelegation
                    task={mimi.current}
                    controllable={!mimi.stale}
                    busy={longTaskBusyIds.has(mimi.current.id)}
                    originId={mimi.origins.map((id) => origins.get(id)).find(Boolean)}
                    siblings={mimi.siblings.flatMap((id) => {
                      const sibling = rows.find((candidate) => candidate.id === id);
                      return sibling ? [{ id, title: sibling.title }] : [];
                    })}
                    onSelectSibling={(id) => {
                      setOnly(null);
                      setJump(id);
                      setSelected(id);
                    }}
                    onControl={(id, action) => void controlLongTask(id, action)}
                    onOpenSession={onOpenSession}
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
                      disabled={cleaning}
                      data-pet-progress-dismiss={row.id}
                      title={t("pet.progress.dismissHint")}
                      onClick={() => void cleanRow(row, cleanup)}
                    >
                      {t("pet.progress.dismiss")}
                    </Button>
                  )}
                  {cleanup && onArchive && !mimi?.orphan && (
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      disabled={cleaning}
                      data-pet-progress-archive={row.id}
                      onClick={async () => {
                        // Mimi's record is closed first, so a refused confirmation archives nothing.
                        if (!(await cleanRow(row, { dismissIds: [], tasks: cleanup.tasks })))
                          return;
                        await onArchive(entry.item).catch(() => {});
                      }}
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
          </div>
        )}
      </div>
    );
  }
  const completedActions =
    completedRows.length > 0 || (onRestoreDismissed && restorableCount > 0) ? (
      <div className="flex flex-wrap justify-end gap-1 px-1 pb-1">
        {completedRows.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={cleaning}
            data-pet-progress-clear-completed="true"
            title={t("pet.work.clearCompletedHint")}
            className="h-7 px-2 text-[11px] text-muted-foreground"
            onClick={clearCompleted}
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
              reveal={revealRow}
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
