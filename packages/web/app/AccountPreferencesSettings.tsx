import React from "react";
import { useAccountSession } from "./AccountSessionProvider.js";
import {
  deviceThemePreference,
  followAccountTheme,
  setThemePreference,
  THEME_CHANGE_EVENT,
  type ThemePreference,
} from "./theme.js";
import {
  followAccountUILanguage,
  languageLabel,
  saveUILanguage,
  type UILanguage,
} from "../src/lib/uiLanguage.js";
import { useDeviceLanguage, useWebsiteLanguage } from "./website-language.js";

const labels = {
  zh: {
    appearance: "外观偏好",
    language: "界面语言",
    account: "同步到账号",
    device: "仅此设备",
    inherit: "跟随账号",
    default: "使用产品默认值",
    system: "跟随系统",
    light: "浅色",
    dark: "深色",
    source: {
      device: "当前设置来自此设备",
      account: "当前设置来自账号",
      default: "当前使用产品默认设置",
    },
    saving: "正在保存账号偏好…",
    loading: "正在读取账号偏好…",
    unavailable: "此账号当前无法同步偏好。",
    refresh: "重新读取",
    conflict: "账号在另一端有变更。要保存刚才的选择吗？",
    overwrite: "保存我的选择",
    accept: "使用账号当前值",
  },
  en: {
    appearance: "Appearance preferences",
    language: "Interface language",
    account: "Sync to account",
    device: "This device only",
    inherit: "Follow account",
    default: "Use product default",
    system: "Use system setting",
    light: "Light",
    dark: "Dark",
    source: {
      device: "Using this device’s setting",
      account: "Using your account setting",
      default: "Using the product default",
    },
    saving: "Saving account preferences…",
    loading: "Loading account preferences…",
    unavailable: "Preference sync is unavailable for this account.",
    refresh: "Reload",
    conflict: "Your account changed on another device. Keep your edit?",
    overwrite: "Save my choice",
    accept: "Use current account value",
  },
};

function PreferenceSection<T extends string>({
  title,
  text,
  choices,
  account,
  device,
  canEdit,
  setAccount,
  setDevice,
}: {
  title: string;
  text: typeof labels.zh;
  choices: readonly { value: T; label: string }[];
  account?: T;
  device?: T;
  canEdit: boolean;
  setAccount: (choice: T | null) => void;
  setDevice: (choice: T | null) => void;
}) {
  const heading = React.useId();
  const options = choices.map(({ value, label }) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
  return (
    <section className="website-settings-card account-preferences" aria-labelledby={heading}>
      <h2 id={heading}>{title}</h2>
      <label>
        {text.account}
        <select
          value={account ?? ""}
          disabled={!canEdit}
          onChange={(e) =>
            setAccount(choices.find((c) => c.value === e.target.value)?.value ?? null)
          }
        >
          <option value="">{text.default}</option>
          {options}
        </select>
      </label>
      <label>
        {text.device}
        <select
          value={device ?? ""}
          onChange={(e) =>
            setDevice(choices.find((c) => c.value === e.target.value)?.value ?? null)
          }
        >
          <option value="">{text.inherit}</option>
          {options}
        </select>
      </label>
      <p>{text.source[device ? "device" : account ? "account" : "default"]}</p>
    </section>
  );
}

export function AccountPreferencesSettings() {
  const { preferences } = useAccountSession();
  const text = labels[useWebsiteLanguage()];
  const deviceLanguage = useDeviceLanguage();
  const [device, setDevice] = React.useState(deviceThemePreference);
  React.useEffect(() => {
    const change = () => setDevice(deviceThemePreference());
    window.addEventListener(THEME_CHANGE_EVENT, change);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, change);
  }, []);
  if (!preferences.available) return null;
  const module = preferences.module;
  const account = module?.status === "ready" ? module.data : {};
  const canEdit =
    !!module && module.status !== "unavailable" && !preferences.saving && !preferences.uncertain;
  return (
    <>
      <PreferenceSection<ThemePreference>
        title={text.appearance}
        text={text}
        account={account.themeMode}
        device={device}
        canEdit={canEdit && !preferences.conflict}
        choices={[
          { value: "system", label: text.system },
          { value: "light", label: text.light },
          { value: "dark", label: text.dark },
        ]}
        setAccount={(themeMode) => void preferences.save({ themeMode })}
        setDevice={(value) => (value ? setThemePreference(value) : followAccountTheme())}
      />
      <PreferenceSection<UILanguage>
        title={text.language}
        text={text}
        account={account.uiLanguage}
        device={deviceLanguage}
        canEdit={canEdit && !preferences.conflict}
        choices={[
          { value: "zh", label: languageLabel("zh") },
          { value: "en", label: languageLabel("en") },
        ]}
        setAccount={(uiLanguage) => void preferences.save({ uiLanguage })}
        setDevice={(value) => (value ? saveUILanguage(value) : followAccountUILanguage())}
      />
      {preferences.saving && <p role="status">{text.saving}</p>}
      {preferences.loading && <p role="status">{text.loading}</p>}
      {module?.status === "unavailable" && <p role="status">{text.unavailable}</p>}
      {preferences.error && (
        <div role="status">
          {preferences.error}{" "}
          <button className="website-button" onClick={() => void preferences.refresh()}>
            {text.refresh}
          </button>
        </div>
      )}
      {preferences.conflict && (
        <div role="status">
          <p>{text.conflict}</p>
          <button
            className="website-button"
            disabled={!canEdit}
            onClick={() => void preferences.save(preferences.conflict!)}
          >
            {text.overwrite}
          </button>
          <button className="website-button" onClick={preferences.keepRemote}>
            {text.accept}
          </button>
        </div>
      )}
    </>
  );
}
