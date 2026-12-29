import { useEffect, useState, useSyncExternalStore } from "react";
import type { PanelStartupTarget } from "../../shared/panel-apps";
import { Switch } from "@/components/ui/switch";
import { useT } from "../i18n/I18nProvider";
import { preloadChanged, preloadRevision, subscribePreloadChanges } from "./panelPreload";

export function PanelPreloadToggle({
  projectPath,
  appId,
  revision,
  title,
}: PanelStartupTarget & { title: string }) {
  const { t } = useT();
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const changes = useSyncExternalStore(subscribePreloadChanges, preloadRevision);
  const preference = window.codeshell.panelPreloadPreference;
  useEffect(() => {
    if (!preference || saving) return;
    let current = true;
    void preference({ projectPath, appId, revision }).then(
      (value) => {
        if (current) setEnabled(value);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [preference, projectPath, appId, revision, changes, saving]);
  if (!preference) return null;
  return (
    <div className="mt-2 flex items-center gap-3 border-t pt-2 text-xs">
      <div className="min-w-0 flex-1">
        <span className="font-medium">{t("ext.panels.preload")}</span>
        <p className="mt-0.5 text-muted-foreground">{t("ext.panels.preloadHelp")}</p>
        {failed && (
          <p role="status" className="mt-1 text-destructive">
            {t("ext.panels.preloadFailed")}
          </p>
        )}
      </div>
      <Switch
        aria-label={t("ext.panels.preloadLabel", { title })}
        disabled={saving || enabled === undefined}
        checked={enabled === true}
        onCheckedChange={async (next) => {
          setSaving(true);
          setFailed(false);
          try {
            setEnabled(await preference({ projectPath, appId, revision }, next));
            preloadChanged();
          } catch {
            setFailed(true);
          } finally {
            setSaving(false);
          }
        }}
      />
    </div>
  );
}
