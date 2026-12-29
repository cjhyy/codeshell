import { useId, useRef, useState } from "react";
import { ChevronDown, PanelsTopLeft } from "lucide-react";
import { panelDirectoryLabel } from "./panelConsoleChoices";
import { useT } from "../i18n/I18nProvider";
import type { PanelEntry } from "./PanelRegistry";
import { PanelStartupSettings } from "./PanelStartupSettings";
import { StartupTotals, useStartupTotals } from "./startupTotals";

interface Row {
  entry: PanelEntry;
  title: string;
}

const withCLI = "grid grid-cols-[minmax(0,1fr)_4.5rem_4rem] items-center gap-x-1";
const viewsOnly = "grid grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-x-1";

/** Keep the version and both independent choices visible together. Reuse the
 * same control instances when expanding a row during a preference read. */
export function PanelStartupList({
  projectPath,
  panels,
  titleId,
  onOpen,
  onPickConsole,
  children,
}: {
  projectPath: string;
  panels: Row[];
  titleId: string;
  onOpen?: (visibleKinds: ReadonlySet<string>) => void;
  onPickConsole?: (appId: string) => void;
  children: React.ReactNode;
}) {
  const { t } = useT();
  const overview = panels.length > 1;
  const showCLI = Boolean(
    window.codeshell.panelDesktopConsolePreference &&
    panels.some(
      ({ entry: { startup } }) => startup?.hasConsole && startup.packageDigest && startup.version,
    ),
  );
  const columns = showCLI ? withCLI : viewsOnly;
  const [counts, update] = useStartupTotals();
  const runs = counts.failed ? "?" : counts.checking ? "…" : counts.run;
  const review = showCLI ? counts.failed + counts.review : 0;
  const list = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const locate = () => {
    // Follow the current visual order, even after filtering or a package
    // change. Focus the title so the user can read the reason before acting.
    const rows = Array.from(
      list.current?.querySelectorAll<HTMLElement>(
        "article:has([data-startup-issue]) [data-startup-title]",
      ) ?? [],
    );
    if (!rows.length) return;
    const last = previous.current ? rows.indexOf(previous.current) : -1;
    const next = rows[(last + 1) % rows.length]!;
    previous.current = next;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "center" });
  };
  return (
    <>
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-2">
        <h2 id={titleId} className="text-sm font-semibold">
          {t("panels.launcher.startupSettings")}
        </h2>
        {onOpen && counts.open > 0 && (
          <button
            type="button"
            data-open-startup-views=""
            title={t("panels.launcher.openNowHint")}
            aria-label={t("panels.launcher.openNowLabel", { count: counts.open })}
            className="inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-primary hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => onOpen(new Set(panels.map(({ entry }) => entry.key)))}
          >
            <PanelsTopLeft className="size-3.5" aria-hidden="true" />
            {t("panels.launcher.openNow", { count: counts.open })}
          </button>
        )}
      </div>
      <bdi className="mb-2 mt-1 block whitespace-pre-wrap break-words text-xs text-muted-foreground [overflow-wrap:anywhere] @min-[420px]/panel-launcher:mb-4">
        {panelDirectoryLabel(projectPath)}
      </bdi>
      {panels.length > 0 && (
        <div ref={list} data-panel-startup-overview={overview ? "" : undefined}>
          {overview && (
            <>
              <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
                {t(showCLI ? "panels.launcher.overviewHint" : "panels.launcher.viewsOnlyHint")}
              </p>
              <div
                className={
                  columns +
                  " sticky top-0 z-10 rounded-t-xl border bg-muted px-2 py-2 text-xs font-medium text-muted-foreground"
                }
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={review ? "hidden @min-[420px]/panel-launcher:inline" : undefined}
                  >
                    {t("panels.launcher.overviewCount", { count: panels.length })}
                  </span>
                  {review > 0 && (
                    <button
                      type="button"
                      data-startup-review=""
                      title={t("panels.launcher.locateReview", { count: review })}
                      aria-label={t("panels.launcher.locateReview", { count: review })}
                      onClick={locate}
                      className="inline-flex min-w-0 items-center gap-1 rounded text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {t("panels.launcher.overviewReview", { count: review })}
                      <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
                    </button>
                  )}
                </div>
                <span className="flex items-center justify-end gap-1 pr-0.5">
                  {t("panels.launcher.overviewOpen")}
                  <strong data-startup-total="" className="tabular-nums text-foreground">
                    {counts.open}
                  </strong>
                </span>
                {showCLI && (
                  <span
                    data-startup-column="cli"
                    className="flex items-center justify-center gap-1"
                    aria-busy={counts.checking > 0}
                    title={counts.failed ? t("panels.launcher.desktopCLI.failed") : undefined}
                  >
                    {t("panels.launcher.overviewRun")}
                    <strong data-startup-total="" className="tabular-nums text-foreground">
                      {runs}
                    </strong>
                  </span>
                )}
              </div>
            </>
          )}
          <div
            className={
              "divide-y border bg-background shadow-sm " +
              (overview ? "rounded-b-xl border-t-0" : "rounded-xl")
            }
          >
            <StartupTotals.Provider value={update}>
              {panels.map(({ entry, title }) => (
                <StartupRow
                  key={JSON.stringify([projectPath, entry.key])}
                  entry={entry}
                  title={title}
                  projectPath={projectPath}
                  overview={overview}
                  onPickConsole={onPickConsole}
                  columns={columns}
                />
              ))}
            </StartupTotals.Provider>
          </div>
        </div>
      )}
      {children}
    </>
  );
}

