import { DuskBanner, duskText } from "./WorkspaceArt";
import { usePhoneLanguage } from "./phone-language";
import { EdgeBack } from "./EdgeBack";
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useState, type ComponentProps } from "react";
import { recentComputers } from "./recent-computers";
import {
  addressStatus,
  computerName,
  directComputerList,
  type CurrentComputer,
  type RecentComputer,
} from "./direct-computer-list";
import { useDirectReachability } from "./use-direct-reachability";
import {
  Linking,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { PairingScanner } from "./PairingScanner";
import { parseHostInput, type HostTarget } from "./host-target";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, ui } from "./theme";

export function ComputerListHeader({ onBack, onAdd }: { onBack: () => void; onAdd: () => void }) {
  const { t } = usePhoneLanguage();
  return (
    <View style={[ui.row, { gap: 10, paddingVertical: 6 }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("back")}
        style={styles.toolIcon}
        onPress={onBack}
      >
        <Feather name="chevron-left" size={22} color={colors.text} />
      </Pressable>
      <Text accessibilityRole="header" style={[styles.title, { flex: 1, fontSize: 24 }]}>
        {t("changeHost")}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("addComputer")}
        style={styles.toolIcon}
        onPress={onAdd}
      >
        <Feather name="plus" size={22} color={colors.text} />
      </Pressable>
    </View>
  );
}

