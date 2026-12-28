import { useEffect, useRef, useState } from "react";
import { Check, List, Terminal } from "lucide-react";
import type { PanelStartupTarget } from "../../shared/panel-apps";
import { useT } from "../i18n/I18nProvider";
import { copyText } from "../lib/clipboard";

/** Copy only on request, and discard an old project's reply if the card has gone away. */
export function PanelConsoleButton({
  onPickConsole,
  ...target
}: PanelStartupTarget & { onPickConsole?: (appId: string) => void }) {
  const { t } = useT();
  const [result, setResult] = useState<{ shell: "posix" | "powershell"; manual?: string }>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  const resolve = window.codeshell.panelConsoleCommand;
  if (!resolve && !onPickConsole) return null;
  async function copy() {
    if (busy || !resolve) return;
    const current = ++request.current;
    setBusy(true);
    setResult(undefined);
    setFailed(false);
    try {
      const { command, shell } = await resolve(target);
      if (request.current !== current) return;
      const copied = await copyText(command);
      if (request.current === current) setResult({ shell, manual: copied ? undefined : command });
    } catch {
      if (request.current === current) setFailed(true);
    } finally {
      if (request.current === current) setBusy(false);
    }
  }
  const Icon = result && !result.manual ? Check : Terminal;
  return (
    <div className="mt-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {onPickConsole && (
          <button
            type="button"
            data-startup-console-menu=""
            aria-haspopup="dialog"
            onClick={() => onPickConsole(target.appId)}
            className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-1.5 hover:bg-muted"
          >
            <List className="h-3.5 w-3.5" aria-hidden="true" />
            {t("ext.panels.console.menu")}
          </button>
        )}
        {resolve && (
          <button
            type="button"
            onClick={() => void copy()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-1.5 hover:bg-muted disabled:opacity-50"
          >
            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            {t("ext.panels.console.copy")}
          </button>
        )}
        <span role="status" className="text-muted-foreground">
          {result
            ? t(result.manual ? "ext.panels.console.manual" : "ext.panels.console.copied", {
                shell: result.shell === "powershell" ? "PowerShell" : "bash / zsh",
              })
            : t(onPickConsole ? "ext.panels.console.menuHelp" : "ext.panels.console.help")}
        </span>
      </div>
      {result?.manual && (
        <textarea
          className="mt-2 w-full rounded-md border bg-muted p-2 font-mono"
          rows={3}
          aria-label={t("ext.panels.console.copy")}
          readOnly
          spellCheck={false}
          onFocus={(event) => event.currentTarget.select()}
          value={result.manual}
        />
      )}
      {failed && (
        <p role="alert" className="mt-1 text-destructive">
          {t("ext.panels.console.error")}
        </p>
      )}
    </div>
  );
}
