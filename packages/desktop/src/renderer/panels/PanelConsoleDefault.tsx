import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChevronDown, RefreshCw, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SimpleSelect } from "@/components/ui/simple-select";
import type { PanelConsolePreference, PanelConsolePreferenceChange } from "../../shared/panel-apps";
import { useT } from "../i18n/I18nProvider";
import { panelDirectoryLabel, type ConsoleChoice } from "./panelConsoleChoices";
import { useConsolePreferenceSync } from "./useConsolePreferenceSync";

interface Props {
  projectPath: string;
  choices: ConsoleChoice[];
}

/** Extensions can configure a directory before it has a conversation.
 * Load the picker on expansion. With no consoles, check only for an old
 * preference that the user might need to clear after removing a package. */
export function ProjectConsoleSettings(props: Props) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  if (!window.codeshell.panelConsolePreference) return null;
  if (!props.choices.length) return <PanelConsoleDefault {...props} />;
  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded((value) => !value)}
        >
          <Terminal aria-hidden="true" />
          {t("panels.launcher.consoleDefault.title")}
          <ChevronDown aria-hidden="true" className={expanded ? "rotate-180" : ""} />
        </Button>
        <bdi className="min-w-0 whitespace-pre-wrap break-all text-xs text-muted-foreground">
          {panelDirectoryLabel(props.projectPath)}
        </bdi>
      </div>
      <div id={id} hidden={!expanded} className="mt-2">
        <PanelConsoleDefault {...props} active={expanded} />
      </div>
    </div>
  );
}

// Both entry points discard pending changes when a different package or
// project replaces the one shown. Searching the cards has no such effect.
export function PanelConsoleDefault(props: Props & { active?: boolean }) {
  const key = JSON.stringify([
    props.projectPath,
    props.choices.map((item) => [item.appId, item.packageDigest]),
  ]);
  return <ConsoleDraft key={key} {...props} />;
}

type Draft = { value: string; revision: string } | "conflict" | undefined;

// Keep only an unsaved choice in the owner. Unmount the actual picker on
// hide so a portalled menu cannot linger and no hidden tab reads Main.
// On return, load the current revision before showing any draft.
function ConsoleDraft({ active = true, ...props }: Props & { active?: boolean }) {
  const [draft, setDraft] = useState<Draft>();
  return active ? <ConsoleSelection {...props} draft={draft} setDraft={setDraft} /> : null;
}

