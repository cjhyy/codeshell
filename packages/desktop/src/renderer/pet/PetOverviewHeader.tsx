import React from "react";
import { CircleDot, Clock3, ListTodo, Radio, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";

export type PetActivityFilter = "running" | "pending" | "follow-up";

export interface PetOverviewHeaderProps {
  filter?: PetActivityFilter | null;
  onFilter?: (filter: PetActivityFilter) => void;
  runningCount?: number;
  pendingCount?: number;
  followUpCount?: number;
  observedAt?: number;
  /** Fixed clock for tests; without it the header keeps its own 30-second clock. */
  now?: number;
  loading?: boolean;
  reconciling?: boolean;
  retrying?: boolean;
  chatError?: string;
}

/** The rail is a live overview: its most useful numbers never need a disclosure. */
export function PetOverviewHeader({
  filter = null,
  onFilter,
  runningCount = 0,
  pendingCount = 0,
  followUpCount = 0,
  observedAt,
  now: fixedNow,
  loading = false,
  reconciling = false,
  retrying = false,
  chatError,
}: PetOverviewHeaderProps) {
  const { t } = useT();
  const [clock, setClock] = React.useState(() => Date.now());
  // "Updated just now" must age while no projection event arrives.
  React.useEffect(() => {
    if (fixedNow !== undefined || observedAt === undefined) return;
    setClock(Date.now());
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [fixedNow, observedAt]);
  const now = fixedNow ?? clock;
  const minutes =
    observedAt === undefined ? undefined : Math.floor(Math.max(0, now - observedAt) / 60_000);
  const exceptionalStatus = loading
    ? t("pet.overview.loading")
    : retrying
      ? t("pet.overview.retrying")
      : reconciling
        ? t("pet.overview.reconciling")
        : null;
  const freshness =
    minutes === undefined
      ? t("pet.overview.notSynced")
      : minutes < 1
        ? t("pet.overview.updatedNow")
        : t("pet.overview.updatedMinutes", { count: minutes });
  const stats = [
    {
      key: "running",
      label: t("pet.overview.runningLabel"),
      count: runningCount,
      icon: CircleDot,
      tone: "text-status-running",
      background: "bg-status-running/8",
    },
    {
      key: "pending",
      label: t("pet.overview.pendingLabel"),
      count: pendingCount,
      icon: ListTodo,
      tone: pendingCount > 0 ? "text-status-warn" : "text-muted-foreground",
      background: pendingCount > 0 ? "bg-status-warn/10" : "bg-muted/45",
    },
    {
      key: "follow-up",
      label: t("pet.overview.followUpLabel"),
      count: followUpCount,
      icon: Sparkles,
      tone: followUpCount > 0 ? "text-primary" : "text-muted-foreground",
      background: followUpCount > 0 ? "bg-primary/8" : "bg-muted/45",
    },
  ] as const;
  return (
    <header
      className="shrink-0 border-b border-border/50 px-4 pb-4 pt-5"
      aria-label={t("pet.overview.title")}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <Radio size={15} className="text-primary" aria-hidden="true" />
            {t("pet.overview.activityTitle")}
          </h2>
          <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
            {t("pet.overview.activitySubtitle")}
          </p>
        </div>
      </div>
      <div
        role="group"
        className="mt-4 grid grid-cols-3 gap-2"
        aria-label={t("pet.overview.summaryLabel")}
      >
        {stats.map(({ key, label, count, icon: Icon, tone, background }) => (
          <Button
            key={key}
            type="button"
            variant="ghost"
            data-pet-overview-stat={key}
            aria-pressed={filter === key}
            disabled={loading || !onFilter}
            onClick={() => onFilter?.(key)}
            className={`h-auto min-w-0 flex-col items-start gap-1.5 rounded-xl px-2.5 py-2 text-left ${background} ${filter === key ? "ring-2 ring-inset ring-primary/60" : ""}`}
          >
            <span className="flex items-center gap-1.5 text-[11px] leading-4 text-muted-foreground">
              <Icon size={12} className={tone} aria-hidden="true" />
              {label}
            </span>
            <span className={`text-xl font-semibold tabular-nums ${tone}`}>
              {loading ? "—" : count}
            </span>
          </Button>
        ))}
      </div>
      <p
        className={`mt-3 flex items-center gap-1.5 text-[10px] leading-4 ${exceptionalStatus ? "text-status-warn" : "text-muted-foreground"}`}
      >
        <Clock3 size={11} aria-hidden="true" />
        {/* Only exceptional states are announced; the ticking age is not. */}
        <span role="status" aria-live="polite">
          {exceptionalStatus}
        </span>
        {!exceptionalStatus && <span>{freshness}</span>}
      </p>
      {chatError && (
        <p
          className="mt-3 rounded-xl bg-status-warn/10 px-3 py-2 text-xs text-status-warn"
          role="status"
        >
          {chatError} · {t("pet.overview.chatFailureFallback")}
        </p>
      )}
    </header>
  );
}
