import { useState } from "react";
import { Switch } from "@/components/ui/switch";
import { useT } from "../i18n/I18nProvider";
import { panelOpensOnStartup, setPanelStartup } from "../panels/panelStartup";

export function PanelStartupToggle({
  projectPath,
  appId,
  title,
}: {
  projectPath: string;
  appId: string;
  title: string;
}) {
  const { t } = useT();
  const [enabled, setEnabled] = useState(() => panelOpensOnStartup(projectPath, appId));
  const [failed, setFailed] = useState(false);
  return (
    <div className="mt-2 flex items-center gap-3 border-t pt-2 text-xs">
      <div className="min-w-0 flex-1">
        <span className="font-medium">{t("ext.panels.openOnStartup")}</span>
        <p className="mt-0.5 text-muted-foreground">{t("ext.panels.openOnStartupHelp")}</p>
        {failed && (
          <p role="alert" className="text-destructive">
            {t("ext.panels.startupWriteFailed")}
          </p>
        )}
      </div>
      <Switch
        checked={enabled}
        aria-label={t("ext.panels.openOnStartupLabel", { title })}
        onCheckedChange={(checked) => {
          try {
            setPanelStartup(projectPath, appId, checked);
            setEnabled(checked);
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      />
    </div>
  );
}
