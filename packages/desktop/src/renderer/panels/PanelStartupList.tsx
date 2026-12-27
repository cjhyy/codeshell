import { useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useT } from "../i18n/I18nProvider";
import type { PanelEntry } from "./PanelRegistry";
import { PanelStartupSettings } from "./PanelStartupSettings";

interface Row {
  entry: PanelEntry;
  title: string;
}

const columns = "grid grid-cols-[minmax(0,1fr)_4.5rem_3.5rem] items-center gap-x-1";

/** Keep the version and both independent choices visible together. Reuse the
 * same control instances when expanding a row during a preference read. */
export function PanelStartupList({ projectPath, panels }: { projectPath: string; panels: Row[] }) {
  const { t } = useT();
  const overview = panels.length > 1;
  return (
    <div data-panel-startup-overview={overview ? "" : undefined}>
      {overview && (
        <>
          <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
            {t("panels.launcher.overviewHint")}
          </p>
          <div
            className={
              columns +
              " sticky top-0 z-10 rounded-t-xl border bg-muted px-2 py-2 text-xs font-medium text-muted-foreground"
            }
          >
            <span>{t("panels.launcher.overviewCount", { count: panels.length })}</span>
            <span className="w-9 justify-self-end text-center">
              {t("panels.launcher.overviewOpen")}
            </span>
            <span className="text-center">{t("panels.launcher.overviewRun")}</span>
          </div>
        </>
      )}
      <div
        className={
          "divide-y border bg-background shadow-sm " +
          (overview ? "rounded-b-xl border-t-0" : "rounded-xl")
        }
      >
        {panels.map(({ entry, title }) => (
          <StartupRow
            key={JSON.stringify([projectPath, entry.key])}
            entry={entry}
            title={title}
            projectPath={projectPath}
            overview={overview}
          />
        ))}
      </div>
    </div>
  );
}

function StartupRow({
  entry,
  title,
  projectPath,
  overview,
}: Row & { projectPath: string; overview: boolean }) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const versionLabel = useId();
  if (entry.owner.kind !== "panel-app" || !entry.startup) return null;
  const { appId } = entry.owner;
  const { version, revision, hasConsole, packageDigest, services } = entry.startup;
  const compact = overview && !expanded;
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
        <bdi id={versionLabel} className="block text-xs font-normal text-muted-foreground">
          {appId} · {version}
        </bdi>
      </span>
    </>
  );
  return (
    <article aria-label={title} className={compact ? columns + " px-2 py-1.5 text-xs" : "p-4"}>
      {overview ? (
        <button
          type="button"
          aria-expanded={expanded}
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
        <h3 className="flex min-w-0 items-center gap-3">{identity}</h3>
      )}
      <PanelStartupSettings
        projectPath={projectPath}
        appId={appId}
        title={title}
        revision={revision}
        hasConsole={hasConsole}
        packageDigest={packageDigest}
        version={version}
        services={services}
        compact={compact}
      />
      {compact &&
        !(
          hasConsole &&
          packageDigest &&
          version &&
          window.codeshell.panelDesktopConsolePreference
        ) && (
          <span
            className="text-center text-muted-foreground"
            title={t("panels.launcher.noConsole")}
          >
            <span aria-hidden="true">–</span>
            <span className="sr-only">{t("panels.launcher.noConsole")}</span>
          </span>
        )}
    </article>
  );
}