function StartupRow({
  entry,
  title,
  projectPath,
  overview,
  onPickConsole,
  columns,
}: Row & {
  projectPath: string;
  overview: boolean;
  columns: string;
  onPickConsole?: (appId: string) => void;
}) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const versionLabel = useId();
  if (entry.owner.kind !== "panel-app" || !entry.startup) return null;
  const { appId } = entry.owner;
  const { version, revision, hasConsole, packageDigest, services } = entry.startup;
  const compact = overview && !expanded;
  // This is a capability hint, not a runtime status. Only expanded rows
  // mount the service controls and ask Main for the actual process state.
  const serviceLabel =
    compact && services.length
      ? t("ext.panels.service.title", { name: services.join(", ") })
      : undefined;
  const Icon = entry.icon;
  const identity = (
    <>
      <span
        className={`size-9 shrink-0 items-center justify-center rounded-lg bg-primary/8 text-primary ${compact ? "hidden @min-[420px]/panel-launcher:flex" : "flex"}`}
      >
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 break-words text-sm font-medium [overflow-wrap:anywhere]">
        <span className={compact ? "line-clamp-2" : undefined} title={compact ? title : undefined}>
          {title}
        </span>
        <span id={versionLabel} className="block text-xs font-normal text-muted-foreground">
          <bdi className="block">
            {appId} · {version}
          </bdi>
          {compact && entry.startup.supportsPreload && (
            <span className="block">{t("ext.panels.preload")}</span>
          )}
          {serviceLabel && (
            <span data-startup-services="" title={serviceLabel} className="mt-0.5 block truncate">
              {serviceLabel}
            </span>
          )}
        </span>
      </span>
    </>
  );
  return (
    <article
      aria-label={title}
      className={compact ? columns + " px-2 py-1.5 text-xs" : "p-3 @min-[420px]/panel-launcher:p-4"}
    >
      {overview ? (
        <button
          type="button"
          aria-expanded={expanded}
          data-startup-title=""
          aria-label={t("panels.launcher.details", { title })}
          aria-describedby={versionLabel}
          onClick={() => setExpanded((previous) => !previous)}
          className="flex min-w-0 w-full items-center gap-2 rounded-lg px-1 py-1.5 text-left hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        >
          {identity}
          <ChevronDown
            aria-hidden="true"
            className={`size-3.5 shrink-0 text-muted-foreground ${expanded ? "rotate-180" : ""}`}
          />
        </button>
      ) : (
        <h3
          data-startup-title=""
          tabIndex={-1}
          className="flex min-w-0 items-center gap-3 rounded-lg focus-visible:ring-2 focus-visible:ring-ring"
        >
          {identity}
        </h3>
      )}
      <PanelStartupSettings
        projectPath={projectPath}
        appId={appId}
        title={title}
        revision={revision}
        supportsPreload={entry.startup.supportsPreload}
        hasConsole={hasConsole}
        packageDigest={packageDigest}
        version={version}
        services={services}
        onPickConsole={onPickConsole}
        compact={compact}
      />
    </article>
  );
}
