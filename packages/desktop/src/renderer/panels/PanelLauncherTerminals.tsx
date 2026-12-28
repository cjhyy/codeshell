import { useContext, useSyncExternalStore } from "react";
import { SquareTerminal } from "lucide-react";
import { useT } from "../i18n/I18nProvider";
import { PanelTerminalPicker, type panelTerminalChoices } from "./panelTerminalNavigation";

export type RetainedTerminals = ReturnType<typeof panelTerminalChoices>;
const empty = () => null;
const subscribe = () => () => {};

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
  const activity = useContext(PanelTerminalPicker)?.activity;
  const live = useSyncExternalStore(
    activity?.subscribe ?? subscribe,
    activity?.read ?? empty,
    empty,
  );
  // Keep the first two numbered cards stable when possible. The full
  // search always follows the actual terminal strip order.
  const selected = tabs.find((tab) => tab.id === live?.active);
  const shortcuts =
    showAll && tabs.length > 2
      ? [tabs[0]!, selected && selected !== tabs[0] ? selected : tabs[1]!]
      : tabs;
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
        {shortcuts.map(({ id, appId, name, number, run }) => {
          const label = t("panels.launcher.switchCLI", { name, id: appId, number });
          const state = live?.connections.get(id) ?? "connecting";
          const status = t(`panels.terminal.connection.${state}`);
          return (
            <button
              type="button"
              data-launcher-terminal=""
              key={id}
              title={label}
              aria-label={label + " · " + status}
              className="flex min-w-0 items-center gap-2 rounded-xl border bg-background px-3 py-2 text-left shadow-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
              onClick={run}
            >
              <SquareTerminal aria-hidden="true" className="size-4 shrink-0 text-primary" />
              <span className="min-w-0 flex-1">
                <bdi
                  className={`block text-sm font-medium ${name === appId ? "break-all" : "truncate"}`}
                >
                  {name}
                </bdi>
                {appId !== name && (
                  <bdi className="block break-all text-xs text-muted-foreground">{appId}</bdi>
                )}
              </span>
              <span className="shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                <span className="block">#{number}</span>
                <span className={state === "running" ? "text-status-ok" : undefined}>{status}</span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
