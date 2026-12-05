import { useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, Text, View } from "react-native";
import * as Notifications from "expo-notifications";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ui } from "./theme";

const native = Platform.OS === "ios" || Platform.OS === "android";

export function useNotificationOpen(reconnect: () => void) {
  const resume = useRef(reconnect);
  resume.current = reconnect;
  useEffect(() => {
    if (!native) return;
    function open() {
      Notifications.clearLastNotificationResponse();
      resume.current();
    }
    const listener = Notifications.addNotificationResponseReceivedListener(open);
    if (Notifications.getLastNotificationResponse()) open();
    return () => listener.remove();
  }, []);
}

export function MobilePushSettings({
  push,
  online,
  visible,
  origin,
}: {
  push: RemoteApp["mobilePush"];
  online: boolean;
  visible: boolean;
  origin: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const wanted = useRef(false);
  const update = push?.update;
  const enabled = push?.enabled;
  useEffect(() => {
    wanted.current = enabled === true;
    if (!native || !enabled || !update) return;
    let active = true;
    let latest: string | undefined;
    async function register(value: Notifications.DevicePushToken) {
      if (
        !active ||
        !wanted.current ||
        (value.type !== "ios" && value.type !== "android") ||
        typeof value.data !== "string" ||
        latest === value.data
      )
        return;
      latest = value.data;
      if (
        !(await update!({ platform: value.type, token: value.data }, true)) &&
        active &&
        wanted.current
      ) {
        latest = undefined;
        setError("通知地址更新失败，请重连后再试。");
      }
    }
    async function refresh() {
      try {
        const allowed = await Notifications.getPermissionsAsync();
        if (!active || !wanted.current) return;
        if (!allowed.granted) {
          if (!(await update!(null)) && active) setError("无法同步系统通知权限，请重连。");
          return;
        }
        await register(await Notifications.getDevicePushTokenAsync());
      } catch {
        if (active) setError("无法读取设备通知地址。");
      }
    }
    void refresh();
    const tokens = Notifications.addPushTokenListener((value) => {
      void register(value);
    });
    const states = AppState.addEventListener("change", (state) => {
      if (state === "active") void refresh();
    });
    return () => {
      active = false;
      tokens.remove();
      states.remove();
    };
  }, [enabled, update, origin]);

  async function change() {
    if (!push || busy) return;
    const current = ++sequence.current;
    setBusy(true);
    setError("");
    try {
      if (push.enabled) {
        wanted.current = false;
        if (!(await push.update(null))) {
          wanted.current = true;
          throw new Error("关闭失败，请重连后再试。");
        }
      } else {
        if (Platform.OS === "android")
          await Notifications.setNotificationChannelAsync("codeshell-notices", {
            name: "审批与提醒",
            importance: Notifications.AndroidImportance.DEFAULT,
          });
        if (!(await Notifications.requestPermissionsAsync()).granted)
          throw new Error("系统通知权限未开启，可以在系统设置中更改。");
        const token = await Notifications.getDevicePushTokenAsync();
        if (
          (token.type !== "ios" && token.type !== "android") ||
          typeof token.data !== "string" ||
          !(await push.update({ platform: token.type, token: token.data }))
        )
          throw new Error("这台电脑未能登记设备通知地址。");
      }
    } catch (reason) {
      setError(
        reason instanceof Error && reason.message.length < 60
          ? reason.message
          : "后台通知设置失败，请检查设备和推送配置。",
      );
    } finally {
      if (current === sequence.current) setBusy(false);
    }
  }
  if (!native || !online || !visible) return null;
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 6 }}>
      {push ? (
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: push.enabled, disabled: busy }}
          disabled={busy}
          onPress={() => void change()}
        >
          <Text style={ui.muted}>
            {busy ? "正在更新后台通知…" : `审批与提醒通知 · ${push.enabled ? "已开启" : "已关闭"}`}
          </Text>
        </Pressable>
      ) : (
        <Text style={ui.muted}>当前连接不支持后台通知</Text>
      )}
      {error ? (
        <Text accessibilityRole="alert" style={ui.muted}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}
