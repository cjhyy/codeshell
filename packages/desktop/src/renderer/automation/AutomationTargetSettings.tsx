import React, { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SimpleSelect } from "@/components/ui/simple-select";
import type { TFunction } from "../i18n/I18nProvider";
import type { AutomationSummary } from "../../preload/automation-types";

export interface AutomationTargetPatch {
  workspaceProfile?: string | null;
  modelKey?: string | null;
}

interface SavedProfile {
  name: string;
  label?: string;
  runtime?: { id: string; model?: string };
}

/** Saved digital humans for the task's own project; stale project responses are dropped. */
export function useAutomationProfiles(projectId: string | null): SavedProfile[] | null {
  const [profiles, setProfiles] = useState<{
    projectId: string | null;
    rows: SavedProfile[];
  } | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    void window.codeshell
      .listProfiles(projectId ? { projectId } : null)
      .then((rows) => {
        if (current === generation.current)
          setProfiles({ projectId, rows: rows as SavedProfile[] });
      })
      .catch(() => {
        if (current === generation.current) setProfiles({ projectId, rows: [] });
      });
  }, [projectId]);
  return profiles && profiles.projectId === projectId ? profiles.rows : null;
}

/** Which digital human and model a scheduled task runs with; both optional. */
export function AutomationTargetSettings({
  job,
  profiles,
  modelOptions,
  busy,
  error,
  t,
  onSave,
}: {
  job: Pick<AutomationSummary, "id" | "workspaceProfile" | "modelKey" | "lastExecution">;
  /** null while the task project's saved digital humans are loading. */
  profiles: readonly SavedProfile[] | null;
  modelOptions: ReadonlyArray<{ key: string; label: string }>;
  busy: boolean;
  error?: string | null;
  t: TFunction;
  onSave: (patch: AutomationTargetPatch) => void | Promise<unknown>;
}) {
  const savedProfile = job.workspaceProfile ?? "";
  const savedModel = job.modelKey ?? "";
  const [profile, setProfile] = useState(savedProfile);
  const [model, setModel] = useState(savedModel);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  useEffect(() => {
    setProfile(savedProfile);
    setModel(savedModel);
  }, [savedProfile, savedModel]);

  const profileMissing =
    !!savedProfile && profiles !== null && !profiles.some((row) => row.name === savedProfile);
  const modelMissing = !!savedModel && !modelOptions.some((option) => option.key === savedModel);
  const patch: AutomationTargetPatch = {
    ...(profile !== savedProfile ? { workspaceProfile: profile || null } : {}),
    ...(model !== savedModel ? { modelKey: model || null } : {}),
  };
  const dirty = Object.keys(patch).length > 0;
  const disabled = busy || saving;
  const save = async () => {
    if (!dirty || disabled || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await onSave(patch);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const source = savedModel
    ? t("auto.detail.targetSourceExplicit")
    : savedProfile
      ? t("auto.detail.targetSourceProfile")
      : t("auto.detail.targetSourceDefault");
  const last = job.lastExecution;

  return (
    <section
      aria-label={t("auto.detail.targetSection")}
      className="min-w-0 rounded-2xl border border-border/70 bg-card p-4"
      data-automation-target={job.id}
    >
      <h3 className="text-sm font-semibold text-foreground">{t("auto.detail.targetSection")}</h3>
      <p className="mt-1 text-xs text-muted-foreground">{t("auto.detail.targetHint")}</p>
      <div className="mt-3 grid min-w-0 gap-3 @min-[520px]/automation-detail:grid-cols-2">
        <SimpleSelect
          ariaLabel={t("auto.detail.targetProfile")}
          value={profile}
          disabled={disabled || profiles === null}
          onChange={setProfile}
          loading={profiles === null}
          options={[
            { value: "", label: t("auto.detail.targetProfileNone") },
            ...(profiles ?? []).map((row) => ({ value: row.name, label: row.label || row.name })),
            ...(profileMissing
              ? [{ value: savedProfile, label: savedProfile, disabled: true }]
              : []),
          ]}
        />
        <SimpleSelect
          ariaLabel={t("auto.detail.targetModel")}
          value={model}
          disabled={disabled}
          onChange={setModel}
          options={[
            { value: "", label: t("auto.detail.targetModelNone") },
            ...modelOptions.map((option) => ({ value: option.key, label: option.label })),
            ...(modelMissing ? [{ value: savedModel, label: savedModel, disabled: true }] : []),
          ]}
        />
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="outline" data-automation-target-source="true">
          {source}
        </Badge>
        {last && (
          <span data-automation-last-execution={last.status}>
            {t("auto.detail.targetLastRun", {
              status: t(`auto.detail.targetStatus.${last.status}`),
            })}
            {last.detail ? ` · ${last.detail}` : ""}
          </span>
        )}
      </div>
      {(profileMissing || modelMissing) && (
        <p
          role="status"
          className="mt-2 text-xs text-status-warn"
          data-automation-target-unavailable="true"
        >
          {profileMissing && t("auto.detail.targetProfileMissing", { name: savedProfile })}
          {profileMissing && modelMissing && " "}
          {modelMissing && t("auto.detail.targetModelMissing", { name: savedModel })}
        </p>
      )}
      {error && (
        <p
          role="alert"
          className="mt-2 break-words text-xs text-status-err [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      )}
      <div className="mt-3 flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={!dirty || disabled}
          onClick={() => void save()}
          data-automation-target-save="true"
        >
          {saving ? <Loader2 size={14} className="animate-spin" /> : null}
          {saving ? t("auto.detail.saving") : t("auto.detail.save")}
        </Button>
      </div>
    </section>
  );
}
