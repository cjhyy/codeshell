import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, Text, TextInput, View } from "react-native";
import { parseAccountDevices, type AccountDevice } from "@codeshell/account-ui/account-devices";
import { mobileAccount } from "./mobile-account";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

const kinds = {
  phone: "devicePhone",
  browser: "deviceBrowser",
  desktop: "deviceDesktop",
  cli: "deviceCli",
  legacy: "deviceLegacy",
} as const;

/** Every phone, browser and computer signed in to this account. */
export function AccountDevicesPanel({ onSignOut }: { onSignOut: () => void }) {
  const { t } = usePhoneLanguage();
  const [devices, setDevices] = useState<AccountDevice[]>();
  const [error, setError] = useState("");
  const [removed, setRemoved] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string; name: string }>();
  const alive = useRef(true);
  const run = useCallback(async (change?: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await change?.();
      const next = parseAccountDevices(await mobileAccount.client.request("/devices"));
      if (alive.current) setDevices(next);
      return true;
    } catch (cause) {
      if (alive.current) setError((cause as Error).message);
      return false;
    } finally {
      if (alive.current) setBusy(false);
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    void run();
    return () => {
      alive.current = false;
    };
  }, [run]);
  const remove = (item: AccountDevice) =>
    Alert.alert(
      t("deviceRemoveTitle", { name: item.name }),
      t(
        item.kind === "desktop" || item.kind === "cli"
          ? "deviceRemoveComputer"
          : "deviceRemoveOther",
      ),
      [
        { text: t("deviceCancel"), style: "cancel" },
        {
          text: t("deviceRemove"),
          style: "destructive",
          onPress: () =>
            void run(() => mobileAccount.client.request("/devices/" + item.id, "DELETE")).then(
              (done) => {
                if (done && alive.current) setRemoved(item.name);
              },
            ),
        },
      ],
    );
  return (
    <View style={{ gap: 12 }}>
      <Text style={ui.muted}>{t("devicesHint")}</Text>
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: colors.err }}>
          {error}
        </Text>
      )}
      {!!removed && <Text style={ui.text}>{t("deviceRemoved", { name: removed })}</Text>}
      {!devices && !error && <ActivityIndicator color={colors.accent} />}
      {devices?.map((item) => (
        <View
          key={item.id}
          style={{ padding: 14, gap: 8, borderRadius: 12, backgroundColor: colors.panel }}
        >
          {editing?.id === item.id ? (
            <TextInput
              accessibilityLabel={t("deviceRename")}
              autoFocus
              maxLength={100}
              returnKeyType="done"
              style={ui.input}
              value={editing.name}
              onChangeText={(name) => setEditing({ id: item.id, name })}
              onBlur={() => setEditing(undefined)}
              onSubmitEditing={() => {
                const name = editing.name.trim();
                setEditing(undefined);
                if (name && name !== item.name)
                  void run(() =>
                    mobileAccount.client.request("/devices/" + item.id, "PATCH", { name }),
                  );
              }}
            />
          ) : (
            <Text style={ui.text}>
              {item.name}
              {item.current ? " · " + t("deviceCurrent") : ""}
            </Text>
          )}
          <Text style={ui.muted}>
            {[
              t(kinds[item.kind]),
              item.online
                ? t("online")
                : t("deviceLastSeen", {
                    time: new Date(item.lastSeenAt ?? item.createdAt).toLocaleString(),
                  }),
              item.using.length ? t("deviceUsing", { names: item.using.join("、") }) : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          <View style={[ui.row, { gap: 12 }]}>
            {item.kind !== "legacy" && (
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                style={ui.ghostButton}
                onPress={() => setEditing({ id: item.id, name: item.name })}
              >
                <Text style={ui.ghostText}>{t("deviceRename")}</Text>
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              style={ui.ghostButton}
              onPress={() => (item.current ? onSignOut() : remove(item))}
            >
              <Text style={[ui.ghostText, { color: colors.err }]}>
                {t(item.current ? "signOut" : "deviceRemove")}
              </Text>
            </Pressable>
          </View>
        </View>
      ))}
    </View>
  );
}