export function ConnectScreen({
  guest = false,
  onAdd,
  onForget,
  current,
  onBack,
  initialError,
  onAccount,
  onDemo,
  lastOrigin,
  onConnect,
}: {
  guest?: boolean;
  onAdd?: () => void;
  onForget: (origin: string) => Promise<void>;
  current?: CurrentComputer;
  onBack?: () => void;
  initialError?: string;
  onAccount: () => void;
  onDemo?: () => void;
  lastOrigin?: string;
  onConnect: (target: HostTarget) => void;
}) {
  const { t } = usePhoneLanguage();
  const [manual, setManual] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState(initialError);
  const [scanning, setScanning] = useState(false);

  const connectFromCode = (value: string): boolean => {
    const target = parseHostInput(value);
    if (!target || (guest && (!target.pairingToken || target.relay || target.accountRelay)))
      return false;
    setError(undefined);
    setScanning(false);
    onConnect(target);
    return true;
  };

  const submit = (value: string) => {
    if (!connectFromCode(value)) {
      setScanning(false);
      setError(guest ? t("directQrRequired") : t("invalidPairing"));
    }
  };

  const helpLink = (
    <Pressable
      style={styles.help}
      accessibilityRole="link"
      onPress={() =>
        void Linking.openURL("https://codeshell.site/help/mobile/").catch(() => {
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
      <PairingScanner
        help={helpLink}
        onClose={() => setScanning(false)}
        onCameraCode={submit}
        onImageCodes={(codes) => codes.some(connectFromCode)}
      />
    );
  }

  if (onAdd && onBack)
    return (
      <SafeAreaView style={ui.screen}>
        <ScrollView contentContainerStyle={styles.container}>
          <ComputerListHeader onBack={onBack} onAdd={onAdd} />
          <DirectComputers
            compact
            onForget={onForget}
            current={current}
            onCurrent={onBack}
            lastOrigin={lastOrigin}
            onConnect={onConnect}
          />
          <Choice icon="user" title={t("signInAccount")} onPress={onAccount} />
        </ScrollView>
        <EdgeBack onBack={onBack} />
      </SafeAreaView>
    );
  return (
    <SafeAreaView style={ui.screen}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={styles.container}
      >
        <DuskBanner>
          <View style={styles.heading}>
            <Text accessibilityRole="header" style={[styles.title, duskText, { flex: 1 }]}>
              {current ? t("changeHost") : t("myComputer")}
            </Text>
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
        </DuskBanner>
        <DirectComputers
          onForget={onForget}
          current={current}
          onCurrent={onBack}
          lastOrigin={lastOrigin}
          onConnect={onConnect}
        />
        <View style={styles.section}>
          <Text style={styles.label}>{t("connectHost")}</Text>
          <View style={styles.group}>
            <Choice
              icon="users"
              title={guest ? t("signInAccount") : t("accountComputers")}
              detail={guest ? undefined : t("relayCellular")}
              onPress={onAccount}
            />
            <Choice
              divider
              icon="maximize"
              title={t("scan")}
              detail={t("scanDesktop")}
              onPress={() => {
                setError(undefined);
                setScanning(true);
              }}
            />
            {!guest && (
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
            )}
            {!guest && manual && (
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

export function DirectComputers({
  compact = false,
  onForget,
  current,
  onCurrent,
  lastOrigin,
  onConnect,
}: {
  compact?: boolean;
  current?: CurrentComputer;
  onForget: (origin: string) => Promise<void>;
  onCurrent?: () => void;
  lastOrigin?: string;
  onConnect: (target: HostTarget) => void;
}) {
  const { t } = usePhoneLanguage();
  const [recent, setRecent] = useState<RecentComputer[]>([]);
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
  const currentStatus =
    current &&
    {
      online: t("connected"),
      offline: t("disconnected"),
      connecting: t("connectionPending"),
      authenticating: t("verifying"),
      unpaired: t("pairingRequired"),
    }[current.status];
  const allUnreachable = computers.others.every((item) => checks[item.origin] === "unreachable");
  const otherAddressesTitle = t("addressCount", {
    label: allUnreachable ? t("unreachableAddresses") : t("otherAddresses"),
    count: computers.others.length,
  });
  const [opened, setOpened] = useState<string>();
  const [deleteError, setDeleteError] = useState("");
  const wrapAddress = (origin: string, child: React.ReactNode, fixed = false) =>
    fixed ? (
      child
    ) : (
      <SwipeAddress
        key={origin}
        compact={compact}
        open={opened === origin}
        setOpen={(open) => setOpened(open ? origin : undefined)}
        remove={async () => {
          try {
            await onForget(origin);
            setRecent((items) => items.filter((entry) => entry.origin !== origin));
            setDeleteError("");
            setOpened(undefined);
          } catch {
            setDeleteError(t("removeAddressFailed"));
          }
        }}
      >
        {child}
      </SwipeAddress>
    );
  const recentRow = (item: RecentComputer, index: number, showAddress: boolean) => {
    const status = checks[item.origin] ?? "checking";
    const name = computerName(item);
    const ambiguous =
      computers.visible.some(
        (other) => other.origin !== item.origin && computerName(other) === name,
      ) ||
      (computers.current && computerName(computers.current) === name);
    return wrapAddress(
      item.origin,
      <Choice
        key={item.origin}
        icon="monitor"
        title={name}
        detail={
          (showAddress || ambiguous ? new URL(item.origin).host + " · " : "") +
          t(addressStatus[status])
        }
        divider={index > 0 || showAddress}
        disabled={status === "unreachable"}
        onPress={() => onConnect({ origin: item.origin })}
      />,
    );
  };
  return (
    <>
      {deleteError && (
        <Text accessibilityRole="alert" style={styles.error}>
          {deleteError}
        </Text>
      )}
      {computers.current && current && onCurrent && (
        <View style={styles.section}>
          <Text style={styles.label}>{t("currentComputer")}</Text>
          <View style={styles.group}>
            {wrapAddress(
              current.origin,
              <Choice
                icon="monitor"
                title={computerName(computers.current)}
                detail={
                  (current.relay ? t("relayConnection") : t("direct")) +
                  " · " +
                  currentStatus +
                  " " +
                  t("backToWorkbench")
                }
                onPress={onCurrent}
                featured
              />,
              current.relay || !recent.some((item) => item.origin === current.origin),
            )}
          </View>
        </View>
      )}
      {(computers.visible.length > 0 || computers.others.length > 0) && (
        <View style={styles.section}>
          <View style={styles.sectionHeading}>
            <Text style={styles.label}>{t("recentDirect")}</Text>
            {!compact && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("checkAddresses")}
                disabled={checking}
                onPress={refresh}
                hitSlop={8}
              >
                <Text style={styles.detail}>{checking ? t("checkingNow") : t("checkAgain")}</Text>
              </Pressable>
            )}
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
                {showOtherAddresses && computers.others.map((item, i) => recentRow(item, i, true))}
              </>
            )}
          </View>
        </View>
      )}
    </>
  );
}

function SwipeAddress({
  compact,
  open,
  setOpen,
  remove,
  children,
}: {
  compact: boolean;
  open: boolean;
  setOpen: (value: boolean) => void;
  remove: () => Promise<void>;
  children: React.ReactNode;
}) {
  const { t } = usePhoneLanguage();
  const responder = PanResponder.create({
    onMoveShouldSetPanResponderCapture: (_, gesture) =>
      Math.abs(gesture.dx) > 14 && Math.abs(gesture.dx) > 1.5 * Math.abs(gesture.dy),
    onPanResponderRelease: (_, gesture) => {
      if (Math.abs(gesture.dx) > 28) setOpen(gesture.dx < 0);
    },
  });
  return (
    <View style={styles.swipe} {...responder.panHandlers}>
      <View style={{ flex: 1 }}>{children}</View>
      {open ? (
        <Pressable accessibilityRole="button" style={styles.remove} onPress={() => void remove()}>
          <Text style={{ color: "white" }}>{t("removeAddress")}</Text>
        </Pressable>
      ) : !compact ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("manageAddresses")}
          style={styles.more}
          onPress={() => setOpen(true)}
        >
          <Feather name="more-horizontal" size={18} color={colors.muted} />
        </Pressable>
      ) : null}
    </View>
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
          color={featured ? colors.accentText : colors.accent}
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
  toolIcon: { width: 44, height: 44, justifyContent: "center", alignItems: "center" },
  swipe: { flexDirection: "row", alignItems: "stretch", ...{ touchAction: "pan-y" } },
  remove: { backgroundColor: colors.err, paddingHorizontal: 16, justifyContent: "center" },
  more: { width: 44, alignItems: "center", justifyContent: "center" },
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
  title: { color: colors.text, fontSize: 26, fontWeight: "700" },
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
    backgroundColor: colors.userBubble,
    alignItems: "center",
    justifyContent: "center",
  },
  featured: { width: 46, height: 46, borderRadius: 14, backgroundColor: colors.primary },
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
});
