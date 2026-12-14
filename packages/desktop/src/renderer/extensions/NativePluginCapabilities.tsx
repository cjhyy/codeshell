import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";
import type { NativePluginReview } from "../../preload/types";
import type { NativeSurfaceItem } from "./pluginPresentation";

export function NativePluginCapabilities({
  scope,
  items,
  review,
  busy,
  onDecision,
}: {
  scope: "core" | "host";
  items: NativeSurfaceItem[];
  review: NativePluginReview;
  busy: boolean;
  onDecision(scope: "core" | "host", capability: string, grant: boolean): void;
}) {
  const { t } = useT();
  const title = scope === "core" ? "coreCapabilities" : "hostCapabilities";
  return (
    <div className="space-y-1" role="group" aria-label={t(`ext.pluginDetail.native.list.${title}`)}>
      <div className="text-[11px] font-medium">{t(`ext.pluginDetail.native.list.${title}`)}</div>
      {items.map(({ name, change }) => {
        const state = change === "removed" ? "removed" : review.capabilityGrants?.[scope][name];
        const canDecide =
          review.capabilityGrantDigest && (state === "granted" || state === "not-granted");
        const grant = state === "not-granted";
        const action = grant ? "grant" : "withdraw";
        return (
          <div
            key={name}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded bg-muted/30 px-2 py-1"
          >
            <code
              className={`min-w-0 flex-1 break-all text-[11px] ${change === "removed" ? "line-through" : ""}`}
            >
              {name}
            </code>
            {change === "added" && (
              <span className="text-[11px] text-status-warn">
                {t("ext.pluginDetail.native.change.added")}
              </span>
            )}
            {state && (
              <span
                className={`text-[11px] ${state === "granted" ? "text-status-ok" : "text-muted-foreground"}`}
              >
                {t(`ext.pluginDetail.native.capability.state.${state}`)}
              </span>
            )}
            {canDecide && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                aria-label={t(`ext.pluginDetail.native.capability.${action}Label`, {
                  capability: name,
                })}
                disabled={busy}
                onClick={() => onDecision(scope, name, grant)}
              >
                {t(`ext.pluginDetail.native.capability.${action}`)}
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}
