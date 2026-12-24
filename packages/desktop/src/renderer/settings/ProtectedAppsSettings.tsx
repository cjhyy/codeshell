import React from "react";
import { Switch } from "@/components/ui/switch";
import {
  PROTECTED_APPS,
  type ProtectedAppId,
  type ProtectedAppRisk,
} from "../../shared/protected-apps";
import { ProtectedAppRiskNote } from "../approvals/ProtectedAppRisk";
import { useT } from "../i18n";

const RISKS: readonly ProtectedAppRisk[] = ["self", "system-auth", "terminal"];

/** Every protected application with its own switch; the risk is always in view. */
export function ProtectedAppsSettings({
  allowed,
  busy,
  onChange,
}: {
  allowed: readonly ProtectedAppId[];
  busy: boolean;
  onChange(app: ProtectedAppId, allowed: boolean): void;
}) {
  const { t } = useT();
  return (
    <div
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
      data-protected-apps-settings
    >
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">{t("settingsX.computerUse.protectedTitle")}</span>
        {allowed.length > 0 && (
          <span className="text-xs text-status-warn" role="status">
            {t("settingsX.computerUse.protectedOpen", { count: allowed.length })}
          </span>
        )}
      </div>
      <p className="m-0 text-xs text-muted-foreground">
        {t("settingsX.computerUse.protectedHint")}
      </p>
      {RISKS.map((risk) => (
        <div key={risk} className="flex flex-col gap-2">
          <ProtectedAppRiskNote risk={risk} />
          {PROTECTED_APPS.filter((app) => app.risk === risk).map((app) => (
            <label
              key={app.id}
              className="flex cursor-pointer items-center justify-between gap-3 text-sm"
            >
              {app.name}
              <Switch
                checked={allowed.includes(app.id)}
                disabled={busy}
                data-protected-app={app.id}
                onCheckedChange={(on) => onChange(app.id, on)}
              />
            </label>
          ))}
        </div>
      ))}
    </div>
  );
}
