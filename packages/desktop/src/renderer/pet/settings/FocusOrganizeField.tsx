import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SimpleSelect } from "@/components/ui/simple-select";
import { Switch } from "@/components/ui/switch";
import { useT } from "../../i18n";
import { onRemoteSettingsChange, writeSettings } from "../../settingsBus";
import { useTargetedDebouncedSave } from "../../settings/useTargetedDebouncedSave";
import type { ModelOption } from "../../chat/ModelPill";
import { isExternalRuntimeModelKey } from "../../../shared/external-runtime-models";
import {
  focusOrganizeFromSettings,
  focusOrganizeSettingsPatch,
  isFocusOrganizeTime,
  type FocusOrganizeChange,
  type FocusOrganizeSettings,
} from "../../../shared/focus-settings";

/** Where the field reads and writes `pet.focus.organize` (injected in tests). */
export interface FocusOrganizeSettingsApi {
  /** The user settings layer. */
  read(): Promise<unknown>;
  /** A user-settings patch; main then re-syncs the daily rule. */
  write(patch: Record<string, unknown>): Promise<void>;
  /** The settings changed elsewhere (the rule list, another window): read again. */
  onChanged?(listener: () => void): () => void;
}

function defaultApi(): FocusOrganizeSettingsApi | undefined {
  try {
    const codeshell = window.codeshell;
    if (!codeshell?.getSettings) return undefined;
    return {
      read: () => codeshell.getSettings("user"),
      write: (patch) => writeSettings("user", patch),
      onChanged: (listener) => {
        const offRemote = onRemoteSettingsChange(listener);
        // A switch in the rule list (or on the phone) writes the same setting.
        const offNotices = codeshell.pet?.onNoticesChanged?.(listener);
        return () => {
          offRemote();
          offNotices?.();
        };
      },
    };
  } catch {
    return undefined;
  }
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

// Survives page navigation: a new field reads after the previous one's writes.
let focusWrites: Promise<void> = Promise.resolve();

/**
 * 记忆 › Focus 与日报: the daily organize's switch and time, and the model
 * every organize asks (by hand or on schedule). Each control writes only its
 * own leaf of `pet.focus.organize`, so the rule list's switch and this one
 * never undo each other; main then re-syncs the daily rule.
 */
export function FocusOrganizeField({
  modelOptions = [],
  api = defaultApi(),
}: {
  /** The model picker's options (the same list as Mimi's own model). */
  modelOptions?: readonly ModelOption[];
  api?: FocusOrganizeSettingsApi;
}) {
  const { t } = useT();
  const ids = useId();
  const [stored, setStored] = useState<FocusOrganizeSettings | null>(null);
  const [time, setTime] = useState("");
  const [loadError, setLoadError] = useState("");
  const [saveError, setSaveError] = useState("");
  const alive = useRef(false);
  const generation = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;
  const timeRef = useRef("");
  // A time not yet written: a refresh must not overwrite what the owner typed.
  const timeDirty = useRef(false);

  const save = (change: FocusOrganizeChange): Promise<void> => {
    const current = apiRef.current;
    const operation = focusWrites.then(() => {
      if (!current) throw new Error("unavailable");
      return current.write(focusOrganizeSettingsPatch(change));
    });
    focusWrites = operation.catch(() => {});
    return operation.then(
      () => {
        if (alive.current) setSaveError("");
      },
      (cause: unknown) => {
        if (alive.current) setSaveError(errorText(cause));
        throw cause;
      },
    );
  };

  const persistTime = (value: string) =>
    save({ time: value }).then(
      () => {
        if (timeRef.current === value) timeDirty.current = false;
      },
      () => {
        // Not stored: the stored time comes back (the alert says why), and
        // nothing later writes a time the field no longer shows.
        if (timeRef.current !== value) return;
        timeDirty.current = false;
        load();
      },
    );
  const { schedule, flush, cancel } = useTargetedDebouncedSave(
    "user:pet-focus-organize",
    persistTime,
  );

  const load = useCallback(() => {
    const current = apiRef.current;
    const id = ++generation.current;
    if (!current) return;
    void focusWrites
      .then(() => current.read())
      .then(
        (settings) => {
          if (!alive.current || id !== generation.current) return;
          const next = focusOrganizeFromSettings(settings);
          setStored(next);
          if (!timeDirty.current) {
            timeRef.current = next.time;
            setTime(next.time);
          }
          setLoadError("");
        },
        (cause: unknown) => {
          if (!alive.current || id !== generation.current) return;
          setLoadError(errorText(cause));
        },
      );
  }, []);

  useEffect(() => {
    alive.current = true;
    load();
    const off = apiRef.current?.onChanged?.(load);
    return () => {
      alive.current = false;
      generation.current += 1;
      off?.();
    };
  }, [load]);

  /** Shown at once; the changed field is put back if the write fails. */
  const change = (patch: Partial<FocusOrganizeSettings>, write: FocusOrganizeChange) => {
    if (!stored) return;
    // A read already in flight predates this change: its answer must not undo it.
    // The write itself makes main announce the change, which reads again.
    generation.current += 1;
    const undo = Object.fromEntries(
      Object.keys(patch).map((key) => [key, stored[key as keyof FocusOrganizeSettings]]),
    ) as Partial<FocusOrganizeSettings>;
    setStored({ ...stored, ...patch });
    save(write).catch(() => {
      if (alive.current) setStored((current) => (current ? { ...current, ...undo } : current));
    });
  };

  const editTime = (value: string) => {
    timeRef.current = value;
    timeDirty.current = true;
    setTime(value);
    // Only a whole time is saved; a half-typed one leaves the stored time alone.
    if (isFocusOrganizeTime(value)) schedule(value);
    else cancel();
  };

  // No settings channel (outside the app): nothing to show or change.
  if (!api) return null;
  if (!stored)
    return (
      <Card className="rounded-2xl" data-pet-setting="focus-organize">
        <CardContent className="p-6 max-[480px]:p-4">
          {loadError ? (
            <div role="alert" className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-status-err [overflow-wrap:anywhere]">
                {t("mimiSettings.focus.loadFailed", { error: loadError })}
              </span>
              <Button type="button" variant="outline" size="sm" onClick={load}>
                {t("ext.common.retry")}
              </Button>
            </div>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">
              {t("ext.common.loading")}
            </p>
          )}
        </CardContent>
      </Card>
    );

  // App marks a model key it cannot resolve with an empty provider: not one to choose.
  const models = modelOptions.filter((option) => option.provider !== "");
  const chosen = stored.modelKey;
  const missing = chosen !== undefined && !models.some((option) => option.key === chosen);
  const dailyLabel = t("mimiSettings.focus.dailyLabel");
  const modelLabel = t("mimiSettings.focus.modelLabel");
  const timeValid = isFocusOrganizeTime(time);
  const described = (...parts: Array<string | false>) =>
    parts.filter((part): part is string => part !== false).join(" ");
  return (
    <Card className="rounded-2xl" data-pet-setting="focus-organize">
      <CardHeader className="space-y-1.5">
        <CardTitle className="text-base">{t("mimiSettings.focus.title")}</CardTitle>
        <CardDescription className="leading-5">{t("mimiSettings.focus.hint")}</CardDescription>
      </CardHeader>
      <CardContent className="grid min-w-0 gap-5 [&>*]:min-w-0">
        <div className="grid gap-2" data-focus-organize-field="daily">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor={`${ids}-daily`}>{dailyLabel}</Label>
              <p id={`${ids}-daily-hint`} className="text-xs text-muted-foreground">
                {t("mimiSettings.focus.dailyHint")}
              </p>
            </div>
            <Switch
              id={`${ids}-daily`}
              checked={stored.enabled}
              aria-label={dailyLabel}
              aria-describedby={`${ids}-daily-hint`}
              data-focus-organize-switch
              onCheckedChange={(enabled) => change({ enabled }, { enabled })}
            />
          </div>
          {/* Editable while off too: the time is its own setting, and a time
              half-typed when the switch goes off elsewhere can still be finished. */}
          <Input
            type="time"
            className="w-32"
            aria-label={t("mimiSettings.focus.timeAria")}
            aria-invalid={!timeValid || undefined}
            aria-describedby={described(`${ids}-daily-hint`, !timeValid && `${ids}-time-error`)}
            data-focus-organize-time
            value={time}
            onChange={(event) => editTime(event.target.value)}
            onBlur={flush}
          />
          {!timeValid && (
            <p id={`${ids}-time-error`} role="alert" className="text-xs text-status-err">
              {t("mimiSettings.focus.invalidTime")}
            </p>
          )}
        </div>
        <div className="grid gap-2" data-focus-organize-field="model">
          <div className="min-w-0 space-y-0.5">
            <div className="text-sm font-medium">{modelLabel}</div>
            <p id={`${ids}-model-hint`} className="text-xs text-muted-foreground">
              {t("mimiSettings.focus.modelHint")}
            </p>
          </div>
          <SimpleSelect
            ariaLabel={modelLabel}
            className="w-full max-w-sm"
            value={chosen ?? ""}
            triggerProps={{
              "data-focus-organize-model": true,
              "aria-describedby": described(`${ids}-model-hint`, missing && `${ids}-model-missing`),
            }}
            onChange={(key) =>
              change({ modelKey: key || undefined }, { modelKey: key ? key : null })
            }
            options={[
              { value: "", label: t("mimiSettings.focus.followMimi") },
              ...models.map((option) => ({
                value: option.key,
                label: isExternalRuntimeModelKey(option.key)
                  ? option.label
                  : `${option.provider} · ${option.label}`,
              })),
              ...(missing
                ? [{ value: chosen, label: t("mimiSettings.focus.unavailable", { model: chosen }) }]
                : []),
            ]}
          />
          {missing && (
            <p
              id={`${ids}-model-missing`}
              role="status"
              className="text-xs text-status-warn"
              data-focus-organize-missing
            >
              {t("mimiSettings.focus.unavailableHint")}
            </p>
          )}
        </div>
        {saveError && (
          <p role="alert" className="text-xs text-status-err [overflow-wrap:anywhere]">
            {t("mimiSettings.focus.saveFailed", { error: saveError })}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
