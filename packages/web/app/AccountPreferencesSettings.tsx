import React from "react";
import { useAccountSession } from "./AccountSessionProvider.js";
import {
  deviceThemePreference,
  followAccountTheme,
  setThemePreference,
  THEME_CHANGE_EVENT,
  type ThemePreference,
} from "./theme.js";

const themes: { value: ThemePreference; label: string }[] = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];
export function AccountPreferencesSettings() {
  const { preferences } = useAccountSession();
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
  const themeOptions = themes.map((item) => (
    <option key={item.value} value={item.value}>
      {item.label}
    </option>
  ));
  return (
    <section
      className="website-settings-card account-preferences"
      aria-labelledby="account-preferences-title"
    >
      <h2 id="account-preferences-title">外观偏好</h2>
      <label>
        同步到账号
        <select
          value={account.themeMode ?? ""}
          disabled={!canEdit}
          onChange={(e) =>
            void preferences.save({ themeMode: (e.target.value || null) as ThemePreference | null })
          }
        >
          <option value="">使用产品默认值</option>
          {themeOptions}
        </select>
      </label>
      <label>
        仅此设备
        <select
          value={device ?? ""}
          onChange={(e) => {
            if (!e.target.value) followAccountTheme();
            else setThemePreference(e.target.value as ThemePreference);
          }}
        >
          <option value="">跟随账号</option>
          {themeOptions}
        </select>
      </label>
      <p>当前外观来自{device ? "此设备" : account.themeMode ? "账号" : "产品默认值"}</p>
      {preferences.saving && <p role="status">正在保存账号偏好…</p>}
      {preferences.loading && <p role="status">正在读取账号偏好…</p>}
      {module?.status === "unavailable" && <p role="status">此账号当前无法同步偏好。</p>}
      {preferences.error && (
        <div role="status">
          {preferences.error}{" "}
          <button className="website-button" onClick={() => void preferences.refresh()}>
            重新读取
          </button>
        </div>
      )}
      {preferences.conflict && (
        <div role="status">
          <p>账号在另一端有变更。要保存刚才的选择吗？</p>
          <button
            className="website-button"
            disabled={!canEdit}
            onClick={() => void preferences.save(preferences.conflict!)}
          >
            保存我的选择
          </button>
          <button className="website-button" onClick={preferences.keepRemote}>
            使用账号当前值
          </button>
        </div>
      )}
    </section>
  );
}
