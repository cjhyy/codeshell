import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type {
  PanelServiceChange,
  PanelServiceMode,
  PanelServiceStatus,
  PanelServiceTarget,
} from "../../shared/panel-apps";
import { useT } from "../i18n/I18nProvider";

const modes: PanelServiceMode[] = ["off", "on-demand", "always"];

function serviceError(error: unknown) {
  const message = String(error);
  if (message.includes("SERVICE_REVISION_CONFLICT")) return "conflict";
  if (message.includes("SERVICE_CAPACITY")) return "capacity";
  if (message.includes("SERVICE_PROJECT_UNAUTHORIZED")) return "unauthorized";
  if (message.includes("SERVICE_PACKAGE_CHANGED")) return "changed";
  return "unavailable";
}

/** Mounted for a single project and package revision. Never infer a process state from a click. */
export function PanelServiceControls({ projectPath, appId, revision, name }: PanelServiceTarget) {
  const { t } = useT();
  const [state, setState] = useState<PanelServiceStatus>();
  const [failure, setFailure] = useState<ReturnType<typeof serviceError>>();
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const pending = useRef(false);
  const [invalidated, setInvalidated] = useState(false);
  const load = useCallback(
    async (change?: PanelServiceChange) => {
      const invoke = window.codeshell.panelServiceStatus;
      if (!invoke || pending.current) return;
      const target = { projectPath, appId, revision, name };
      const request = ++generation.current;
      pending.current = true;
      setInvalidated(false);
      setBusy(true);
      setFailure(undefined);
      try {
        const next = await invoke(target, change);
        if (request === generation.current) setState(next);
      } catch (error) {
        if (request !== generation.current) return;
        setFailure(serviceError(error));
        setState(undefined);
        // A lost reply may follow a committed change. Only query the Host, never submit it twice.
        if (change) {
          try {
            const next = await invoke(target);
            if (request === generation.current) setState(next);
          } catch {
            // Preserve the original error and leave a manual refresh available.
          }
        }
      } finally {
        if (request === generation.current) {
          pending.current = false;
          setBusy(false);
        }
      }
    },
    [projectPath, appId, revision, name],
  );

  useEffect(() => {
    if (!window.codeshell.panelServiceStatus) return;
    const refresh = () => setInvalidated(true);
    const changed = window.codeshell.onPanelServiceChanged?.((app, service) => {
      if ((app && app !== appId) || (service && service !== name)) return;
      refresh();
    });
    void load();
    window.addEventListener("focus", refresh);
    return () => {
      generation.current++;
      pending.current = false;
      changed?.();
      window.removeEventListener("focus", refresh);
    };
  }, [load, appId, name]);

  // Coalesce notifications received during a write into one authorized read.
  useEffect(() => {
    if (invalidated && !busy) void load();
  }, [invalidated, busy, load]);

  useEffect(() => {
    if (busy || !state || !["starting", "draining", "backoff"].includes(state.phase)) return;
    const timer = setTimeout(() => void load(), state.phase === "backoff" ? 5000 : 1500);
    return () => clearTimeout(timer);
  }, [load, busy, state]);

  if (!window.codeshell.panelServiceStatus) return null;
  const canRetry = state && ["failed", "paused", "needs-consent", "revoked"].includes(state.phase);
  return (
    <section
      className="mt-2 rounded-md border bg-muted/30 p-2 text-xs"
      aria-label={t("ext.panels.service.title", { name })}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="break-all font-medium">{t("ext.panels.service.title", { name })}</span>
        <span role="status" className="text-muted-foreground">
          {state
            ? t(`ext.panels.service.phase.${state.phase}`)
            : busy
              ? t("ext.panels.service.reading")
              : null}
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={() => void load()}
          className="ml-auto rounded p-1 text-muted-foreground hover:bg-muted disabled:opacity-50"
          aria-label={t("ext.panels.service.refresh", { name })}
        >
          <RefreshCw className={busy ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
        </button>
      </div>
      {state && (
        <>
          <div
            className="mt-1 flex flex-wrap gap-1"
            role="group"
            aria-label={t("ext.panels.service.modeLabel")}
          >
            {modes.map((desired) => (
              <button
                key={desired}
                type="button"
                aria-pressed={state.desired === desired}
                disabled={busy || (desired === state.desired && !canRetry)}
                onClick={() => void load({ desired, expectedRevision: state.desiredRevision })}
                className="rounded-md border bg-background px-2 py-1.5 hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary"
              >
                {t(`ext.panels.service.mode.${desired}`)}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-muted-foreground">
            {t(`ext.panels.service.help.${state.desired}`)}
          </p>
          {state.lastError && state.phase !== "running" && (
            <p className="mt-1 break-words text-destructive">{state.lastError}</p>
          )}
        </>
      )}
      {failure && (
        <p role="alert" className="mt-1 text-destructive">
          {t(`ext.panels.service.error.${failure}`)}
        </p>
      )}
    </section>
  );
}
