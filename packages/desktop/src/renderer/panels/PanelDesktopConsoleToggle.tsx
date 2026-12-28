import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Switch } from "@/components/ui/switch";
import type { PanelConsolePreference } from "../../shared/panel-apps";
import { useT } from "../i18n/I18nProvider";
import type { ConsoleChoice } from "./panelConsoleChoices";
import { useConsolePreferenceSync } from "./useConsolePreferenceSync";
import { useStartupColumn } from "./startupTotals";

// Deliberately separate from the localStorage preference for opening a view.
// Main verifies the installed version both here and before launching a PTY.
export function PanelDesktopConsoleToggle({
  projectPath,
  appId,
  title,
  packageDigest,
  version,
  compact = false,
}: ConsoleChoice & { projectPath: string; compact?: boolean }) {
  const invoke = window.codeshell.panelDesktopConsolePreference;
  const { epoch, notifySaved } = useConsolePreferenceSync(projectPath, appId);
  const { t } = useT();
  const id = useId();
  const [state, setState] = useState<PanelConsolePreference>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<"enabled" | "disabled" | "failed" | "conflict">();
  const inFlight = useRef<object | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const recovery = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const request = useCallback(
    async (save?: { revision: string; enabled: boolean }) => {
      if (!invoke || inFlight.current) return;
      const ticket = {};
      inFlight.current = ticket;
      setBusy(true);
      // Keep the retry button mounted while rechecking a failed read.
      setNotice((value) => (value === "failed" || value === "conflict" ? value : undefined));
      try {
        const result = await invoke(
          projectPath,
          appId,
          save
            ? {
                expectedRevision: save.revision,
                selection: save.enabled ? { appId, packageDigest } : null,
              }
            : undefined,
        );
        if (save) notifySaved();
        if (inFlight.current !== ticket) return;
        setState(result);
        setNotice(save ? (save.enabled ? "enabled" : "disabled") : undefined);
      } catch (error) {
        if (inFlight.current !== ticket) return;
        setState(undefined);
        setNotice(String(error).includes("PANEL_STARTUP_CONFLICT") ? "conflict" : "failed");
      } finally {
        if (inFlight.current === ticket) {
          const focused = document.activeElement;
          restore.current =
            !!focused && (focused === toggle.current || focused === recovery.current);
          inFlight.current = null;
          setBusy(false);
        }
      }
    },
    [invoke, projectPath, appId, packageDigest, notifySaved],
  );
  useEffect(() => {
    const refresh = () => void request();
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      inFlight.current = null;
      window.removeEventListener("focus", refresh);
    };
  }, [request, epoch]);
  const saved = state?.selection;
  const active = !!saved && saved.appId === appId && saved.version === version && saved.current;
  const invalid = state?.needsReset;
  const stale = !!saved && !active;
  const error = notice === "failed" || notice === "conflict";
  const resolved = stale || invalid ? "review" : active ? "run" : null;
  const column = !invoke
    ? null
    : busy
      ? "checking"
      : error
        ? "failed"
        : !state
          ? "checking"
          : resolved;
  useStartupColumn(column);
  useLayoutEffect(() => {
    if (busy || !restore.current) return;
    restore.current = false;
    // Disabling the switch or removing Retry can drop focus to the page.
    // Never reclaim it if the user has moved on to another setting.
    const focused = document.activeElement;
    if (focused === document.body || (focused === toggle.current && toggle.current?.disabled))
      (error || invalid ? recovery : toggle).current?.focus();
  }, [busy, state, notice, error, invalid]);
  if (!invoke) return null;
  const recoveryProps = {
    ref: recovery,
    "aria-disabled": busy || undefined,
    className:
      "min-h-7 text-primary hover:underline aria-disabled:cursor-wait aria-disabled:opacity-50",
  };
  return (
    <div
      className={compact ? "contents" : "mt-2 border-t pt-2 text-xs"}
      aria-busy={busy}
      data-startup-issue={column === "review" || column === "failed" ? column : undefined}
    >
      <div
        className={
          compact ? "col-start-3 row-start-1 justify-self-center" : "flex items-center gap-3"
        }
      >
        <div className={compact ? "sr-only" : "min-w-0 flex-1"}>
          <span className="font-medium">{t("panels.launcher.desktopCLI.title")}</span>
          <p className="mt-0.5 break-words text-muted-foreground" id={id}>
            {t("panels.launcher.desktopCLI.hint", { version })}
          </p>
        </div>
        <Switch
          ref={toggle}
          aria-disabled={busy || undefined}
          className="aria-disabled:cursor-wait aria-disabled:opacity-50"
          checked={active}
          disabled={!state || invalid}
          onClick={(event) => {
            if (busy) event.preventDefault();
          }}
          aria-label={t("panels.launcher.desktopCLI.label", { title })}
          aria-describedby={id}
          onCheckedChange={(enabled) => {
            if (state) void request({ revision: state.revision, enabled });
          }}
        />
      </div>
      {(stale || invalid) && state && (
        <div className="col-span-full mt-1 flex flex-wrap items-center gap-2">
          <span role="status">
            {t(
              invalid ? "panels.launcher.desktopCLI.invalid" : "panels.launcher.desktopCLI.review",
            )}
          </span>
          <button
            {...recoveryProps}
            type="button"
            onClick={() => !busy && void request({ revision: state.revision, enabled: false })}
          >
            {t("panels.launcher.desktopCLI.forget")}
          </button>
        </div>
      )}
      {notice && (
        <div className="col-span-full mt-1 flex flex-wrap items-center gap-2">
          <span
            role={error ? "alert" : "status"}
            className={error ? "text-destructive" : "text-muted-foreground"}
          >
            {t(`panels.launcher.desktopCLI.${notice}`)}
          </span>
          {error && (
            <button {...recoveryProps} type="button" onClick={() => !busy && void request()}>
              {t("panels.launcher.desktopCLI.refresh")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
