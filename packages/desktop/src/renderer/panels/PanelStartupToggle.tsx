import { useCallback, useState, useSyncExternalStore } from "react";
import { Star } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { useT } from "../i18n/I18nProvider";
import { useStartupColumn } from "./startupTotals";
import {
  firstStartupPanel,
  panelOpensOnStartup,
  setFirstStartupPanel,
  setPanelStartup,
  subscribeFirstStartupPanel,
  subscribePanelStartup,
} from "./panelStartup";

export function PanelStartupToggle({
  projectPath,
  appId,
  title,
  compact = false,
  disabled = false,
}: {
  projectPath: string;
  appId: string;
  title: string;
  compact?: boolean;
  disabled?: boolean;
}) {
  const { t } = useT();
  const enabled = useSyncExternalStore(
    useCallback(
      (notify) => subscribePanelStartup(projectPath, appId, notify),
      [projectPath, appId],
    ),
    () => panelOpensOnStartup(projectPath, appId),
    () => false,
  );
  const [failed, setFailed] = useState(false);
  useStartupColumn(enabled ? "open" : null);
  const preferred = useSyncExternalStore(
    useCallback(
      (notify) => (enabled ? subscribeFirstStartupPanel(projectPath, notify) : () => {}),
      [enabled, projectPath],
    ),
    () => enabled && firstStartupPanel(projectPath) === appId,
    () => false,
  );
  return (
    <div
      className={
        compact
          ? "flex w-18 shrink-0 flex-wrap items-center justify-end gap-1 text-xs"
          : "mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border-t pt-2 text-xs"
      }
      title={compact ? t("ext.panels.openOnStartupHelp") : undefined}
    >
      <div className={compact ? "w-8" : "min-w-0 flex-1"}>
        {!compact && (
          <>
            <span className="font-medium">{t("ext.panels.openOnStartup")}</span>
            <p className="mt-0.5 text-muted-foreground">{t("ext.panels.openOnStartupHelp")}</p>
          </>
        )}
        {enabled && (
          <button
            type="button"
            className={`inline-flex items-center gap-1.5 rounded text-left text-muted-foreground hover:bg-muted aria-pressed:text-primary ${compact ? "size-8 justify-center" : "mt-1 min-h-7 px-1"}`}
            aria-pressed={preferred}
            aria-label={t("ext.panels.firstStartupLabel", { title })}
            title={t("ext.panels.firstStartupHelp")}
            disabled={disabled}
            onClick={() => {
              try {
                setFirstStartupPanel(projectPath, preferred ? null : appId);
                setFailed(false);
              } catch {
                setFailed(true);
              }
            }}
          >
            <Star
              aria-hidden="true"
              className="size-3.5 shrink-0"
              fill={preferred ? "currentColor" : "none"}
            />
            {!compact &&
              t(preferred ? "ext.panels.firstStartupSelected" : "ext.panels.firstStartup")}
          </button>
        )}
      </div>
      <Switch
        disabled={disabled}
        checked={enabled}
        aria-label={t("ext.panels.openOnStartupLabel", { title })}
        aria-description={t("ext.panels.openOnStartupHelp")}
        onCheckedChange={(checked) => {
          try {
            setPanelStartup(projectPath, appId, checked);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      />
      {failed && (
        <p
          role="alert"
          className="basis-full break-words text-destructive [overflow-wrap:anywhere]"
        >
          {t("ext.panels.startupWriteFailed")}
        </p>
      )}
    </div>
  );
}
