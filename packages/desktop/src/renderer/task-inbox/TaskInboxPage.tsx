import { TASK_INBOX_GROUP_HEAD, useTaskInboxSnapshot } from "./useTaskInboxSnapshot";
import { TaskRecordCleanup } from "./TaskRecordCleanup";
import { OperationBatchForm } from "./OperationBatchForm";
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Inbox, ListFilter, Loader2, RefreshCw } from "lucide-react";
import type {
  TaskInboxRecordV1,
  TaskInboxAction,
  TaskInboxActionResult,
  TaskInboxIntent,
  TaskInboxVisibility,
  TaskSource,
  TaskStatus,
} from "../../preload/task-inbox-api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SimpleSelect } from "@/components/ui/simple-select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "../i18n/I18nProvider";
import { useOptionalConfirm } from "../ui/DialogProvider";
import { OperationResolutionReview } from "./OperationResolutionReview";
import {
  TASK_INBOX_GROUPS,
  groupTaskInboxRecords,
  isBackgroundWork,
  taskInboxProject,
  type TaskInboxFilters,
  type TaskInboxGroup,
} from "./taskInboxViewModel";

const SubagentSessionDetail = React.lazy(() =>
  import("../subagents/SubagentSessionDetail").then((module) => ({
    default: module.SubagentSessionDetail,
  })),
);

const SOURCES: TaskSource[] = [
  "session",
  "mimi-delegation",
  "subagent",
  "background-shell",
  "background-job",
  "external-runtime",
];
const STATUSES: TaskStatus[] = [
  "queued",
  "running",
  "waiting",
  "paused",
  "done",
  "failed",
  "cancelled",
  "interrupted",
];
const EMPTY_FILTERS: TaskInboxFilters = { source: "", status: "", project: "", search: "" };
const PAGE_SIZE = TASK_INBOX_GROUP_HEAD;
function formatTaskTime(timestamp: number, lang: string): { iso?: string; label: string } {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return { label: "—" };
  return { iso: date.toISOString(), label: date.toLocaleString(lang === "zh" ? "zh-CN" : "en-US") };
}
const initialCounts = (): Record<TaskInboxGroup, number> => ({
  waiting: PAGE_SIZE,
  running: PAGE_SIZE,
  failed: PAGE_SIZE,
  interrupted: PAGE_SIZE,
  done: PAGE_SIZE,
});

export interface TaskInboxPageProps {
  onOpenTrace?: (sessionId?: string, traceId?: string) => void;
  onOpenTaskInboxRecord?: (record: TaskInboxRecordV1) => void | Promise<void>;
}

