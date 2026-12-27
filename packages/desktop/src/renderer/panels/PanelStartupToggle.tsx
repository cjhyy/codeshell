import { useCallback, useState, useSyncExternalStore } from "react";
import { Switch } from "@/components/ui/switch";
import { useT } from "../i18n/I18nProvider";
import { panelOpensOnStartup, setPanelStartup, subscribePanelStartup } from "./panelStartup";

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
  return (
    <div
      className={
        compact
          ? "flex min-w-0 items-center gap-2 border-t border-border/50 px-3 py-2 text-xs"
          : "mt-2 flex items-center gap-3 border-t pt-2 text-xs"
      }
      title={compact ? t("ext.panels.openOnStartupHelp") : undefined}
    >
      <div className="min-w-0 flex-1">
        <span className={compact ? "break-words text-muted-foreground" : "font-medium"}>
          {t(compact ? "panels.launcher.autoOpen" : "ext.panels.openOnStartup")}
        </span>
        {!compact && (
          <p className="mt-0.5 text-muted-foreground">{t("ext.panels.openOnStartupHelp")}</p>
        )}
        {failed && (
          <p role="alert" className="text-destructive">
            {t("ext.panels.startupWriteFailed")}
          </p>
        )}
      </div>
      <Switch
        disabled={disabled}
        checked={enabled}
        aria-label={t("ext.panels.openOnStartupLabel", { title })}
        onCheckedChange={(checked) => {
          try {
            setPanelStartup(projectPath, appId, checked);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      />
    </div>
  );
}
