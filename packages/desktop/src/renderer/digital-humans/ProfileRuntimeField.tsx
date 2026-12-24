import React from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { SimpleSelect } from "@/components/ui/simple-select";
import { useT } from "../i18n";
import type { RuntimeBase } from "../../shared/profile-runtime-bases";
import {
  switchProfileRuntimeBase,
  type ProfileRuntimePreference,
} from "@cjhyy/code-shell-core/browser/session";

interface Props {
  runtime: ProfileRuntimePreference | undefined;
  /** Imported suggestion; inert until the user adopts it here. */
  hint?: ProfileRuntimePreference;
  bases: readonly RuntimeBase[];
  disabled?: boolean;
  onChange: (runtime: ProfileRuntimePreference | undefined) => void;
}

const RUNTIME_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

function runtimeName(runtime: ProfileRuntimePreference): string {
  return runtime.model ? `${runtime.id} / ${runtime.model}` : runtime.id;
}

/** Execution-base preference. Switching the base clears a model/effort it may not offer. */
export function ProfileRuntimeField({ runtime, hint, bases, disabled = false, onChange }: Props) {
  const { t } = useT();
  const base = runtime ? bases.find((candidate) => candidate.id === runtime.id) : undefined;
  return (
    <div className="space-y-2" data-profile-runtime-field="true">
      <Label>{t("digitalHumans.editor.runtimeLabel")}</Label>
      <p className="text-xs text-muted-foreground">
        {t("digitalHumans.editor.runtimeDescription")}
      </p>
      <SimpleSelect
        ariaLabel={t("digitalHumans.editor.runtimeLabel")}
        value={runtime?.id ?? ""}
        disabled={disabled}
        onChange={(id) => onChange(switchProfileRuntimeBase(runtime, id || undefined))}
        options={[
          { value: "", label: t("digitalHumans.editor.runtimeNone") },
          ...bases.map((candidate) => ({
            value: candidate.id,
            label: candidate.label,
            disabled: !candidate.available || !candidate.personaReachable,
            ...(candidate.personaReason || candidate.reason
              ? { description: candidate.personaReason ?? candidate.reason }
              : {}),
          })),
        ]}
      />
      {runtime && base && (
        <SimpleSelect
          ariaLabel={t("digitalHumans.editor.runtimeModel")}
          value={runtime.model ?? ""}
          disabled={disabled}
          onChange={(model) => {
            const { model: _previous, ...rest } = runtime;
            onChange(model ? { ...rest, model } : rest);
          }}
          options={[
            { value: "", label: t("digitalHumans.editor.runtimeModelAuto") },
            ...base.models
              .filter((model) => model.model)
              .map((model) => ({
                value: model.model,
                label: model.label,
                disabled: !model.available,
                ...(model.reason ? { description: model.reason } : {}),
              })),
          ]}
        />
      )}
      {runtime && base && (
        <SimpleSelect
          ariaLabel={t("digitalHumans.editor.runtimeEffort")}
          value={runtime.effort ?? ""}
          disabled={disabled}
          onChange={(effort) => {
            const { effort: _previous, ...rest } = runtime;
            onChange(
              effort ? { ...rest, effort: effort as NonNullable<typeof runtime.effort> } : rest,
            );
          }}
          options={[
            { value: "", label: t("digitalHumans.editor.runtimeEffortDefault") },
            ...RUNTIME_EFFORTS.map((effort) => ({ value: effort, label: effort })),
          ]}
        />
      )}
      {runtime && !base && (
        <p className="text-xs text-status-warn" role="status">
          {t("digitalHumans.editor.runtimeMissing", { name: runtimeName(runtime) })}
        </p>
      )}
      {!runtime && hint && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border p-2 text-xs">
          <span className="text-muted-foreground">
            {t("digitalHumans.editor.runtimeHint", { name: runtimeName(hint) })}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => onChange(hint)}
          >
            {t("digitalHumans.editor.runtimeAdopt")}
          </Button>
        </div>
      )}
    </div>
  );
}
