import { invalidLimitSetting } from "@cjhyy/code-shell-core/browser/session";
import React, { useState } from "react";
import { readScopedSettings } from "../settingsAuthority";
import { writeSettings } from "../settingsBus";
import { SettingsFields, scopeKey, useSettingsForm } from "./settingsForm";
import {
  fromSettingsPermissionMode,
  toCorePermissionMode,
  type PermissionMode,
} from "../chat/PermissionPill";
import { cn } from "@/lib/utils";
import { useT } from "../i18n/I18nProvider";
import { Button } from "@/components/ui/button";

const MODES: PermissionMode[] = ["plan", "default", "accept_edits", "bypass"];

interface Props {
  scope: "user" | "project";
  activeProjectPath: string | null;
}

export function PermissionSection(props: Props) {
  return <PermissionForm key={scopeKey(props)} {...props} />;
}

function PermissionForm({ scope, activeProjectPath }: Props) {
  const { t } = useT();
  const MODE_LABELS: Record<PermissionMode, string> = {
    plan: t("settingsX.permission.planLabel"),
    default: t("settingsX.permission.defaultLabel"),
    accept_edits: t("settingsX.permission.acceptEditsLabel"),
    bypass: t("settingsX.permission.bypassLabel"),
  };
  const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
    plan: t("settingsX.permission.planDesc"),
    default: t("settingsX.permission.defaultDesc"),
    accept_edits: t("settingsX.permission.acceptEditsDesc"),
    bypass: t("settingsX.permission.bypassDesc"),
  };
  const [mode, setMode] = useState<PermissionMode | null>(null);

  const projectPath = scope === "project" ? (activeProjectPath ?? undefined) : undefined;

  const [issue, setIssue] = useState<string>();
  const form = useSettingsForm<{ mode: PermissionMode; issue?: string }>(
    async () => {
      const s = (await readScopedSettings(scope, projectPath)) ?? {};
      const permissions =
        s.permissions && typeof s.permissions === "object"
          ? (s.permissions as Record<string, unknown>)
          : {};
      return {
        mode: fromSettingsPermissionMode(s.permissionMode ?? permissions.defaultMode),
        issue: invalidLimitSetting("permissions", s.permissions),
      };
    },
    (read) => {
      setMode(read.mode);
      setIssue(read.issue);
    },
    { follow: true },
  );

  const choose = (m: PermissionMode) =>
    void form.save(
      () =>
        writeSettings(
          scope,
          { permissionMode: m, permissions: { defaultMode: toCorePermissionMode(m) } },
          projectPath,
        ),
      { mode: m, issue },
    );

  return (
    <section className="mb-6 flex flex-col gap-3">
      <h3 className="m-0 text-[0.95rem] font-semibold text-foreground">
        {t("settingsX.permission.title")}
      </h3>
      <p className="m-0 text-xs text-muted-foreground">{t("settingsX.permission.desc")}</p>
      {issue && (
        <div role="alert" className="text-xs text-status-err">
          {t("settingsX.permission.invalidLimit", { field: issue, file: ".code-shell/settings.json" })}
        </div>
      )}
      <SettingsFields form={form}>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2">
          {MODES.map((m) => (
            <Button
              key={m}
              type="button"
              variant="outline"
              className={cn(
                "h-auto min-h-20 flex-col items-start gap-1 whitespace-normal p-3 text-left",
                mode === m && "border-primary bg-primary/10 ring-1 ring-primary/30",
              )}
              aria-pressed={mode === m}
              disabled={form.saving}
              onClick={() => choose(m)}
            >
              <span className="text-sm font-medium text-foreground">{MODE_LABELS[m]}</span>
              <span className="text-xs text-muted-foreground">{MODE_DESCRIPTIONS[m]}</span>
            </Button>
          ))}
        </div>
      </SettingsFields>
    </section>
  );
}
