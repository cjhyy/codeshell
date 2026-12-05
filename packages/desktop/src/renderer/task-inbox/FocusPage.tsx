import { useCallback, useEffect, useRef, useState } from "react";
import type {
  FocusCommand,
  FocusItem,
  FocusUsage,
  FocusUsageCount,
  FocusSummaryReply,
} from "../../shared/focus-items";
import type { TaskInboxRecordV1 } from "../../preload/task-inbox-api";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";
import type { TaskInboxPageProps } from "./TaskInboxPage";

export function FocusPage({
  onOpenTaskInboxRecord,
}: Pick<TaskInboxPageProps, "onOpenTaskInboxRecord">) {
  const { t } = useT();
  const api = window.codeshell.taskInbox;
  const visibleView = useRef<string | undefined>(undefined);
  const [summary, setSummary] = useState<FocusSummaryReply>();
  const [summarizing, setSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState(false);
  const [items, setItems] = useState<FocusItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [sources, setSources] = useState<Record<string, TaskInboxRecordV1 | null>>({});
  const [candidates, setCandidates] = useState<TaskInboxRecordV1[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [check, setCheck] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [period, setPeriod] = useState<7 | 30 | 90>(30);
  const [usage, setUsage] = useState<FocusUsage>();
  const [usageUnavailable, setUsageUnavailable] = useState(false);
  const selected = items.find((item) => item.id === selectedId);

  const activeSummary = summary?.summaries.find(
    (row) =>
      row.itemId === selected?.id &&
      row.revision === selected?.revision &&
      Object.entries(row.sourceVersions).every(
        ([key, version]) => sources[key]?.sourceRevision === version,
      ),
  );
  const summarize = useCallback(
    async (automatic: boolean) => {
      const id = visibleView.current;
      if (!id) return;
      setSummarizing(true);
      setSummaryError(false);
      try {
        const result = await api.focusSummary?.(id, automatic);
        if (visibleView.current === id && result) setSummary(result);
      } catch {
        if (visibleView.current === id) setSummaryError(true);
      } finally {
        if (visibleView.current === id) setSummarizing(false);
      }
    },
    [api],
  );
  useEffect(() => {
    let current = true;
    const visibility = async () => {
      const existing = visibleView.current;
      if (document.visibilityState === "hidden") {
        visibleView.current = undefined;
        setSummarizing(false);
        if (existing) await api.focusView?.(existing, false);
        return;
      }
      if (existing) return;
      const id = crypto.randomUUID();
      visibleView.current = id;
      await api.focusView?.(id, true);
      if (current && visibleView.current === id) await summarize(true);
    };
    const changed = () =>
      void visibility().catch(() => {
        if (current) setSummaryError(true);
      });
    changed();
    document.addEventListener("visibilitychange", changed);
    return () => {
      current = false;
      document.removeEventListener("visibilitychange", changed);
      const id = visibleView.current;
      visibleView.current = undefined;
      if (id) void api.focusView?.(id, false).catch(() => {});
    };
  }, [api, summarize]);
  const reportError = useCallback(() => setError(t("activity.unavailable")), [t]);
  const reload = useCallback(async () => {
    const reply = await api.focus?.({ type: "list" });
    if (reply && "items" in reply) setItems(reply.items);
  }, [api]);
  useEffect(() => {
    void reload().catch(reportError);
    return api.onFocusChanged?.(() => void reload().catch(reportError));
  }, [api, reload, reportError]);
  useEffect(() => {
    let current = true;
    setUsageUnavailable(false);
    void api
      .focusUsage?.(period)
      .then((result) => {
        if (current) setUsage(result);
      })
      .catch(() => {
        if (current) {
          setUsage(undefined);
          setUsageUnavailable(true);
        }
      });
    return () => {
      current = false;
    };
  }, [api, period, items, summary]);
  const format = (row?: FocusUsageCount) =>
    row
      ? [
          t("activity.focusUsageCounts", {
            requests: row.providerRequests,
            rounds: row.externalRounds,
            tokens: row.totalTokens,
          }),
          t("activity.focusUsageCost", {
            cost: row.estimatedUsd.toFixed(4),
            unknown: row.unknownCost,
          }),
          ...(row.unknownUsage
            ? [t("activity.focusUsageUnknown", { unknown: row.unknownUsage })]
            : []),
        ].join(" · ")
      : t("activity.focusUsageEmpty");
  const readCandidates = useCallback(
    async (after?: string) => {
      const next = await api.focusSources?.({ limit: 30, ...(after && { cursor: after }) });
      if (!next) return;
      setCandidates((rows) =>
        after
          ? [
              ...rows,
              ...next.records.filter(
                (record) => !rows.some((row) => row.taskKey === record.taskKey),
              ),
            ]
          : next.records,
      );
      setCursor(next.nextCursor);
    },
    [api],
  );
  useEffect(() => {
    void readCandidates().catch(reportError);
  }, [readCandidates, reportError]);
  const selectedKeys = JSON.stringify(selected?.taskKeys ?? []);
  useEffect(() => {
    let valid = true;
    const refresh = async () => {
      const keys: string[] = JSON.parse(selectedKeys);
      const resolved = await Promise.all(
        keys.map(async (key) => [key, (await api.focusSource?.(key)) ?? null] as const),
      );
      if (valid) setSources(Object.fromEntries(resolved));
    };
    void refresh().catch(reportError);
    const unsubscribe = api.onChanged(() => void refresh().catch(reportError));
    return () => {
      valid = false;
      unsubscribe();
    };
  }, [api, selectedKeys, reportError]);

  async function save(command: FocusCommand) {
    setSaving(true);
    setError("");
    try {
      const result = await api.focus?.(command);
      if (!result || !("item" in result)) return;
      const { item, status } = result;
      setItems((rows) => [item, ...rows.filter((row) => row.id !== item.id)]);
      setSelectedId(item.id);
      if (status === "stale") {
        setError(t("activity.focusChanged"));
        return;
      }
      setChosen([]);
      if (command.type === "create") setName("");
      if (command.type === "edit" && command.checklist) setCheck("");
    } catch {
      reportError();
    } finally {
      setSaving(false);
    }
  }
  const edit = (
    change: Omit<Extract<FocusCommand, { type: "edit" }>, "type" | "id" | "expectedRevision">,
  ) => {
    if (selected && !saving)
      void save({ type: "edit", id: selected.id, expectedRevision: selected.revision, ...change });
  };
  async function open(key: string) {
    try {
      const source = await api.focusSource?.(key);
      if (source) await onOpenTaskInboxRecord?.(source);
      else reportError();
    } catch {
      reportError();
    }
  }

  return (
    <main className="flex h-full min-w-0 flex-col gap-5 overflow-auto bg-background p-5 lg:p-8">
      <h1 className="text-2xl font-semibold tracking-tight">{t("activity.focus")}</h1>
      <section className="grid gap-2 rounded-lg border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-medium">{t("activity.focusUsage")}</h2>
          <label className="flex items-center gap-2 text-sm">
            {t("activity.focusUsagePeriod")}
            <select
              className="rounded border bg-background px-2 py-1"
              value={period}
              onChange={(event) => setPeriod(Number(event.target.value) as 7 | 30 | 90)}
            >
              {[7, 30, 90].map((days) => (
                <option key={days} value={days}>
                  {t("activity.focusUsageDays", { days })}
                </option>
              ))}
            </select>
          </label>
        </div>
        {usage && (
          <dl className="grid gap-2 text-sm">
            <div className="grid gap-0.5">
              <dt>{t("activity.focusUsageTotal")}</dt>
              <dd>{format(usage.total)}</dd>
            </div>
            <div className="grid gap-0.5">
              <dt>{t("activity.focusUsageShared")}</dt>
              <dd>{format(usage.shared)}</dd>
            </div>
            {!!(usage.summary.providerRequests || usage.summary.externalRounds) && (
              <div className="grid gap-0.5">
                <dt>{t("activity.focusUsageSummary")}</dt>
                <dd>{format(usage.summary)}</dd>
              </div>
            )}
          </dl>
        )}
        {usageUnavailable && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("activity.unavailable")}
          </p>
        )}
        {usage?.incomplete && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("activity.focusUsageIncomplete")}
          </p>
        )}
      </section>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={summarizing}
          onClick={() => void summarize(false)}
        >
          {t(summarizing ? "activity.focusSummarizing" : "activity.focusUpdateSummary")}
        </Button>
        {summaryError && (
          <p className="text-sm text-muted-foreground" role="status">
            {t("activity.focusSummaryUnavailable")}
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="grid min-w-0 gap-6 xl:grid-cols-[250px_minmax(0,1fr)]">
        <aside aria-label={t("activity.focus")} className="flex flex-col gap-1">
          {!!summary?.suggestions.length && !items.length && (
            <section className="mb-3 grid gap-1 rounded border p-2">
              <h2 className="text-sm font-medium">{t("activity.focusSuggested")}</h2>
              {summary.suggestions.map((suggestion) => (
                <Button
                  key={suggestion.taskKeys.join("|")}
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setChosen(suggestion.taskKeys);
                    setName(suggestion.title);
                  }}
                >
                  {suggestion.title}
                </Button>
              ))}
            </section>
          )}
          {items.map((item) => (
            <Button
              key={item.id}
              variant={item.id === selectedId ? "secondary" : "ghost"}
              aria-current={item.id === selectedId}
              className="h-auto min-h-10 justify-start gap-2 whitespace-normal text-start"
              onClick={() => {
                setSelectedId(item.id);
                setChosen([]);
                setCheck("");
              }}
            >
              <span className="flex-1">{item.title}</span>
              <span className="text-xs text-muted-foreground">
                {item.completed ||
                (item.checklist.length && item.checklist.every((row) => row.completed))
                  ? t("activity.focusDone")
                  : t("activity.focusOpen")}
              </span>
            </Button>
          ))}
          <form
            className="mt-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!saving && name.trim())
                void save({ type: "create", title: name, taskKeys: chosen });
            }}
          >
            <input
              aria-label={t("activity.focusName")}
              maxLength={200}
              value={name}
              placeholder={t("activity.focusName")}
              onChange={(event) => setName(event.target.value)}
              className="min-w-0 flex-1 rounded border bg-background px-2 text-sm"
            />
            <Button type="submit" disabled={saving || !name.trim()}>
              {t("activity.focusCreate")}
            </Button>
          </form>
        </aside>
        <div className="min-w-0 space-y-5">
          {selected && (
            <section data-focus-detail className="space-y-3 rounded-lg border p-4">
              <header className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-lg font-medium">{selected.title}</h2>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={selected.completed}
                    disabled={saving}
                    onChange={(event) => edit({ completed: event.target.checked })}
                  />
                  {t("activity.focusConfirm")}
                </label>
              </header>
              {usage && (
                <p className="text-sm text-muted-foreground">{format(usage.byItem[selected.id])}</p>
              )}
              {activeSummary && (
                <div className="grid gap-1 rounded bg-muted/40 p-2 text-sm">
                  <p>{activeSummary.text}</p>
                  {activeSummary.evidence.map(
                    (key) =>
                      sources[key] && (
                        <button
                          key={key}
                          type="button"
                          className="w-fit text-left text-xs underline"
                          onClick={() => void open(key)}
                        >
                          {sources[key]?.title}
                        </button>
                      ),
                  )}
                </div>
              )}
              {selected.taskKeys.map((key) => {
                const record = sources[key];
                return (
                  <div
                    key={key}
                    data-focus-source-row
                    className="flex flex-wrap items-center justify-between gap-2 border-t py-2 text-sm"
                  >
                    {record ? (
                      <button
                        type="button"
                        className="text-start font-medium underline-offset-2 hover:underline"
                        onClick={() => void open(key)}
                      >
                        {record.title}
                      </button>
                    ) : (
                      <span>{t("activity.focusMissing")}</span>
                    )}
                    <div className="flex items-center gap-2">
                      {record && (
                        <span className="text-xs text-muted-foreground">
                          {t(`taskInbox.statuses.${record.status}`)}
                        </span>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => edit({ detach: [key] })}
                      >
                        {t("activity.focusDetach")}
                      </Button>
                    </div>
                  </div>
                );
              })}
              <div className="space-y-2 border-t pt-3">
                <h3 className="text-sm font-medium">
                  {t("activity.focusChecklist")}{" "}
                  {selected.checklist.filter((row) => row.completed).length}/
                  {selected.checklist.length}
                </h3>
                {selected.checklist.map((row) => (
                  <label key={row.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={row.completed}
                      disabled={saving}
                      onChange={() =>
                        edit({
                          checklist: selected.checklist.map((entry) =>
                            entry.id === row.id ? { ...entry, completed: !entry.completed } : entry,
                          ),
                        })
                      }
                    />
                    {row.title}
                  </label>
                ))}
                <form
                  className="flex gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (check.trim())
                      edit({
                        checklist: [
                          ...selected.checklist,
                          { id: crypto.randomUUID(), title: check, completed: false },
                        ],
                      });
                  }}
                >
                  <input
                    aria-label={t("activity.focusChecklist")}
                    maxLength={200}
                    placeholder={t("activity.focusChecklist")}
                    value={check}
                    onChange={(event) => setCheck(event.target.value)}
                    className="min-w-0 flex-1 rounded border bg-background px-2 text-sm"
                  />
                  <Button
                    type="submit"
                    disabled={!check.trim() || saving || selected.checklist.length >= 64}
                    size="sm"
                    variant="outline"
                  >
                    {t("activity.focusAddCheck")}
                  </Button>
                </form>
              </div>
            </section>
          )}
          <section className="space-y-2 rounded-lg border p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-medium">{t("activity.focusSources")}</h2>
              {selected && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => edit({ attach: chosen })}
                  disabled={!chosen.length || saving}
                >
                  {t("activity.focusAttach")}
                </Button>
              )}
            </div>
            {candidates
              .filter((record) => !selected?.taskKeys.includes(record.taskKey))
              .map((record) => (
                <label
                  key={record.taskKey}
                  className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted"
                >
                  <input
                    type="checkbox"
                    checked={chosen.includes(record.taskKey)}
                    disabled={chosen.length >= 64 && !chosen.includes(record.taskKey)}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setChosen((keys) =>
                        checked
                          ? [...keys, record.taskKey]
                          : keys.filter((key) => key !== record.taskKey),
                      );
                    }}
                  />
                  {record.title}
                </label>
              ))}
            {cursor && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void readCandidates(cursor).catch(reportError)}
              >
                {t("activity.focusMore")}
              </Button>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}