export function TaskInboxPage({ onOpenTaskInboxRecord, onOpenTrace }: TaskInboxPageProps = {}) {
  const { t, lang } = useT();
  const confirm = useOptionalConfirm();
  const id = useId();
  const [selectedSubagent, setSelectedSubagent] = useState<TaskInboxRecordV1 | null>(null);
  const [visibility, setVisibility] = useState<TaskInboxVisibility>("visible");
  const { snapshot, complete, loading, error, refresh, loadAll } = useTaskInboxSnapshot(visibility);
  const [actionError, setActionError] = useState<string | null>(null);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const containerRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [visibleCounts, setVisibleCounts] = useState(initialCounts);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const pendingRef = useRef(new Set<string>());
  const [feedback, setFeedback] = useState<string | null>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width >= 1000) setFiltersOpen(false);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [selectedSubagent]);

  const backgroundRecords = useMemo(
    () => (snapshot?.records ?? []).filter(isBackgroundWork),
    [snapshot],
  );
  const grouped = useMemo(
    () => groupTaskInboxRecords(backgroundRecords, filters),
    [backgroundRecords, filters],
  );
  const projects = useMemo(
    () =>
      !complete && snapshot?.projects
        ? snapshot.projects
        : [...new Set(backgroundRecords.map(taskInboxProject).filter(Boolean))].sort(),
    [backgroundRecords, complete, snapshot],
  );
  // Filters and search apply to every record, so they need the complete list.
  const filtering = !!(filters.source || filters.project || filters.status || filters.search);
  // Until the complete list is read, unfiltered counts come from Main.
  const groupCount = (group: TaskInboxGroup) =>
    !complete && !filtering && snapshot?.groupCounts
      ? (snapshot.groupCounts[group] ?? grouped[group].length)
      : grouped[group].length;
  const filteredCount = TASK_INBOX_GROUPS.reduce((count, group) => count + groupCount(group), 0);
  const filter = (key: keyof TaskInboxFilters, value: string) => {
    setFilters((current) => ({ ...current, [key]: value }));
    setVisibleCounts(initialCounts());
  };
  const activeFilterCount =
    [filters.source, filters.project, filters.status].filter(Boolean).length +
    Number(visibility !== "visible");
  useEffect(() => {
    if (filtering) loadAll();
  }, [filtering, loadAll]);
  const clearFilters = () => {
    setVisibility("visible");
    setFilters(EMPTY_FILTERS);
    setVisibleCounts(initialCounts());
    searchRef.current?.focus({ preventScroll: true });
  };
  const renderFilters = (suffix = "") => (
    <>
      <div className="space-y-1.5 text-xs text-muted-foreground">
        <label htmlFor={`${id}-visibility${suffix}`}>{t("taskInbox.visibility")}</label>
        <SimpleSelect
          ariaLabel={t("taskInbox.visibility")}
          triggerProps={{ id: `${id}-visibility${suffix}` }}
          className="h-9 text-foreground"
          value={visibility}
          options={(["visible", "hidden", "all"] as const).map((value) => ({
            value,
            label: t(`taskInbox.views.${value}`),
          }))}
          onChange={(value) => {
            setVisibility(value as TaskInboxVisibility);
            setVisibleCounts(initialCounts());
          }}
        />
      </div>
      <FilterSelect
        id={`${id}-source${suffix}`}
        label={t("taskInbox.source")}
        all={t("taskInbox.all")}
        value={filters.source}
        onChange={(value) => filter("source", value)}
        options={SOURCES.map((source) => ({
          value: source,
          label: t(`taskInbox.sources.${source}`),
        }))}
      />
      <FilterSelect
        id={`${id}-project${suffix}`}
        label={t("taskInbox.project")}
        all={t("taskInbox.all")}
        value={filters.project}
        onChange={(value) => filter("project", value)}
        options={projects.map((project) => ({ value: project, label: project }))}
      />
      <FilterSelect
        id={`${id}-status${suffix}`}
        label={t("taskInbox.status")}
        all={t("taskInbox.all")}
        value={filters.status}
        onChange={(value) => filter("status", value)}
        options={STATUSES.map((status) => ({
          value: status,
          label: t(`taskInbox.statuses.${status}`),
        }))}
      />
    </>
  );
  // A key stays reserved throughout confirmation and execution. A bulk operation
  // excludes row operations until its authoritative response has arrived.
  const runAction = async (key: string, run: () => Promise<TaskInboxActionResult | undefined>) => {
    const busy = pendingRef.current;
    if (busy.has(key) || busy.has("clear") || (key === "clear" && busy.size)) return;
    busy.add(key);
    setPending(new Set(busy));
    setActionError(null);
    setFeedback(null);
    try {
      const result = await run();
      if (!result || !mounted.current) return;
      if (result.status !== "ok") {
        const messages = {
          stale: "taskInbox.actionStale",
          unavailable: "taskInbox.actionUnavailable",
          rejected: "taskInbox.actionRejected",
          failed: "taskInbox.tryAgain",
        } as const;
        const message =
          result.status === "stale"
            ? t(messages.stale)
            : (result.message ?? t(messages[result.status]));
        setActionError(t("taskInbox.actionFailed", { message }));
      }
      refresh();
    } catch (e) {
      if (mounted.current) {
        setActionError(
          t("taskInbox.actionFailed", { message: e instanceof Error ? e.message : String(e) }),
        );
        refresh();
      }
    } finally {
      busy.delete(key);
      if (mounted.current) setPending(new Set(busy));
    }
  };
  const actOnTask = (record: TaskInboxRecordV1, action: TaskInboxAction) =>
    runAction(record.taskKey, async () => {
      if (
        (action === "cancel" || action === "retry") &&
        !(await confirm({
          message: t(action === "cancel" ? "taskInbox.cancelConfirm" : "taskInbox.retryConfirm", {
            title: record.title,
          }),
          confirmLabel: t("taskInbox.confirm"),
          destructive: true,
        }))
      )
        return;
      const result = await window.codeshell.taskInbox.act({
        taskKey: record.taskKey,
        action,
        expectedRevision: record.sourceRevision,
      });
      if (mounted.current && result.status === "ok" && action === "open") {
        if (record.source === "subagent") setSelectedSubagent(result.record ?? record);
        else if (onOpenTaskInboxRecord) await onOpenTaskInboxRecord(result.record ?? record);
        else setActionError(t("taskInbox.openUnavailable"));
      }
      return result;
    });
  const applyIntent = (input: TaskInboxIntent, confirmation?: string) =>
    runAction(input.type === "clear" ? "clear" : input.taskKey, async () => {
      if (
        confirmation &&
        !(await confirm({
          message: confirmation,
          confirmLabel: t("taskInbox.permanentlyDelete"),
          destructive: true,
        }))
      )
        return;
      if (!mounted.current) return;
      const result = await window.codeshell.taskInbox.intent(input);
      if (mounted.current && result.status === "ok") {
        setFeedback(
          input.type === "clear" && result.count !== undefined
            ? t("taskInbox.clearedCount", { count: result.count })
            : t(`taskInbox.feedback.${input.type}`),
        );
      }
      return result;
    });

  if (selectedSubagent)
    return (
      <React.Suspense fallback={<p role="status">{t("taskInbox.loading")}</p>}>
        <SubagentSessionDetail
          agentId={selectedSubagent.sessionId ?? selectedSubagent.sourceId}
          parentSessionId={selectedSubagent.parentSessionId}
          label={selectedSubagent.title}
          running={selectedSubagent.status === "running"}
          onBack={() => setSelectedSubagent(null)}
        />
      </React.Suspense>
    );

  return (
    <main
      ref={containerRef}
      className="@container/tasks flex h-full min-h-0 min-w-0 flex-col bg-background"
    >
      <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-4 py-3 @min-[760px]/tasks:px-6">
        <h1 className="flex flex-wrap items-center gap-2.5 text-xl font-semibold tracking-tight">
          {t("activity.backgroundWork")}
          {snapshot && (
            <span className="rounded-full border border-border/70 px-2.5 py-0.5 text-xs font-normal tabular-nums text-muted-foreground">
              {t("taskInbox.total", { count: filteredCount })}
            </span>
          )}
        </h1>
        <div className="flex items-center gap-1">
          <TaskRecordCleanup
            pending={pending.size > 0}
            onClear={(before, message) =>
              applyIntent(
                before === undefined ? { type: "clear" } : { type: "clear", before },
                message,
              )
            }
          />
          <Button
            type="button"
            ref={refreshRef}
            size="sm"
            variant="outline"
            aria-disabled={loading}
            aria-label={t("taskInbox.refresh")}
            title={t("taskInbox.refresh")}
            className="gap-2 rounded-xl"
            onClick={() => {
              if (!loading) {
                refreshRef.current?.focus();
                refresh();
              }
            }}
          >
            {loading ? (
              <Loader2 size={14} className="animate-spin motion-reduce:animate-none" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            <span className="hidden @min-[480px]/tasks:inline">{t("taskInbox.refresh")}</span>
          </Button>
        </div>
        <p className="col-span-2 line-clamp-2 text-sm text-muted-foreground @min-[480px]/tasks:line-clamp-none">
          {t("activity.backgroundDescription")}
        </p>
      </header>
      <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-end gap-2 px-4 pb-3 @min-[1000px]/tasks:grid-cols-5 @min-[760px]/tasks:px-6">
        <label
          className="min-w-0 space-y-1.5 text-xs text-muted-foreground"
          htmlFor={`${id}-search`}
        >
          <span className="sr-only @min-[1000px]/tasks:not-sr-only">{t("taskInbox.search")}</span>
          <Input
            id={`${id}-search`}
            ref={searchRef}
            type="search"
            placeholder={t("activity.taskSearch")}
            value={filters.search}
            onChange={(event) => filter("search", event.target.value)}
            className="h-9 rounded-lg"
          />
        </label>
        <div className="@min-[1000px]/tasks:hidden">
          <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" className="h-9 gap-2 rounded-lg">
                <ListFilter size={14} aria-hidden />
                {t("taskInbox.filters")}
                {activeFilterCount > 0 && (
                  <span className="rounded-full bg-accent px-1.5 text-xs tabular-nums">
                    {activeFilterCount}
                  </span>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              className="max-h-[var(--radix-popover-content-available-height)] w-80 space-y-3 overflow-y-auto p-3"
              aria-label={t("taskInbox.filters")}
              onCloseAutoFocus={(event) => {
                if ((containerRef.current?.getBoundingClientRect().width ?? 0) >= 1000) {
                  event.preventDefault();
                  searchRef.current?.focus();
                }
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-medium">{t("taskInbox.filters")}</h2>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={activeFilterCount === 0}
                  onClick={() => {
                    setVisibility("visible");
                    setFilters((current) => ({ ...current, source: "", project: "", status: "" }));
                    setVisibleCounts(initialCounts());
                  }}
                >
                  {t("taskInbox.clearFilters")}
                </Button>
              </div>
              {renderFilters("-compact")}
            </PopoverContent>
          </Popover>
        </div>
        <div className="hidden @min-[1000px]/tasks:contents">{renderFilters()}</div>
      </div>
      {(activeFilterCount > 0 || filters.search) && filteredCount > 0 && (
        <div className="shrink-0 px-4 pb-2 @min-[760px]/tasks:px-6">
          <Button type="button" size="sm" variant="ghost" onClick={clearFilters}>
            {t("activity.clearFilters")}
          </Button>
        </div>
      )}
      <div
        className="min-h-0 flex-1 overflow-y-auto px-4 pb-6 @min-[760px]/tasks:px-6"
        aria-busy={loading}
      >
        {error && (
          <p
            role="alert"
            className="mb-3 rounded-xl border border-status-err/20 bg-status-err/5 p-3 text-sm text-status-err"
          >
            {t("taskInbox.listFailed", { message: error })}
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-disabled={loading}
              className="ml-3"
              onClick={() => {
                if (!loading) {
                  refreshRef.current?.focus({ preventScroll: true });
                  refresh();
                }
              }}
            >
              {t("activity.retry")}
            </Button>
          </p>
        )}
        {feedback && (
          <p role="status" className="mb-3 text-sm text-muted-foreground">
            {feedback}
          </p>
        )}
        {actionError && (
          <p
            role="alert"
            className="mb-3 rounded-xl border border-status-warn/20 bg-status-warn/5 p-3 text-sm"
          >
            {actionError}
          </p>
        )}
        {snapshot?.errors.map((entry) => (
          <p
            role="alert"
            key={entry.source}
            className="mb-3 rounded-xl border border-status-warn/20 bg-status-warn/5 p-3 text-sm"
          >
            {t("taskInbox.partialError", {
              source: t(`taskInbox.sources.${entry.source}`),
              message: entry.message,
            })}
          </p>
        ))}
        {!snapshot && loading ? (
          <p role="status" className="py-10 text-center text-sm text-muted-foreground">
            {t("taskInbox.loading")}
          </p>
        ) : !snapshot ? (
          <p role="status" className="py-10 text-center text-sm text-muted-foreground">
            {t("activity.unavailable")}
          </p>
        ) : filteredCount === 0 ? (
          <div
            role="status"
            className="flex flex-col items-center gap-3 py-10 text-sm text-muted-foreground"
          >
            <Inbox size={24} aria-hidden />
            {t(backgroundRecords.length ? "taskInbox.noMatches" : "taskInbox.empty")}
            {(activeFilterCount > 0 || filters.search) && (
              <Button type="button" size="sm" variant="outline" onClick={clearFilters}>
                {t("activity.clearFilters")}
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-5">
            {TASK_INBOX_GROUPS.map(
              (group) =>
                groupCount(group) > 0 && (
                  <section key={group} aria-labelledby={`${id}-${group}`}>
                    <h2 id={`${id}-${group}`} className="mb-2.5 flex gap-2 text-sm font-semibold">
                      {t(`taskInbox.groups.${group}`)}
                      <span className="font-normal tabular-nums text-muted-foreground">
                        {groupCount(group)}
                      </span>
                    </h2>
                    <ul className="grid gap-3 @min-[1000px]/tasks:grid-cols-2">
                      {grouped[group].slice(0, visibleCounts[group]).map((record) => (
                        <li key={record.taskKey}>
                          <article
                            aria-label={record.title}
                            data-task-key={record.taskKey}
                            className="flex h-full min-w-0 flex-col gap-3 rounded-2xl border border-border/70 bg-card/70 p-4"
                          >
                            <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                              <h3 className="min-w-0 flex-1 break-words text-sm font-semibold">
                                {record.title}
                              </h3>
                              <span
                                className={`text-xs ${group === "failed" ? "text-status-err" : group === "waiting" ? "text-status-warn" : "text-muted-foreground"}`}
                              >
                                {t(`taskInbox.statuses.${record.status}`)}
                              </span>
                            </div>
                            <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                              <span>{t(`taskInbox.sources.${record.source}`)}</span>
                              {taskInboxProject(record) && (
                                <span
                                  title={record.workspacePath ?? record.projectId}
                                  className="min-w-0 break-all"
                                >
                                  {record.workspacePath ?? record.projectId}
                                </span>
                              )}
                              <time
                                dateTime={formatTaskTime(record.updatedAt, lang).iso}
                                title={t("taskInbox.updated")}
                              >
                                {formatTaskTime(record.updatedAt, lang).label}
                              </time>
                            </div>
                            {record.summary && (
                              <p
                                className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-sm leading-relaxed [overflow-wrap:anywhere]"
                                tabIndex={0}
                                aria-label={t("activity.summary")}
                              >
                                {record.summary}
                              </p>
                            )}
                            {record.error && (
                              <p
                                className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-xs text-status-err [overflow-wrap:anywhere]"
                                tabIndex={0}
                                aria-label={t("activity.taskError")}
                              >
                                {record.error}
                              </p>
                            )}
                            {record.artifacts.length > 0 && (
                              <ul
                                aria-label={t("taskInbox.artifacts")}
                                className="space-y-1 text-xs text-muted-foreground"
                              >
                                {record.artifacts.slice(0, 8).map((artifact, index) => (
                                  <li
                                    key={`${artifact.uri}:${index}`}
                                    className="break-all"
                                    title={artifact.uri}
                                  >
                                    {artifact.label}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {record.hidden && (
                              <span className="text-xs text-muted-foreground">
                                {t("taskInbox.views.hidden")}
                              </span>
                            )}
                            {record.stale && (
                              <p role="status" className="text-xs text-status-warn">
                                {t("taskInbox.stale")}
                              </p>
                            )}
                            {record.sessionId &&
                              ["session", "legacy-run", "subagent"].includes(record.source) && (
                                <OperationResolutionReview sessionId={record.sessionId} />
                              )}
                            {record.sessionId && record.source === "session" && (
                              <OperationBatchForm
                                key={record.sessionId}
                                sessionId={record.sessionId}
                              />
                            )}
                            <div className="mt-auto flex flex-wrap items-center gap-2">
                              {onOpenTrace && (record.sessionId || record.runId) && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => onOpenTrace(record.sessionId, record.runId)}
                                >
                                  {t("activity.viewTrace")}
                                </Button>
                              )}
                              {record.capabilities.map((action) => (
                                <Button
                                  type="button"
                                  key={action}
                                  size="sm"
                                  variant={action === "cancel" ? "destructive" : "outline"}
                                  disabled={record.stale && action !== "open"}
                                  aria-disabled={
                                    pending.has(record.taskKey) ||
                                    pending.has("clear") ||
                                    (record.stale && action !== "open")
                                  }
                                  aria-label={t("taskInbox.actionLabel", {
                                    action: t(`taskInbox.actions.${action}`),
                                    title: record.title,
                                  })}
                                  onClick={() => void actOnTask(record, action)}
                                >
                                  {t(`taskInbox.actions.${action}`)}
                                </Button>
                              ))}
                              {!record.capabilities.some((action) => action !== "open") && (
                                <span className="text-xs text-muted-foreground">
                                  {t("taskInbox.readonly")}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-disabled={pending.has(record.taskKey) || pending.has("clear")}
                                aria-label={t("taskInbox.actionLabel", {
                                  action: t(record.hidden ? "taskInbox.unhide" : "taskInbox.hide"),
                                  title: record.title,
                                })}
                                onClick={() =>
                                  void applyIntent({
                                    type: record.hidden ? "unhide" : "hide",
                                    taskKey: record.taskKey,
                                    expectedRevision: record.sourceRevision,
                                  })
                                }
                              >
                                {t(record.hidden ? "taskInbox.unhide" : "taskInbox.hide")}
                              </Button>
                              {["done", "failed", "cancelled", "interrupted"].includes(
                                record.status,
                              ) && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="text-destructive"
                                  disabled={record.stale}
                                  aria-disabled={
                                    record.stale ||
                                    pending.has(record.taskKey) ||
                                    pending.has("clear")
                                  }
                                  aria-label={t("taskInbox.actionLabel", {
                                    action: t("taskInbox.deleteRecord"),
                                    title: record.title,
                                  })}
                                  onClick={() =>
                                    void applyIntent(
                                      {
                                        type: "delete",
                                        taskKey: record.taskKey,
                                        expectedRevision: record.sourceRevision,
                                      },
                                      t("taskInbox.confirmDelete", { title: record.title }),
                                    )
                                  }
                                >
                                  {t("taskInbox.deleteRecord")}
                                </Button>
                              )}
                            </div>
                          </article>
                        </li>
                      ))}
                    </ul>
                    {groupCount(group) > visibleCounts[group] && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="mt-3"
                        onClick={() => {
                          loadAll();
                          setVisibleCounts((counts) => ({
                            ...counts,
                            [group]: counts[group] + PAGE_SIZE,
                          }));
                        }}
                        aria-label={`${t("taskInbox.loadMore")}：${t(`taskInbox.groups.${group}`)}`}
                      >
                        {t("taskInbox.loadMore")}
                      </Button>
                    )}
                  </section>
                ),
            )}
          </div>
        )}
      </div>
    </main>
  );
}

function FilterSelect({
  id,
  label,
  all,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  all: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5 text-xs text-muted-foreground">
      <label htmlFor={id}>{label}</label>
      <SimpleSelect
        ariaLabel={label}
        triggerProps={{ id }}
        value={value}
        onChange={onChange}
        options={[{ value: "", label: all }, ...options]}
        className="h-9 text-foreground"
      />
    </div>
  );
}
