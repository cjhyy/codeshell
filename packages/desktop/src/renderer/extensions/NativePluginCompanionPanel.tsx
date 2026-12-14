import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { PanelAppExtensionSummary } from "../../preload/types";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";

export type OpenCompanionPanel = (panelId: string, projectPath: string) => boolean;

type Lookup =
  | { state: "missing" | "unavailable" | "error" }
  | { state: "installed"; app: PanelAppExtensionSummary };

export function NativePluginCompanionPanel({
  appId,
  cwd,
  projectPath,
  onManage,
  onOpen,
}: {
  appId: string;
  cwd: string;
  projectPath: string | null;
  onManage(appId: string): void;
  onOpen?: OpenCompanionPanel;
}) {
  const { lang, t } = useT();
  const toast = useToast();
  const [lookup, setLookup] = useState<Lookup | null>(null);

  useEffect(() => {
    let alive = true;
    let generation = 0;
    setLookup(null);
    const read = async () => {
      const request = ++generation;
      const current = () => alive && request === generation;
      try {
        const apps = await window.codeshell.listPanelAppExtensions(cwd, lang);
        const app = apps.find((item) => item.appId === appId);
        const bindings =
          !app && projectPath ? await window.codeshell.getPanelAppBindings(projectPath) : [];
        if (!current()) return;
        if (app) setLookup({ state: "installed", app });
        else
          setLookup({
            state: bindings.some((binding) => binding.appId === appId && binding.unavailable)
              ? "unavailable"
              : "missing",
          });
      } catch {
        if (current()) setLookup({ state: "error" });
      }
    };
    const unsubscribe = window.codeshell.onPanelAppsChanged(() => void read());
    void read();
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [appId, cwd, lang, projectPath]);

  const app = lookup?.state === "installed" ? lookup.app : null;
  const state = app
    ? app.enabled && projectPath
      ? "available"
      : "installed"
    : (lookup?.state ?? "loading");

  return (
    <div className="flex flex-wrap items-center gap-2 rounded bg-muted/30 p-2">
      <div className="min-w-0 flex-1 text-[11px]">
        <div className="font-medium">{t("ext.pluginDetail.native.companion.title")}</div>
        <div className="break-words text-muted-foreground">
          {app && <>{app.title} · </>}
          <code>{appId}</code> · <span>{t(`ext.pluginDetail.native.companion.${state}`)}</span>
        </div>
      </div>
      {app?.enabled && projectPath && onOpen && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2 text-xs"
          onClick={() => {
            if (!onOpen(app.id, projectPath))
              toast({
                message: t("ext.pluginDetail.native.companion.openFailed"),
                variant: "error",
              });
          }}
        >
          {t("ext.pluginDetail.native.companion.open")}
        </Button>
      )}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 px-2 text-xs"
        onClick={() => onManage(appId)}
      >
        {t(
          lookup?.state === "missing"
            ? "ext.pluginDetail.native.companion.install"
            : "ext.pluginDetail.native.companion.manage",
        )}
      </Button>
    </div>
  );
}
