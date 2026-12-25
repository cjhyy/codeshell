import { useEffect, useRef, useState } from "react";
import { AppState, Platform, Pressable, Text, View } from "react-native";
import * as Notifications from "expo-notifications";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { usePhoneLanguage } from "./phone-language";
import { ReminderOpens, type Reminder } from "./reminder-open";
import { ui } from "./theme";

const native = Platform.OS === "ios" || Platform.OS === "android";
type PushError =
  | "pushUpdateFailed"
  | "pushPermissionSyncFailed"
  | "pushAddressUnavailable"
  | "pushDisableFailed"
  | "pushPermissionOff"
  | "pushRegistrationFailed"
  | "pushSettingsFailed";

/** The fixed kind the account service attaches; the text itself never says more. */
export type PushNoticeKind = "approval" | "reminder" | "mimiReply" | "mimiFailed" | "newDevice";
const NOTICE_KINDS = new Set<string>([
  "approval",
  "reminder",
  "mimiReply",
  "mimiFailed",
  "newDevice",
]);

const reminders = new ReminderOpens();

export function useNotificationOpen(
  reconnect: () => void,
  reminder: { owner?: string; receive: (value: Reminder) => void },
  opened?: (kind: PushNoticeKind | undefined) => void,
) {
  const current = useRef(reminder);
  current.current = reminder;
  const resume = useRef(reconnect);
  resume.current = reconnect;
  const show = useRef(opened);
  show.current = opened;
  useEffect(() => {
    if (!native) return;
    function open(response: Notifications.NotificationResponse) {
      Notifications.clearLastNotificationResponse();
      const kind = response.notification.request.content.data?.kind;
      if (kind === "reminder") {
        const event = reminders.accept(
          response.notification.request.identifier,
          response.notification.date,
          Date.now(),
          current.current.owner,
        );
        if (event) current.current.receive(event);
        return;
      }
      resume.current();
      show.current?.(
        typeof kind === "string" && NOTICE_KINDS.has(kind) ? (kind as PushNoticeKind) : undefined,
      );
    }
    const listener = Notifications.addNotificationResponseReceivedListener(open);
    const last = Notifications.getLastNotificationResponse();
    if (last) open(last);
    return () => listener.remove();
  }, []);
}

export function MobilePushSettings({
  push,
  online,
  visible,
  origin,
  onAddress,
}: {
  push: RemoteApp["mobilePush"];
  online: boolean;
  visible: boolean;
  origin: string;
  onAddress?: (platform: "ios" | "android", token: string) => void;
}) {
  const { t } = usePhoneLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PushError>();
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
        setError("pushUpdateFailed");
        return;
      }
      // The same address under this phone's own sign-in: new-device notices reach
      // it, and removing the phone ends it.
      onAddress?.(value.type, value.data);
    }
    async function refresh() {
      try {
        const allowed = await Notifications.getPermissionsAsync();
        if (!active || !wanted.current) return;
        if (!allowed.granted) {
          if (!(await update!(null)) && active) setError("pushPermissionSyncFailed");
          return;
        }
        await register(await Notifications.getDevicePushTokenAsync());
      } catch {
        if (active) setError("pushAddressUnavailable");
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
  }, [enabled, update, origin, onAddress]);

  async function change() {
    if (!push || busy) return;
    const current = ++sequence.current;
    setBusy(true);
    setError(undefined);
    try {
      if (push.enabled) {
        wanted.current = false;
        if (!(await push.update(null))) {
          wanted.current = true;
          setError("pushDisableFailed");
        }
      } else {
        if (Platform.OS === "android")
          await Notifications.setNotificationChannelAsync("codeshell-notices", {
            name: t("pushChannel"),
            importance: Notifications.AndroidImportance.DEFAULT,
          });
        if (!(await Notifications.requestPermissionsAsync()).granted) {
          setError("pushPermissionOff");
          return;
        }
        const token = await Notifications.getDevicePushTokenAsync();
        if (
          (token.type !== "ios" && token.type !== "android") ||
          typeof token.data !== "string" ||
          !(await push.update({ platform: token.type, token: token.data }))
        )
          setError("pushRegistrationFailed");
      }
    } catch {
      setError("pushSettingsFailed");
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
            {t(busy ? "pushUpdating" : push.enabled ? "pushEnabled" : "pushDisabled")}
          </Text>
        </Pressable>
      ) : (
        <Text style={ui.muted}>{t("pushUnavailable")}</Text>
      )}
      {error ? (
        <Text accessibilityRole="alert" style={ui.muted}>
          {t(error)}
        </Text>
      ) : null}
    </View>
  );
}
