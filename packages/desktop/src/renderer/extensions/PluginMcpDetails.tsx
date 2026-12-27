import type { PluginMcpTrustEntry } from "../../preload/types";
import { useT } from "../i18n/I18nProvider";

// Show argument boundaries and invisible direction changes instead of allowing
// a declaration to reorder the address or impersonate a different field.
function literal(value: string) {
  return JSON.stringify(value).replace(
    /[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/gu,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

export function PluginMcpDetails({ entry }: { entry: PluginMcpTrustEntry }) {
  const { t } = useT();
  return (
    <ul className="min-w-0 space-y-2 text-xs [overflow-wrap:anywhere]">
      {entry.servers.map(({ name, transport, command, args, url, credential, environment }) => (
        <li key={name} className="mt-2 space-y-1 rounded-md bg-muted/50 p-2">
          <strong>
            {entry.plugin}:{name}
          </strong>{" "}
          <span className="text-muted-foreground">{transport}</span>
          {url && (
            <div>
              {t("settingsX.mcp.pluginDestination")} <code>{literal(url)}</code>
            </div>
          )}
          {command && (
            <div>
              {t("settingsX.mcp.pluginCommand")}{" "}
              <code>{[command, ...(args ?? [])].map(literal).join(" ")}</code>
            </div>
          )}
          {credential && (
            <div>
              {t("settingsX.mcp.pluginCredential")}{" "}
              {"missing" in credential ? (
                <span className="text-status-warn">
                  {t("settingsX.mcp.pluginMissingCredential")}
                </span>
              ) : (
                <span>
                  {literal(credential.label)} ({credential.type})
                </span>
              )}{" "}
              <code>{literal(credential.id)}</code>
            </div>
          )}
          {environment.length > 0 && (
            <div>
              {t("settingsX.mcp.pluginEnvironment")} <code>{environment.join(", ")}</code>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
