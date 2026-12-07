import { PhoneLanguageControl, usePhoneLanguage } from "./phone-language";
import { EdgeBack } from "./EdgeBack";
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { recentComputers } from "./recent-computers";
import {
  addressStatus,
  computerName,
  directComputerList,
  type CurrentComputer,
  type RecentComputer,
} from "./direct-computer-list";
import { useDirectReachability } from "./use-direct-reachability";
import { Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { parseHostInput, type HostTarget } from "./host-target";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, ui } from "./theme";

export function ConnectScreen({
  current,
  onBack,
  initialError,
  onAccount,
  onCloud,
  onDemo,
  lastOrigin,
  onConnect,
}: {
  current?: CurrentComputer;
  onBack?: () => void;
  initialError?: string;
  onAccount: () => void;
  onDemo?: () => void;
  onCloud?: () => void;
  lastOrigin?: string;
  onConnect: (target: HostTarget) => void;
}) {
  const { t } = usePhoneLanguage();
  const [recent, setRecent] = useState<RecentComputer[]>([]);
  const [manual, setManual] = useState(false);
  const [showOtherAddresses, setShowOtherAddresses] = useState(false);
  const currentOrigin = current?.relay ? undefined : current?.origin;
  const { checks, checking, refresh } = useDirectReachability(recent, currentOrigin);
  const computers = directComputerList(recent, checks, current);
  useEffect(() => {
    let active = true;
    void recentComputers(lastOrigin)
      .then((list) => {
        if (active) setRecent(list);
      })
      .catch(() => {
        if (active && lastOrigin)
          setRecent([{ origin: lastOrigin, name: new URL(lastOrigin).host }]);
      });
    return () => {
      active = false;
    };
  }, [lastOrigin]);
  const [text, setText] = useState("");
  const [error, setError] = useState(initialError);
  const scanningActive = useRef(false);
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();

  const submit = (value: string) => {
    const target = parseHostInput(value);
    if (!target) {
      setError(t("invalidPairing"));
      return;
    }
    setError(undefined);
    onConnect(target);
  };

  const startScan = async () => {
    if (!permission?.granted) {
      const next = await requestPermission();
      if (!next.granted) {
        setError(t("noCamera"));
        return;
      }
    }
    scanningActive.current = true;
    setScanning(true);
  };

  const helpLink = (
    <Pressable
      style={styles.help}
      accessibilityRole="link"
      onPress={() =>
        void Linking.openURL("https://codeshell.site/help/mobile/").catch(() => {
          scanningActive.current = false;
          setScanning(false);
          setError(t("helpFailed"));
        })
      }
    >
      <Feather name="help-circle" size={15} color={colors.muted} />
      <Text style={ui.muted}>{t("help")}</Text>
    </Pressable>
  );

  if (scanning) {
    return (
      <View style={ui.screen}>
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={({ data }) => {
            if (!scanningActive.current) return;
            scanningActive.current = false;
            setScanning(false);
            submit(data);
          }}
        />
        <View style={styles.scanFooter}>
          <Text style={[ui.text, { marginBottom: 12 }]}>{t("scanPrompt")}</Text>
          <Pressable
            style={ui.ghostButton}
            onPress={() => {
              scanningActive.current = false;
              setScanning(false);
            }}
          >
            <Text style={ui.ghostText}>{t("cancel")}</Text>
          </Pressable>
          {helpLink}
        </View>
        <EdgeBack
          onBack={() => {
            scanningActive.current = false;
            setScanning(false);
          }}
        />
      </View>
    );
  }

  const currentStatus =
    current &&
    {
      online: "已连接",
      offline: "已断开",
      connecting: "连接中",
      authenticating: "验证中",
      unpaired: "需要配对",
    }[current.status];
  const allUnreachable = computers.others.every((item) => checks[item.origin] === "unreachable");
  const otherAddressesTitle =
    (allUnreachable ? "暂不可达的地址" : "其他地址") + "（" + computers.others.length + "）";
  const recentRow = (item: RecentComputer, index: number, showAddress: boolean) => {
    const status = checks[item.origin] ?? "checking";
    const name = computerName(item);
    const ambiguous =
      computers.visible.some(
        (other) => other.origin !== item.origin && computerName(other) === name,
      ) ||
      (computers.current && computerName(computers.current) === name);
    return (
      <Choice
        key={item.origin}
        icon="monitor"
        title={name}
        detail={
          (showAddress || ambiguous ? new URL(item.origin).host + " · " : "") +
          addressStatus[status]
        }
        divider={index > 0 || showAddress}
        disabled={status === "unreachable"}
        onPress={() => onConnect({ origin: item.origin })}
      />
    );
  };
  return (
    <SafeAreaView style={ui.screen}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={styles.container}
      >
        <View style={styles.heading}>
          <Text accessibilityRole="header" style={styles.title}>
            {current ? t("changeHost") : t("myComputer")}
          </Text>
          <PhoneLanguageControl />
          {onBack && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("closePicker")}
              onPress={onBack}
              style={styles.close}
            >
              <Feather name="x" size={21} color={colors.text} />
            </Pressable>
          )}
        </View>
        {computers.current && current && onBack && (
          <View style={styles.section}>
            <Text style={styles.label}>{t("currentComputer")}</Text>
            <View style={styles.group}>
              <Choice
                icon="monitor"
                title={computerName(computers.current)}
                detail={
                  (current.relay ? "账号中继" : "直连") + " · " + currentStatus + " · 返回工作台"
                }
                onPress={onBack}
                featured
              />
            </View>
          </View>
        )}
        {(computers.visible.length > 0 || computers.others.length > 0) && (
          <View style={styles.section}>
            <View style={styles.sectionHeading}>
              <Text style={styles.label}>{t("recentDirect")}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("checkAddresses")}
                disabled={checking}
                onPress={refresh}
                hitSlop={8}
              >
                <Text style={styles.detail}>{checking ? t("checkingNow") : t("checkAgain")}</Text>
              </Pressable>
            </View>
            <View style={styles.group}>
              {computers.visible.map((item, i) => recentRow(item, i, false))}
              {computers.others.length > 0 && (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={otherAddressesTitle}
                    accessibilityState={{ expanded: showOtherAddresses }}
                    style={[styles.addressToggle, computers.visible.length > 0 && styles.divider]}
                    onPress={() => setShowOtherAddresses((open) => !open)}
                  >
                    <Text style={styles.detail}>{otherAddressesTitle}</Text>
                    <Feather
                      name={showOtherAddresses ? "chevron-up" : "chevron-down"}
                      size={16}
                      color={colors.muted}
                    />
                  </Pressable>
                  {showOtherAddresses &&
                    computers.others.map((item, i) => recentRow(item, i, true))}
                </>
              )}
            </View>
          </View>
        )}
        <View style={styles.section}>
          <Text style={styles.label}>{t("connectHost")}</Text>
          <View style={styles.group}>
            <Choice
              icon="users"
              title={t("accountComputers")}
              detail={t("relayCellular")}
              onPress={onAccount}
            />
            <Choice
              divider
              icon="maximize"
              title={t("scan")}
              detail={t("scanDesktop")}
              onPress={() => void startScan().catch(() => setError(t("cameraUnavailable")))}
            />
            <Choice
              divider
              icon="link"
              title={t("pasteLink")}
              detail={t("alsoAddress")}
              expanded={manual}
              onPress={() => {
                setManual(!manual);
                setError(undefined);
              }}
            />
            {manual && (
              <View style={styles.form}>
                <TextInput
                  style={ui.input}
                  accessibilityLabel={t("pairAddress")}
                  placeholder="https://…"
                  placeholderTextColor={colors.muted}
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  returnKeyType="go"
                  value={text}
                  onChangeText={setText}
                  maxLength={2048}
                  onSubmitEditing={() => submit(text)}
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={!text.trim()}
                  style={[ui.button, !text.trim() && { opacity: 0.45 }]}
                  onPress={() => submit(text)}
                >
                  <Text style={ui.buttonText}>{t("connectHost")}</Text>
                </Pressable>
              </View>
            )}
          </View>
        </View>
        {error && (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        )}
        {onCloud && (
          <View style={styles.section}>
            <Text style={styles.label}>{t("cloudHeading")}</Text>
            <View style={styles.group}>
              <Choice
                icon="cloud"
                title={t("cloudWorkspace")}
                detail={t("cloudDescription")}
                onPress={onCloud}
              />
            </View>
          </View>
        )}
        {onDemo && (
          <Pressable accessibilityRole="button" onPress={onDemo} style={ui.ghostButton}>
            <Text style={ui.ghostText}>{t("demoStart")}</Text>
          </Pressable>
        )}
        {helpLink}
      </ScrollView>
      {(manual || onBack) && <EdgeBack onBack={() => (manual ? setManual(false) : onBack?.())} />}
    </SafeAreaView>
  );
}

