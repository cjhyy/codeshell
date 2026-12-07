import React from "react";
import type { PreferencePatch } from "@cjhyy/code-shell-web/account";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n/I18nProvider";
import {
  desktopPreferenceRequest,
  useDesktopPreferenceView,
} from "../account/desktop-preferences.js";
import {
  applyTheme,
  DESKTOP_THEME_CHANGE,
  deviceTheme,
  followDesktopAccountTheme,
  saveTheme,
  type Theme,
} from "../theme.js";
import {
  deviceUILanguage,
  followAccountUILanguage,
  languageLabel,
  saveUILanguage,
  UI_LANGUAGE_CHANGE_EVENT,
  UI_LANGUAGE_STORAGE_KEY,
  type UILanguage,
} from "../uiLanguage.js";

const wording = {
  zh: {
    title: "跨端偏好",
    theme: "外观",
    language: "界面语言",
    sync: "同步到账号",
    device: "仅此设备",
    inherit: "跟随账号",
    reset: "使用产品默认值",
    system: "跟随系统",
    dark: "深色",
    light: "浅色",
    save: "保存我的选择",
    keep: "使用账号当前值",
    conflict: "账号在另一端有变更。",
    retry: "重新读取",
    loading: "正在读取账号偏好…",
    saving: "正在保存账号偏好…",
    source: {
      account: "当前使用账号设置",
      device: "当前使用此设备的设置",
      default: "当前使用产品默认值",
    },
  },
  en: {
    title: "Synced preferences",
    theme: "Appearance",
    language: "Interface language",
    sync: "Sync to account",
    device: "This device only",
    inherit: "Follow account",
    reset: "Use product default",
    system: "Use system setting",
    dark: "Dark",
    light: "Light",
    save: "Save my choice",
    keep: "Use current account value",
    conflict: "Your account changed on another device.",
    retry: "Reload",
    loading: "Loading account preferences…",
    saving: "Saving account preferences…",
    source: {
      account: "Using your account setting",
      device: "Using this device’s setting",
      default: "Using the product default",
    },
  },
};
function subscribeDevice(notify: () => void) {
  const storage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === UI_LANGUAGE_STORAGE_KEY ||
      event.key === "codeshell.theme"
    )
      notify();
  };
  window.addEventListener(DESKTOP_THEME_CHANGE, notify);
  window.addEventListener(UI_LANGUAGE_CHANGE_EVENT, notify);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(DESKTOP_THEME_CHANGE, notify);
    window.removeEventListener(UI_LANGUAGE_CHANGE_EVENT, notify);
    window.removeEventListener("storage", storage);
  };
}
export function DesktopPreferenceSettings() {
  const view = useDesktopPreferenceView();
  const { lang } = useT(),
    text = wording[lang];
  const localTheme = React.useSyncExternalStore(subscribeDevice, deviceTheme, deviceTheme);
  const localLanguage = React.useSyncExternalStore(
    subscribeDevice,
    deviceUILanguage,
    deviceUILanguage,
  );
  const [issue, setIssue] = React.useState<{
    binding: string;
    message: string;
    patch?: PreferencePatch;
  }>();
  const binding = view.binding;
  if (!binding) return null;
  const module = view.module,
    account = module?.status === "ready" ? module.data : {};
  const revision = module?.revision;
  const ready = !!revision && module?.status !== "unavailable" && !view.saving && !view.uncertain;
  const localIssue = issue?.binding === binding ? issue : undefined;
  const save = (patch: PreferencePatch) => {
    if (!revision) return;
    setIssue(undefined);
    void desktopPreferenceRequest({ op: "save", binding, revision, patch }).catch((e) =>
      setIssue({ binding, message: e.message, patch }),
    );
  };
  const action = (op: "refresh" | "keep") => {
    if (op === "keep" && !revision) return;
    const request = op === "keep" ? { op, binding, revision: revision! } : { op, binding };
    void desktopPreferenceRequest(request).then(
      () => {
        if (op === "keep" || !localIssue?.patch) setIssue(undefined);
      },
      (e) => setIssue({ binding, message: e.message, patch: localIssue?.patch }),
    );
  };
  function field<T extends string>(
    title: string,
    values: readonly T[],
    name: (key: T) => string,
    remote: T | undefined,
    device: T | undefined,
    cloud: (choice: T | null) => void,
    local: (choice: T | null) => void,
  ) {
    const options = values.map((value) => (
        <option key={value} value={value}>
          {name(value)}
        </option>
      )),
      get = (v: string) => values.find((x) => x === v) ?? null;
    return (
      <fieldset className="space-y-2">
        <legend className="font-medium">{title}</legend>
        <div className="flex flex-wrap gap-3">
          {(
            [
              [text.sync, remote, cloud, true],
              [text.device, device, local, false],
            ] as const
          ).map(([label, value, change, isAccount]) => (
            <label key={label} className="grid gap-1">
              {label}
              <select
                className="rounded-md border border-border bg-background px-2 py-1"
                disabled={isAccount && (!ready || !!view.conflict || !!localIssue?.patch)}
                value={value ?? ""}
                onChange={(e) => change(get(e.target.value))}
              >
                <option value="">{isAccount ? text.reset : text.inherit}</option>
                {options}
              </select>
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {text.source[device ? "device" : remote ? "account" : "default"]}
        </p>
      </fieldset>
    );
  }
  const conflict = localIssue?.patch ?? view.conflict;
  return (
    <section aria-label={text.title} className="space-y-3 rounded-lg border border-border p-4">
      <h4 className="font-medium">{text.title}</h4>
      {field<Theme>(
        text.theme,
        ["system", "light", "dark"],
        (v) => text[v],
        account.themeMode,
        localTheme,
        (themeMode) => save({ themeMode }),
        (v) => {
          if (v) {
            saveTheme(v);
            applyTheme(v);
          } else followDesktopAccountTheme();
        },
      )}
      {field<UILanguage>(
        text.language,
        ["zh", "en"],
        languageLabel,
        account.uiLanguage,
        localLanguage,
        (uiLanguage) => save({ uiLanguage }),
        (v) => (v ? saveUILanguage(v) : followAccountUILanguage()),
      )}
      {(view.saving || view.loading) && (
        <p role="status">{view.saving ? text.saving : text.loading}</p>
      )}
      {(localIssue || view.error || view.uncertain) && (
        <div role="status">
          {localIssue?.message ?? view.error}{" "}
          <Button variant="outline" onClick={() => action("refresh")}>
            {text.retry}
          </Button>
        </div>
      )}
      {conflict && (
        <div role="status">
          {text.conflict}{" "}
          <Button variant="outline" disabled={!ready} onClick={() => save(conflict)}>
            {text.save}
          </Button>{" "}
          <Button variant="outline" onClick={() => action("keep")}>
            {text.keep}
          </Button>
        </div>
      )}
    </section>
  );
}
