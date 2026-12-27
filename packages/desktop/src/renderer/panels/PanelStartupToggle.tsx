import { useCallback, useState, useSyncExternalStore } from "react";
import { Star } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { useT } from "../i18n/I18nProvider";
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
  const preferred = useSyncExternalStore(
    useCallback(
      (notify) => (compact ? () => {} : subscribeFirstStartupPanel(projectPath, notify)),
      [compact, projectPath],
    ),
    () => !compact && enabled && firstStartupPanel(projectPath) === appId,
    () => false,
  );
  return (
    <div
      className={
        compact
          ? "flex w-18 shrink-0 flex-col items-center justify-center text-xs"
          : "mt-2 flex items-center gap-3 border-t pt-2 text-xs"
      }
      title={compact ? t("ext.panels.openOnStartupHelp") : undefined}
    >
      <div className="min-w-0 flex-1">
        {!compact && (
          <>
            <span className="font-medium">{t("ext.panels.openOnStartup")}</span>
            <p className="mt-0.5 text-muted-foreground">{t("ext.panels.openOnStartupHelp")}</p>
            {enabled && (
              <button
                type="button"
                className="mt-1 inline-flex min-h-7 items-center gap-1.5 rounded px-1 text-left text-muted-foreground hover:bg-muted aria-pressed:text-primary"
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
                {t(preferred ? "ext.panels.firstStartupSelected" : "ext.panels.firstStartup")}
              </button>
            )}
          </>
        )}
        {failed && (
          <p role="alert" className="break-words text-destructive [overflow-wrap:anywhere]">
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
