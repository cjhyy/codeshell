import { SquareTerminal } from "lucide-react";
import { useT } from "../i18n/I18nProvider";
import type { panelTerminalChoices } from "./panelTerminalNavigation";

export type RetainedTerminals = ReturnType<typeof panelTerminalChoices>;

/** Navigation only. The stored label describes a tab, never a running process. */
export function PanelLauncherTerminals({
  tabs,
  showAll,
}: {
  tabs: RetainedTerminals;
  showAll?: () => void;
}) {
  const { t } = useT();
  const title = t("panels.launcher.retained");
  return (
    <section aria-label={title}>
      <div className="mb-2 flex min-h-7 items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {showAll && tabs.length > 2 && (
          <button
            type="button"
            className="min-h-7 px-1 text-xs text-primary hover:underline"
            onClick={showAll}
          >
            {t("panels.launcher.allRetained", { count: tabs.length })}
          </button>
        )}
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-2 @min-[420px]/panel-launcher:grid-cols-2">
        {(showAll ? tabs.slice(0, 2) : tabs).map(({ id, appId, name, number, run }) => {
          const label = t("panels.launcher.switchCLI", { name, id: appId, number });
          return (
            <button
              type="button"
              data-launcher-terminal=""
              key={id}
              title={label}
              aria-label={label}
              className="flex min-w-0 items-center gap-2 rounded-xl border bg-background px-3 py-2 text-left shadow-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              onClick={run}
            >
              <SquareTerminal aria-hidden="true" className="size-4 shrink-0 text-primary" />
              <span className="min-w-0 flex-1">
                <bdi className="block truncate text-sm font-medium">{name}</bdi>
                {appId !== name && (
                  <bdi className="block truncate text-xs text-muted-foreground">{appId}</bdi>
                )}
              </span>
              <span className="text-xs tabular-nums text-muted-foreground">#{number}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