function ConsoleSelection({
  projectPath,
  choices,
  draft,
  setDraft,
}: Props & { draft: Draft; setDraft: React.Dispatch<React.SetStateAction<Draft>> }) {
  const { t } = useT();
  const choiceId = useId();
  const [state, setState] = useState<PanelConsolePreference>();
  // An explicitly submitted value belongs to the current request, not to
  // a future visit. Keep it visible until Main replies if still mounted.
  const [submitting, setSubmitting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<"saved" | "conflict" | "failed">();
  const pending = useRef(false);
  const generation = useRef(0);
  const invoke = window.codeshell.panelConsolePreference;
  const recoveryOnly = choices.length === 0;
  const { epoch, notifySaved } = useConsolePreferenceSync(projectPath);
  const request = useCallback(
    async (change?: PanelConsolePreferenceChange) => {
      if (!invoke || pending.current) return;
      const ticket = ++generation.current;
      pending.current = true;
      setBusy(true);
      if (change) {
        const selection = change.selection;
        setSubmitting(selection === "menu" ? ":menu" : (selection?.appId ?? ":chat"));
        setDraft(undefined);
      }
      setMessage(undefined);
      try {
        const result = await invoke(projectPath, change);
        if (change) notifySaved();
        if (ticket !== generation.current) return;
        setState(result);
        if (change) {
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
        // An untrusted or unavailable directory cannot establish an old
        // preference. Only report failures of an explicit reset here.
        if (recoveryOnly && !change) return;
        setMessage(String(error).includes("PANEL_STARTUP_CONFLICT") ? "conflict" : "failed");
      } finally {
        if (ticket === generation.current) {
          pending.current = false;
          setSubmitting(undefined);
          setBusy(false);
        }
      }
    },
    [invoke, projectPath, notifySaved, recoveryOnly, setDraft],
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
  }, [request, epoch]);

  if (!invoke) return null;
  const saved = state?.selection;
  if (recoveryOnly && !saved && !state?.menu && !state?.needsReset && !message) return null;
  const current = state?.menu
    ? ":menu"
    : saved
      ? saved.current &&
        choices.some((choice) => choice.appId === saved.appId && choice.version === saved.version)
        ? saved.appId
        : ""
      : ":chat";
  const value = submitting ?? (state && draft && draft !== "conflict" ? draft.value : current);
  const selected = choices.find((choice) => choice.appId === value);
  const pendingChange = value !== current;
  const description = selected || pendingChange ? choiceId : undefined;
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
      {recoveryOnly && (
        <bdi className="block whitespace-pre-wrap break-all text-muted-foreground">
          {panelDirectoryLabel(projectPath)}
        </bdi>
      )}
      <p className="mt-1 leading-relaxed text-muted-foreground">
        {t(
          recoveryOnly
            ? "panels.launcher.consoleDefault.empty"
            : value === ":menu"
              ? "panels.launcher.consoleDefault.menuHint"
              : "panels.launcher.consoleDefault.hint",
        )}
      </p>
      {state && (
        <>
          {state.needsReset && (
            <p role="alert" className="mt-2 text-destructive">
              {t("panels.launcher.consoleDefault.damaged")}
            </p>
          )}
          {saved && !current && (
            <p role="status" className="mt-2 break-all">
              {t("panels.launcher.consoleDefault.review", {
                name: saved.appId + " " + saved.version,
              })}
            </p>
          )}
          {(state.needsReset || (recoveryOnly && (saved || state.menu))) && (
            <Button
              type="button"
              className="mt-3"
              size="sm"
              disabled={busy}
              onClick={() => void request({ expectedRevision: state.revision, selection: null })}
            >
              {t("panels.launcher.consoleDefault.reset")}
            </Button>
          )}
          {!recoveryOnly && !state.needsReset && (
            <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2">
              <SimpleSelect
                ariaLabel={t("panels.launcher.consoleDefault.title")}
                triggerProps={{ "aria-describedby": description }}
                placeholder={t("panels.launcher.consoleDefault.choose")}
                size="sm"
                className="min-w-0 flex-1 basis-40"
                options={[
                  { value: ":chat", label: t("panels.launcher.consoleDefault.chat") },
                  {
                    value: ":menu",
                    label: t("panels.launcher.consoleDefault.menu"),
                  },
                  ...choices.map((item) => ({
                    value: item.appId,
                    label: item.title + " · " + item.version,
                    description: item.appId,
                  })),
                ]}
                disabled={busy}
                value={value}
                onChange={(next) => {
                  setDraft(
                    next === current ? undefined : { value: next, revision: state.revision },
                  );
                  setMessage(undefined);
                }}
              />
              <Button
                type="button"
                size="sm"
                aria-describedby={description}
                disabled={
                  busy ||
                  !value ||
                  !pendingChange ||
                  (!selected && value !== ":chat" && value !== ":menu")
                }
                onClick={() =>
                  void request({
                    expectedRevision: state.revision,
                    selection:
                      value === ":menu"
                        ? "menu"
                        : selected
                          ? { appId: selected.appId, packageDigest: selected.packageDigest }
                          : null,
                  })
                }
              >
                {t("panels.common.save")}
              </Button>
              {description && (
                <p
                  id={choiceId}
                  data-console-choice=""
                  aria-live="polite"
                  className="min-w-0 basis-full text-xs text-muted-foreground [overflow-wrap:anywhere]"
                >
                  {pendingChange && (
                    <span className="mr-2 font-medium text-foreground">
                      {t("panels.launcher.consoleDefault.pending")}
                    </span>
                  )}
                  {selected && (
                    <bdi>
                      {selected.appId} · {selected.version}
                    </bdi>
                  )}
                </p>
              )}
            </div>
          )}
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
