import { useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT } from "../i18n";
import { writeSettings } from "../settingsBus";
import { useSettingsResource } from "./useSettingsResource";

export function NativePluginSettings() {
  const { t } = useT();
  const control = useId();
  const { data: enabled, reload } = useSettingsResource<boolean | "error">(
    "settings:user:native_plugins",
    async () => {
      try {
        const settings = await window.codeshell.getSettings("user");
        const flags = settings?.featureFlags;
        // native_plugins defaults on in Core. Only a boolean false overrides it.
        return !(
          flags &&
          typeof flags === "object" &&
          "native_plugins" in flags &&
          flags.native_plugins === false
        );
      } catch {
        return "error";
      }
    },
  );
  const writing = useRef(false);
  const [saving, setSaving] = useState(false);
  const [writeFailed, setWriteFailed] = useState(false);
  async function change(next: boolean) {
    if (writing.current || typeof enabled !== "boolean") return;
    writing.current = true;
    setSaving(true);
    setWriteFailed(false);
    try {
      await writeSettings("user", { featureFlags: { native_plugins: next } });
    } catch {
      setWriteFailed(true);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }
  return (
    <section className="mb-4 rounded-lg border border-border p-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <label htmlFor={control} className="text-sm font-medium">
            {t("ext.pluginDetail.native.settingTitle")}
          </label>
          <p id={control + "-hint"} className="mt-1 text-xs text-muted-foreground">
            {t("ext.pluginDetail.native.settingHint")}
          </p>
        </div>
        <Switch
          id={control}
          aria-describedby={control + "-hint"}
          checked={enabled === true}
          disabled={saving || typeof enabled !== "boolean"}
          onCheckedChange={change}
        />
      </div>
      {enabled === "error" && (
        <div className="mt-2 flex items-center gap-2">
          <span role="alert" className="text-xs text-destructive">
            {t("ext.pluginDetail.native.settingReadFailed")}
          </span>
          <Button variant="outline" size="sm" onClick={() => reload()}>
            {t("ext.common.retry")}
          </Button>
        </div>
      )}
      {writeFailed && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {t("ext.pluginDetail.native.settingWriteFailed")}
        </p>
      )}
    </section>
  );
}
