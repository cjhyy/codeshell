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
      setError("请使用桌面配对链接或账号页生成的 App 连接链接。公网地址需要 HTTPS。");
      return;
    }
    setError(undefined);
    onConnect(target);
  };

  const startScan = async () => {
    if (!permission?.granted) {
      const next = await requestPermission();
      if (!next.granted) {
        setError("没有相机权限，可以改为粘贴配对链接。");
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
          setError("使用说明暂时无法打开，请访问 codeshell.site/help/mobile/。");
        })
      }
    >
      <Feather name="help-circle" size={15} color={colors.muted} />
      <Text style={ui.muted}>使用说明、隐私与支持</Text>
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
          <Text style={[ui.text, { marginBottom: 12 }]}>对准桌面端「手机遥控」里的二维码</Text>
          <Pressable
            style={ui.ghostButton}
            onPress={() => {
              scanningActive.current = false;
              setScanning(false);
            }}
          >
            <Text style={ui.ghostText}>取消</Text>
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
            {current ? "切换电脑" : "我的电脑"}
          </Text>
          {onBack && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭电脑选择"
              onPress={onBack}
              style={styles.close}
            >
              <Feather name="x" size={21} color={colors.text} />
            </Pressable>
          )}
        </View>
        {computers.current && current && onBack && (
          <View style={styles.section}>
            <Text style={styles.label}>当前电脑</Text>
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
              <Text style={styles.label}>最近直连</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重新检测直连地址"
                disabled={checking}
                onPress={refresh}
                hitSlop={8}
              >
                <Text style={styles.detail}>{checking ? "检测中…" : "重新检测"}</Text>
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
          <Text style={styles.label}>连接电脑</Text>
          <View style={styles.group}>
            <Choice
              icon="users"
              title="账号里的电脑"
              detail="通过中继连接，可使用蜂窝网络"
              onPress={onAccount}
            />
            <Choice
              divider
              icon="maximize"
              title="扫码配对"
              detail="扫描电脑端「手机遥控」的二维码"
              onPress={() =>
                void startScan().catch(() => setError("相机暂时不可用，可以粘贴配对链接。"))
              }
            />
            <Choice
              divider
              icon="link"
              title="粘贴配对链接"
              detail="也可以输入电脑地址"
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
                  accessibilityLabel="配对链接或电脑地址"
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
                  <Text style={ui.buttonText}>连接电脑</Text>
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
            <Text style={styles.label}>云端</Text>
            <View style={styles.group}>
              <Choice
                icon="cloud"
                title="云端工作区"
                detail="登录账号，继续云端对话和任务"
                onPress={onCloud}
              />
            </View>
          </View>
        )}
        {onDemo && (
          <Pressable accessibilityRole="button" onPress={onDemo} style={ui.ghostButton}>
            <Text style={ui.ghostText}>体验本地演示</Text>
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