function Choice({
  icon,
  title,
  detail,
  onPress,
  divider,
  featured,
  expanded,
  disabled,
}: {
  icon: ComponentProps<typeof Feather>["name"];
  title: string;
  detail?: string;
  onPress: () => void;
  divider?: boolean;
  featured?: boolean;
  expanded?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail ? title + "，" + detail : title}
      disabled={disabled}
      accessibilityState={{ disabled, expanded }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.choice,
        divider && styles.divider,
        pressed && { backgroundColor: colors.panelAlt },
      ]}
    >
      <View style={[styles.icon, featured && styles.featured]}>
        <Feather
          name={icon}
          size={featured ? 24 : 19}
          color={featured ? colors.accentText : colors.text}
        />
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={styles.rowTitle}>{title}</Text>
        {detail && <Text style={styles.detail}>{detail}</Text>}
      </View>
      {!disabled && (
        <Feather
          name={
            expanded === true ? "chevron-up" : expanded === false ? "chevron-down" : "chevron-right"
          }
          size={17}
          color={colors.muted}
        />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {
    flexGrow: 1,
    width: "100%",
    maxWidth: 600,
    alignSelf: "center",
    paddingHorizontal: 22,
    paddingTop: 20,
    paddingBottom: 32,
  },
  heading: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 6,
  },
  title: { color: colors.text, fontSize: 30, fontWeight: "700" },
  close: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.panel,
  },
  section: { marginTop: 26, gap: 9 },
  sectionHeading: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  label: { color: colors.muted, fontSize: 14, fontWeight: "600", marginLeft: 3 },
  addressToggle: {
    minHeight: 44,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  group: {
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    overflow: "hidden",
  },
  choice: {
    minHeight: 76,
    paddingHorizontal: 16,
    paddingVertical: 15,
    flexDirection: "row",
    alignItems: "center",
    gap: 13,
  },
  divider: { borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth },
  icon: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: colors.panelAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  featured: { width: 46, height: 46, borderRadius: 14, backgroundColor: colors.accent },
  rowTitle: { color: colors.text, fontSize: 16, fontWeight: "600" },
  detail: { color: colors.muted, fontSize: 13, lineHeight: 19 },
  form: { gap: 10, paddingHorizontal: 16, paddingBottom: 16 },
  help: {
    minHeight: 44,
    flexDirection: "row",
    gap: 7,
    alignItems: "center",
    alignSelf: "center",
    marginTop: 16,
  },
  error: { color: colors.err, fontSize: 14, lineHeight: 20, marginTop: 12 },
  scanFooter: { position: "absolute", left: 0, right: 0, bottom: 48, alignItems: "center" },
});
