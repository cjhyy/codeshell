import React from "react";
import { Archive, ExternalLink, Loader2, RefreshCw, Search, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import { writeSettings } from "../settingsBus";
import { useToast } from "../ui/ToastProvider";
import type {
  MimiRecentExternalSession,
  MimiRecentRange,
  MimiRecentSessionsSnapshot,
  MimiRecentSummary,
  MimiRecentSummaryRow,
} from "../../shared/mimi-recent-sessions";
import {
  MIMI_RECENT_RANGES,
  MIMI_RECENT_SUMMARY_MAX_ROWS,
} from "../../shared/mimi-recent-sessions";
import { formatPetRelativeTime } from "./SessionStatusSection";
import type { PetWorkItem } from "./petWorkMap";
import { PetMimiTag } from "./PetMimiDelegation";
import { useOptionalPetState } from "./PetStateProvider";
import {
  RECENT_SOURCES,
  codeshellRecentRows,
  externalRecentRows,
  filterRecentRows,
  groupRecentRows,
  recentRangeStart,
  type RecentGrouping,
  type RecentRow,
  type RecentSource,
} from "./petRecentRows";

/** Refresh while the view is visible; nothing is read while it is hidden. */
export const RECENT_AUTO_REFRESH_MS = 2 * 60_000;
/** Focus events can arrive in bursts; one read per window is enough. */
const FOCUS_REFRESH_MIN_MS = 15_000;
const SETTING_KEYS = {
  claude: "showExternalClaudeSessions",
  codex: "showExternalCodexSessions",
} as const;
type ExternalSource = keyof typeof SETTING_KEYS;

function petSettingsOf(settings: unknown): Record<string, unknown> {
  const pet =
    settings && typeof settings === "object"
      ? (settings as Record<string, unknown>).pet
      : undefined;
  return pet && typeof pet === "object" && !Array.isArray(pet)
    ? (pet as Record<string, unknown>)
    : {};
}

/** Live work keeps its session; only settled sessions can be archived from here. */
function archivable(item: PetWorkItem): boolean {
  return item.state !== "running" && item.state !== "queued" && item.state !== "needs-action";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function PetRecentSessions({
  items,
  active,
  now: fixedNow,
  onOpenItem,
  onOpenExternal,
  onArchive,
}: {
  items: readonly PetWorkItem[];
  active: boolean;
  now?: number;
  onOpenItem: (item: PetWorkItem) => void;
  onOpenExternal: (session: MimiRecentExternalSession) => void;
  onArchive?: (item: PetWorkItem) => Promise<void>;
}) {
  const { t } = useT();
  const api = window.codeshell.pet;
  const { longTasks } = useOptionalPetState();
  const mimiSessionIds = React.useMemo(
    () => new Set(longTasks.tasks.map((task) => task.sessionId)),
    [longTasks.tasks],
  );
  const [range, setRange] = React.useState<MimiRecentRange>(1);
  const [grouping, setGrouping] = React.useState<RecentGrouping>("time");
  const [query, setQuery] = React.useState("");
  const [showCodeShell, setShowCodeShell] = React.useState(true);
  const [pet, setPet] = React.useState<Record<string, unknown>>({});
  const [snapshot, setSnapshot] = React.useState<MimiRecentSessionsSnapshot | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [summary, setSummary] = React.useState<MimiRecentSummary | null>(null);
  const [summaryOpen, setSummaryOpen] = React.useState(true);
  const [summarizing, setSummarizing] = React.useState(false);
  const [summaryError, setSummaryError] = React.useState<string | null>(null);
  const [clock, setClock] = React.useState(() => fixedNow ?? Date.now());
  const sequence = React.useRef(0);
  const lastLoad = React.useRef(0);

  const load = React.useCallback(async () => {
    if (!api.getRecentSessions) return;
    const id = ++sequence.current;
    lastLoad.current = Date.now();
    setLoading(true);
    try {
      const next = await api.getRecentSessions({ sinceDays: range });
      if (id !== sequence.current) return;
      setSnapshot(next);
      setLoadError(null);
    } catch (error) {
      if (id === sequence.current) setLoadError(errorText(error));
    } finally {
      if (id === sequence.current) {
        setLoading(false);
        setClock(fixedNow ?? Date.now());
      }
    }
  }, [api, range, fixedNow]);

  const loadSettings = React.useCallback(async () => {
    try {
      setPet(petSettingsOf(await window.codeshell.getSettings("user")));
    } catch {
      // Toggles keep their last known state; the list still loads.
    }
  }, []);
  const activeRef = React.useRef(active);
  activeRef.current = active;
  // Only a settings write re-reads (a source toggle changes what the Host reads);
  // file activity never does, so the list stays a snapshot.
  React.useEffect(() => {
    const onSettings = () => {
      void loadSettings();
      if (activeRef.current) void load();
    };
    window.addEventListener("codeshell:settings-changed", onSettings);
    return () => window.removeEventListener("codeshell:settings-changed", onSettings);
  }, [loadSettings, load]);

  React.useEffect(() => {
    void loadSettings();
    void api.getRecentSummary?.().then(
      (stored) => stored && setSummary(stored),
      () => {},
    );
  }, [api, loadSettings]);

  React.useEffect(() => {
    if (!active) return;
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, RECENT_AUTO_REFRESH_MS);
    const onFocus = () => {
      if (Date.now() - lastLoad.current >= FOCUS_REFRESH_MIN_MS) void load();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [active, load]);

  const now = fixedNow ?? clock;
  const sources = React.useMemo(() => {
    const enabled = new Set<RecentSource>();
    if (showCodeShell) enabled.add("codeshell");
    // Rows come back only for sources the Host read; a project override can enable one.
    if (snapshot?.sources.claude.enabled) enabled.add("claude");
    if (snapshot?.sources.codex.enabled) enabled.add("codex");
    return enabled;
  }, [showCodeShell, snapshot]);
  const rows = React.useMemo(
    () =>
      filterRecentRows(
        [
          ...codeshellRecentRows(items, recentRangeStart(range, now), mimiSessionIds),
          ...externalRecentRows(snapshot),
        ],
        { sources, query },
      ),
    [items, range, now, snapshot, sources, query, mimiSessionIds],
  );
  const groups = groupRecentRows(rows, grouping, now);

  const toggleExternal = async (source: ExternalSource) => {
    const key = SETTING_KEYS[source];
    const next = { ...pet, [key]: pet[key] !== true };
    setPet(next);
    try {
      await writeSettings("user", { pet: next });
    } catch {
      setPet(pet);
    }
  };

  const statusLabel = (row: RecentRow): string | undefined => {
    if (row.item) return t(`pet.work.state.${row.item.state}`);
    const session = row.external;
    if (!session?.status || session.status === "idle") return undefined;
    if (session.status === "running") return t("pet.recent.status.running");
    if (session.waitingFor === "permission prompt") return t("pet.recent.status.permission");
    if (session.waitingFor === "input needed") return t("pet.recent.status.input");
    return t("pet.recent.status.waiting");
  };
  const latestLine = (row: RecentRow): string | undefined => {
    if (row.item)
      return row.item.detail && row.item.detail !== row.title ? row.item.detail : undefined;
    const latest = row.external?.latest;
    if (!latest) return undefined;
    return latest.role === "user"
      ? t("pet.recent.latestUser", { text: latest.text })
      : t("pet.recent.latestAgent", {
          source: t(`pet.recent.source.${row.source}`),
          text: latest.text,
        });
  };

  const summarize = async () => {
    if (!api.generateRecentSummary || !rows.length || summarizing) return;
    const input: MimiRecentSummaryRow[] = rows.slice(0, MIMI_RECENT_SUMMARY_MAX_ROWS).map((row) => {
      const status = statusLabel(row);
      const latest = latestLine(row);
      return {
        source: row.source,
        title: row.title || t("pet.session.untitled"),
        lastActiveAt: row.lastActiveAt,
        ...(row.project ? { project: row.project } : {}),
        ...(status ? { status } : {}),
        ...(latest ? { latest } : {}),
      };
    });
    setSummarizing(true);
    setSummaryError(null);
    try {
      const next = await api.generateRecentSummary(input);
      if (next) {
        setSummary(next);
        setSummaryOpen(true);
      }
    } catch (error) {
      setSummaryError(errorText(error));
    } finally {
      setSummarizing(false);
    }
  };

  const sourceErrors = (["claude", "codex"] as const).flatMap((source) => {
    const error = snapshot?.sources[source].error;
    return error
      ? [t("pet.recent.sourceError", { source: t(`pet.recent.source.${source}`), error })]
      : [];
  });
  const externalOff =
    snapshot && !snapshot.sources.claude.enabled && !snapshot.sources.codex.enabled;
  const updatedText = loading
    ? t("pet.recent.refreshing")
    : snapshot
      ? t("pet.recent.updated", { time: formatPetRelativeTime(t, snapshot.refreshedAt, now) })
      : "";

  return (
    <div data-pet-recent="sessions" className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 space-y-2 border-b border-border/50 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div
            role="group"
            aria-label={t("pet.recent.sourcesLabel")}
            className="flex flex-wrap gap-1.5"
          >
            {RECENT_SOURCES.map((source) => {
              const pressed =
                source === "codeshell" ? showCodeShell : pet[SETTING_KEYS[source]] === true;
              return (
                <Button
                  key={source}
                  type="button"
                  size="sm"
                  variant={pressed ? "secondary" : "ghost"}
                  aria-pressed={pressed}
                  data-pet-recent-source={source}
                  title={source === "codeshell" ? undefined : t("pet.recent.sourceHint")}
                  className="h-7 rounded-full px-2.5 text-xs"
                  onClick={() =>
                    source === "codeshell"
                      ? setShowCodeShell((value) => !value)
                      : void toggleExternal(source)
                  }
                >
                  {t(`pet.recent.source.${source}`)}
                </Button>
              );
            })}
          </div>
          <span className="ml-auto hidden text-[11px] text-muted-foreground @min-[420px]/work-pane:inline">
            {updatedText}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={t("pet.recent.refresh")}
            title={
              updatedText ? `${t("pet.recent.refresh")} · ${updatedText}` : t("pet.recent.refresh")
            }
            data-pet-recent-refresh="true"
            disabled={loading}
            className="ml-auto h-7 w-7 p-0 @min-[420px]/work-pane:ml-0"
            onClick={() => void load()}
          >
            <RefreshCw
              size={13}
              aria-hidden="true"
              className={loading ? "animate-spin motion-reduce:animate-none" : ""}
            />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-pet-recent-summarize="true"
            disabled={summarizing || rows.length === 0 || !api.generateRecentSummary}
            title={t("pet.recent.summarizeHint")}
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => void summarize()}
          >
            {summarizing ? (
              <Loader2
                size={12}
                aria-hidden="true"
                className="animate-spin motion-reduce:animate-none"
              />
            ) : (
              <Sparkles size={12} aria-hidden="true" />
            )}
            {t(
              summarizing
                ? "pet.recent.summarizing"
                : summary
                  ? "pet.recent.resummarize"
                  : "pet.recent.summarize",
            )}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <div role="group" aria-label={t("pet.recent.rangeLabel")} className="flex gap-0.5">
            {MIMI_RECENT_RANGES.map((days) => (
              <Button
                key={days}
                type="button"
                size="sm"
                variant={range === days ? "secondary" : "ghost"}
                aria-pressed={range === days}
                data-pet-recent-range={days}
                className="h-7 px-2 text-xs"
                onClick={() => setRange(days)}
              >
                {t(`pet.recent.range.d${days}`)}
              </Button>
            ))}
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-pet-recent-grouping={grouping}
            className="h-7 px-2 text-xs"
            onClick={() => setGrouping((value) => (value === "time" ? "project" : "time"))}
          >
            {t(grouping === "time" ? "pet.recent.byTime" : "pet.recent.byProject")}
          </Button>
          <label className="flex min-w-32 flex-1 items-center gap-1.5 rounded-lg border border-border/60 px-2 py-1">
            <Search size={13} aria-hidden="true" className="shrink-0 text-muted-foreground" />
            <input
              type="search"
              value={query}
              aria-label={t("pet.recent.searchLabel")}
              placeholder={t("pet.recent.searchPlaceholder")}
              className="min-w-0 flex-1 bg-transparent text-xs outline-none"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        </div>
      </div>
      <div
        data-pet-world-scroll="true"
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3"
      >
        {summaryError && (
          <p role="alert" className="rounded-lg bg-status-err/10 px-3 py-2 text-xs text-status-err">
            {t("pet.recent.summaryError", { error: summaryError })}
          </p>
        )}
        {summary && summaryOpen && (
          <section
            data-pet-recent-summary="true"
            className="rounded-xl border border-primary/25 bg-primary/5 px-3 py-2.5"
          >
            <div className="flex items-center gap-2">
              <h3 className="text-xs font-medium">{t("pet.recent.summaryTitle")}</h3>
              <span className="text-[11px] text-muted-foreground">
                {t("pet.recent.summaryMeta", {
                  time: formatPetRelativeTime(t, summary.generatedAt, now),
                  count: summary.rowCount,
                })}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={t("pet.recent.summaryHide")}
                className="ml-auto h-6 w-6 p-0"
                onClick={() => setSummaryOpen(false)}
              >
                <X size={12} aria-hidden="true" />
              </Button>
            </div>
            <p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed">
              {summary.text}
            </p>
          </section>
        )}
        {loadError && (
          <p role="status" className="text-xs text-muted-foreground">
            {t("pet.recent.unavailable")}
          </p>
        )}
        {sourceErrors.map((message) => (
          <p key={message} role="status" className="text-xs text-status-warn">
            {message}
          </p>
        ))}
        {externalOff && (
          <p className="text-xs text-muted-foreground">{t("pet.recent.externalOff")}</p>
        )}
        {groups.length === 0 ? (
          <p className="px-1 py-3 text-sm text-muted-foreground">
            {t(query.trim() ? "pet.recent.noMatches" : "pet.recent.empty")}
          </p>
        ) : (
          groups.map((group) => (
            <section key={group.key} data-pet-recent-group={group.key} className="space-y-1">
              <h3 className="px-1 text-[11px] font-medium text-muted-foreground">
                {group.day
                  ? t(`pet.recent.day.${group.day}`)
                  : group.label || t("pet.work.unassignedWorkspace")}
              </h3>
              <ul className="divide-y divide-border/40">
                {group.rows.map((row) => (
                  <RecentRowView
                    key={row.id}
                    row={row}
                    now={now}
                    status={statusLabel(row)}
                    latest={latestLine(row)}
                    onOpen={() =>
                      row.item ? onOpenItem(row.item) : row.external && onOpenExternal(row.external)
                    }
                    onArchive={
                      row.item && onArchive && archivable(row.item)
                        ? () => onArchive(row.item!)
                        : undefined
                    }
                  />
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
    </div>
  );
}

function RecentRowView({
  row,
  now,
  status,
  latest,
  onOpen,
  onArchive,
}: {
  row: RecentRow;
  now: number;
  status?: string;
  latest?: string;
  onOpen: () => void;
  onArchive?: () => Promise<void>;
}) {
  const { t } = useT();
  const toast = useToast();
  const [archiving, setArchiving] = React.useState(false);
  const [archiveError, setArchiveError] = React.useState(false);
  const waiting = row.external?.status === "waiting" || row.item?.group === "pending";
  return (
    <li data-pet-recent-row={row.id} className="group flex items-start gap-2 py-2">
      <span
        className="mt-0.5 shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
        data-pet-recent-badge={row.source}
      >
        {t(`pet.recent.badge.${row.source}`)}
      </span>
      <button
        type="button"
        data-pet-recent-open={row.id}
        className="min-w-0 flex-1 text-left"
        onClick={onOpen}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="line-clamp-1 min-w-0 break-all text-[13px] font-medium">
            {row.title || t("pet.session.untitled")}
          </span>
          {row.mimi && <PetMimiTag />}
        </span>
        <span className="line-clamp-1 text-[11px] text-muted-foreground">
          {[row.project, formatPetRelativeTime(t, row.lastActiveAt, now)]
            .filter(Boolean)
            .join(" · ")}
          {status && (
            <span className={waiting ? "text-status-warn" : undefined}>{` · ${status}`}</span>
          )}
        </span>
        {latest && (
          <span className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
            {latest}
          </span>
        )}
        {archiveError && (
          <span className="mt-0.5 block text-[11px] text-status-err">
            {t("pet.work.archiveSessionError")}
          </span>
        )}
      </button>
      {row.source === "codex" && row.external && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-label={t("pet.recent.openInCodex")}
          title={t("pet.recent.openInCodex")}
          className="h-6 w-6 shrink-0 p-0 opacity-60 group-hover:opacity-100"
          onClick={() =>
            void window.codeshell
              .openExternal(`codex://threads/${row.external!.sessionId}`)
              .catch(() => toast({ message: t("pet.recent.openInCodexFailed"), variant: "error" }))
          }
        >
          <ExternalLink size={12} aria-hidden="true" />
        </Button>
      )}
      {onArchive && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={archiving}
          aria-label={t("pet.work.archiveSessionAria", { title: row.title })}
          title={t("pet.work.archiveSessionHint")}
          className="h-6 w-6 shrink-0 p-0 opacity-60 group-hover:opacity-100"
          onClick={async () => {
            setArchiving(true);
            setArchiveError(false);
            try {
              await onArchive();
            } catch {
              setArchiveError(true);
            } finally {
              setArchiving(false);
            }
          }}
        >
          <Archive size={12} aria-hidden="true" />
        </Button>
      )}
    </li>
  );
}
