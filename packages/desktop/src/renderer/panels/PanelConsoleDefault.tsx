import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SimpleSelect } from "@/components/ui/simple-select";
import type { PanelConsolePreference, PanelConsolePreferenceChange } from "../../shared/panel-apps";
import { useT } from "../i18n/I18nProvider";

export interface ConsoleChoice {
  appId: string;
  title: string;
  version: string;
  packageDigest: string;
}

// The launcher keys this control by project and package selection. Filtering
// the cards below it must never change which console a pending save refers to.
export function PanelConsoleDefault({
  projectPath,
  choices,
}: {
  projectPath: string;
  choices: ConsoleChoice[];
}) {
  const { t } = useT();
  const [state, setState] = useState<PanelConsolePreference>();
  const [draft, setDraft] = useState<{ value: string; revision: string } | "conflict">();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<"saved" | "conflict" | "failed">();
  const pending = useRef(false);
  const generation = useRef(0);
  const invoke = window.codeshell.panelConsolePreference;
  const request = useCallback(
    async (change?: PanelConsolePreferenceChange) => {
      if (!invoke || pending.current) return;
      const ticket = ++generation.current;
      pending.current = true;
      setBusy(true);
      setMessage(undefined);
      try {
        const result = await invoke(projectPath, change);
        if (ticket !== generation.current) return;
        setState(result);
        if (change) {
          setDraft(undefined);
          setMessage("saved");
        } else {
          // A CLI change invalidates the pending choice, even if the user
          // later switches back to the same content-based revision.
          setDraft((previous) =>
            previous && previous !== "conflict" && previous.revision !== result.revision
              ? "conflict"
              : previous,
          );
        }
      } catch (error) {
        if (ticket !== generation.current) return;
        setState(undefined);
        setDraft(undefined);
        setMessage(String(error).includes("PANEL_STARTUP_CONFLICT") ? "conflict" : "failed");
      } finally {
        if (ticket === generation.current) {
          pending.current = false;
          setBusy(false);
        }
      }
    },
    [invoke, projectPath],
  );
  useEffect(() => {
    const refresh = () => void request();
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      generation.current++;
      pending.current = false;
      window.removeEventListener("focus", refresh);
    };
  }, [request]);

  if (!invoke) return null;
  const saved = state?.selection;
  const current = saved
    ? saved.current &&
      choices.some((choice) => choice.appId === saved.appId && choice.version === saved.version)
      ? saved.appId
      : ""
    : ":chat";
  const value = draft && draft !== "conflict" ? draft.value : current;
  const selected = choices.find((choice) => choice.appId === value);
  return (
    <section
      className="mb-4 min-w-0 rounded-xl border bg-background p-4 text-xs shadow-sm"
      aria-label={t("panels.launcher.consoleDefault.title")}
      aria-busy={busy}
    >
      <div className="flex items-center gap-2">
        <Terminal className="size-4 text-primary" aria-hidden="true" />
        <h3 className="text-sm font-semibold">{t("panels.launcher.consoleDefault.title")}</h3>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="ml-auto size-7"
          aria-label={t("panels.launcher.consoleDefault.refresh")}
          disabled={busy}
          onClick={() => {
            setDraft(undefined);
            void request();
          }}
        >
          <RefreshCw
            className={busy ? "size-3.5 animate-spin motion-reduce:animate-none" : "size-3.5"}
            aria-hidden="true"
          />
        </Button>
      </div>
      <p className="mt-1 leading-relaxed text-muted-foreground">
        {t("panels.launcher.consoleDefault.hint")}
      </p>
      {state && (
        <>
          {saved && !current && (
            <p role="status" className="mt-2 break-all">
              {t("panels.launcher.consoleDefault.review", {
                name: saved.appId + " " + saved.version,
              })}
            </p>
          )}
          <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
            <SimpleSelect
              ariaLabel={t("panels.launcher.consoleDefault.title")}
              placeholder={t("panels.launcher.consoleDefault.choose")}
              size="sm"
              className="min-w-0 flex-1 basis-40"
              options={[
                { value: ":chat", label: t("panels.launcher.consoleDefault.chat") },
                ...choices.map((item) => ({
                  value: item.appId,
                  label: item.title + " · " + item.version,
                  description: item.appId,
                })),
              ]}
              disabled={busy}
              value={value}
              onChange={(next) => {
                setDraft({ value: next, revision: state.revision });
                setMessage(undefined);
              }}
            />
            <Button
              type="button"
              size="sm"
              disabled={busy || !value || value === current || (!selected && value !== ":chat")}
              onClick={() =>
                void request({
                  expectedRevision: state.revision,
                  selection: selected
                    ? { appId: selected.appId, packageDigest: selected.packageDigest }
                    : null,
                })
              }
            >
              {t("panels.common.save")}
            </Button>
          </div>
        </>
      )}
      {draft === "conflict" && (
        <p role="alert" className="mt-2 text-destructive">
          {t("panels.launcher.consoleDefault.conflict")}
        </p>
      )}
      {message && (
        <p
          className={message === "saved" ? "mt-2 text-muted-foreground" : "mt-2 text-destructive"}
          role={message === "saved" ? "status" : "alert"}
        >
          {t(`panels.launcher.consoleDefault.${message}`)}
        </p>
      )}
    </section>
  );
}
