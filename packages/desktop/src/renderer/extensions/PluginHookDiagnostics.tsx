import type { PluginHookDiagnostic } from "../../preload/types";
import { useT } from "../i18n/I18nProvider";

export function PluginHookDiagnostics({ items }: { items?: PluginHookDiagnostic[] }) {
  const { t } = useT();
  if (!items?.length) return null;
  return (
    <ul className="space-y-1 break-words text-xs text-status-warn">
      {items.map((item, index) => (
        <li key={index}>
          {item.rawEvent} ·{" "}
          {item.reason === "missing-file"
            ? t("ext.pluginDetail.hookMissingFile", { path: item.path })
            : item.reason === "unsupported-event"
              ? t("ext.pluginDetail.hookUnsupportedEvent")
              : t("ext.pluginDetail.hookUnsupportedType", { type: item.hookType })}
        </li>
      ))}
    </ul>
  );
}
