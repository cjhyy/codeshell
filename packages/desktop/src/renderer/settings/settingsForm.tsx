import { SETTINGS_CONFLICT } from "../../shared/settings-edits";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";
import { useToast } from "../ui/ToastProvider";
import { useReadAgain, useRefreshOnSettingsChange } from "./useSettingsResource";

interface SettingsFormState {
  /** Nothing can be edited or saved before the settings were read. */
  ready: boolean;
  readError: string | null;
  /** Why the text on the page is not saved. `outdated`: only reading again goes on. */
  saveError: { message: string; outdated: boolean } | null;
  saving: boolean;
  reload: () => Promise<void>;
}

export interface SettingsForm<T> extends SettingsFormState {
  /**
   * Tells whether `write` was saved. Saves run one after the other.
   *
   * Refused text stays on the page. A switch or a list passes what it shows after
   * the change as `next`: it shows at once, and what the settings hold comes back
   * when the save is refused.
   */
  save: (write: () => Promise<unknown>, next?: T) => Promise<boolean>;
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** One mounted form per settings file, so nothing of one scope can reach another. */
export function scopeKey(target: {
  scope: "user" | "project";
  activeProjectPath: string | null;
}): string {
  return target.scope === "project" ? `project:${target.activeProjectPath ?? ""}` : "user";
}

/**
 * One form on a part of the settings: `read` gets that part, `show` puts it on the page.
 *
 * A page that shows its defaults for settings it could not read looks like
 * "nothing is set", and the next save writes those defaults over the real values.
 * Reading fails while the desktop service restarts or answers too slowly, and
 * while the file is damaged. The component needs a new key for another scope.
 */
export function useSettingsForm<T>(
  read: () => Promise<T>,
  show: (value: T) => void,
  {
    follow = false,
    deps,
  }: {
    /**
     * Read again whenever settings change elsewhere. That replaces text not saved
     * yet, except text that was refused.
     */
    follow?: boolean;
    /** With `follow`: also read again when one of these changes. */
    deps?: unknown[];
  } = {},
): SettingsForm<T> {
  const { t } = useT();
  const toast = useToast();
  const latest = useRef({ read, show });
  latest.current = { read, show };
  const mounted = useRef(true);
  /** Counts reads. `shown` is the one on the page, 0 for none. */
  const started = useRef(0);
  const shown = useRef(0);
  /** What the settings held when this form last read or saved them, as JSON. */
  const held = useRef<string | undefined>(undefined);
  /** The file may have been repaired or replaced since a save was refused. */
  const refused = useRef(false);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const [view, setView] = useState<{ reading: number; error: string | null }>({
    reading: 0,
    error: null,
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<SettingsFormState["saveError"]>(null);

  const load = useCallback(async () => {
    const reading = ++started.current;
    try {
      const value = await latest.current.read();
      if (reading !== started.current) return;
      latest.current.show(value);
      held.current = JSON.stringify(value);
      refused.current = false;
      shown.current = reading;
      setSaveError(null);
      setView({ reading, error: null });
    } catch (cause) {
      if (reading !== started.current) return;
      shown.current = 0;
      setView({ reading: 0, error: messageOf(cause) });
    }
  }, []);

  useRefreshOnSettingsChange(() => {
    if (!shown.current || (follow && !refused.current)) void load();
  }, deps);
  useReadAgain(view.error !== null, () => void load());
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      started.current += 1;
    };
  }, []);

  const refuse = (message: string, outdated: boolean) => {
    refused.current = true;
    if (mounted.current) setSaveError({ message, outdated });
    else
      toast({
        message: outdated ? message : t("settingsX.adv.saveRefused", { error: message }),
        variant: "error",
      });
  };
  const attempt = async (
    reading: number,
    write: () => Promise<unknown>,
    next: T | undefined,
  ): Promise<boolean> => {
    // An edit belongs to the settings it was made on: it ends when the page shows
    // a newer reading, and there is none before the first.
    const current = () => reading > 0 && reading === shown.current;
    if (!current()) return false;
    setSaving(true);
    try {
      if (next !== undefined) latest.current.show(next);
      else if (
        refused.current &&
        JSON.stringify(await latest.current.read()) !== held.current &&
        current()
      ) {
        refuse(t("settingsX.adv.outdated"), true);
        return false;
      }
      if (!current()) return false;
      // A read that began earlier must not put the previous values back.
      started.current += 1;
      await write();
      refused.current = false;
      if (next !== undefined) held.current = JSON.stringify(next);
      setSaveError(null);
      return true;
    } catch (cause) {
      const outdated=messageOf(cause).includes(SETTINGS_CONFLICT);
      const message = outdated?t("settingsX.adv.outdated"):messageOf(cause);
      if (next === undefined) refuse(message, outdated);
      else {
        if (held.current !== undefined) latest.current.show(JSON.parse(held.current) as T);
        toast({
          message: `${t("settingsX.adv.toggleSaveFailed")}: ${message}`,
          variant: "error",
        });
        if (mounted.current) await load();
      }
      return false;
    } finally {
      setSaving(false);
    }
  };
  const save = (write: () => Promise<unknown>, next?: T): Promise<boolean> => {
    const run = queue.current.then(() => attempt(view.reading, write, next));
    queue.current = run.then(async (saved) => {
      // The text on the page stays as it is; a later retry compares with what is saved now.
      if (saved && next === undefined && mounted.current && !follow)
        held.current = await latest.current.read().then(JSON.stringify, () => undefined);
    });
    return run;
  };
  const reload = () => {
    setSaveError(null);
    return load();
  };

  return { ready: view.reading > 0, readError: view.error, saveError, saving, reload, save };
}

/** Why a form is locked, and a way to read its settings again. */
export function SettingsReadError({
  form,
}: {
  form: Pick<SettingsFormState, "readError" | "reload">;
}) {
  const { t } = useT();
  return form.readError === null ? null : (
    <Problem
      message={t("ext.common.loadFailed", { error: form.readError })}
      action={{ label: t("ext.common.retry"), run: () => void form.reload() }}
    />
  );
}

/** The controls of one form. They stay locked, and say why, until its settings were read. */
export function SettingsFields({
  form,
  autosaves = false,
  children,
}: {
  form: SettingsFormState;
  autosaves?: boolean;
  children: React.ReactNode;
}) {
  const { t } = useT();
  const { saveError } = form;
  return (
    <>
      <SettingsReadError form={form} />
      <fieldset
        disabled={!form.ready}
        aria-busy={!form.ready && form.readError === null}
        className="contents"
        onPointerDownCapture={(event) => {
          // A disabled fieldset still emits pointerdown, and Radix opens its menus on it.
          if (form.ready) return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </fieldset>
      {saveError && (
        <Problem
          message={
            saveError.outdated
              ? saveError.message
              : autosaves
                ? t("settingsX.adv.autosaveFailed", { message: saveError.message })
                : t("settingsX.adv.saveRefused", { error: saveError.message })
          }
          action={
            saveError.outdated
              ? { label: t("settingsX.context.retry"), run: () => void form.reload() }
              : undefined
          }
        />
      )}
    </>
  );
}

function Problem({
  message,
  action,
}: {
  message: string;
  action?: { label: string; run: () => void };
}) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-xs text-status-err">
      <p className="m-0 min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]">{message}</p>
      {action && (
        <Button type="button" size="sm" variant="outline" onClick={action.run}>
          {action.label}
        </Button>
      )}
    </div>
  );
}
