import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, Text, View } from "react-native";
import { PhoneLanguageProvider, usePhoneLanguage } from "./src/phone-language";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DemoScreen } from "./src/DemoScreen";
import { ConnectScreen, DirectComputers } from "./src/ConnectScreen";
import { AccountScreen } from "./src/AccountScreen";
import { startMobileAccount, useMobileAccount } from "./src/mobile-account";
import { useNewDeviceNotice } from "./src/MobilePushSettings";
import { RemoteScreen } from "./src/RemoteScreen";
import { forgetLastHost, installHostPlatform, loadLastHost } from "./src/platform";
import type { HostTarget } from "./src/host-target";
import type { CurrentComputer } from "./src/direct-computer-list";
import { updateRecentComputer } from "./src/recent-computers";
import { forgetMessageDrafts } from "./src/message-draft-storage";
import { colors, light, ui } from "./src/theme";

type Phase =
  | { kind: "booting" | "cloud" }
  | { kind: "account"; autoReconnect?: boolean; showDevices?: boolean }
  | { kind: "connect"; error?: string }
  | { kind: "remote"; target: HostTarget };

export default function App() {
  return (
    <PhoneLanguageProvider>
      <AppContent />
    </PhoneLanguageProvider>
  );
}

function AppContent() {
  const { t } = usePhoneLanguage();
  const [phase, setPhase] = useState<Phase>({ kind: "booting" });
  const [demo, setDemo] = useState(false);
  const [guest, setGuest] = useState(true);
  const onAccountChange = useCallback((authenticated: boolean) => setGuest(!authenticated), []);
  const [lastOrigin, setLastOrigin] = useState<string>();
  const [forgottenCurrent, setForgottenCurrent] = useState<string>();
  const [currentComputer, setCurrentComputer] = useState<CurrentComputer>();
  const [picker, setPicker] = useState<{
    release: () => Promise<boolean>;
    addComputer?: boolean;
    showPlace?: (place: "computer" | "cloud") => void;
    released?: boolean;
  }>();
  const releasing = useRef(false);
  const connecting = useRef(false);
  const closePicker = () => {
    if (!releasing.current) setPicker(undefined);
  };
  const releaseCurrent = async () => {
    if (
      !picker ||
      picker.released ||
      phase.kind !== "remote" ||
      !(phase.target.relay || phase.target.accountRelay)
    )
      return true;
    if (releasing.current) return false;
    releasing.current = true;
    try {
      const ended = await picker.release();
      if (ended && !phase.target.gateway) await forgetMessageDrafts(phase.target.origin);
      setPicker((current) => (ended && current ? { ...current, released: true } : undefined));
      return ended;
    } finally {
      releasing.current = false;
    }
  };
  const connect = async (target: HostTarget, remembered = false) => {
    if (connecting.current) return;
    connecting.current = true;
    setPicker(undefined);
    setPhase({ kind: "booting" });
    try {
      await installHostPlatform(target);
      setForgottenCurrent(undefined);
      await AsyncStorage.setItem(
        "app.lastConnection",
        target.accountRelay
          ? "native-link"
          : target.relay
            ? remembered
              ? "remembered-account"
              : "account"
            : "direct",
      );
      if (!target.relay && !target.accountRelay) setLastOrigin(target.origin);
      setPhase({
        kind: "remote",
        target: {
          origin: target.origin,
          gateway: target.gateway,
          relay: target.relay,
          accountRelay: target.accountRelay ? {} : undefined,
        },
      });
    } catch (error) {
      setPhase({
        kind: "connect",
        error: error instanceof Error ? error.message : t("connectHostFailed"),
      });
    } finally {
      connecting.current = false;
    }
  };
  useEffect(() => {
    // The account is read before the first screen, so a signed-in phone never shows the login page.
    void startMobileAccount();
    void Promise.all([loadLastHost(), AsyncStorage.getItem("app.lastConnection")])
      .then(([target, mode]) => {
        setLastOrigin(target && !target.accountRelay ? target.origin : undefined);
        setPhase({ kind: "account", autoReconnect: mode === "remembered-account" });
      })
      .catch(() => setPhase({ kind: "account" }));
  }, []);
  // Removed from the account: a computer reached through it closes at once.
  // A directly paired computer is separate and stays open.
  const account = useMobileAccount();
  const phoneRemoved = account.kind === "signedOut" && account.reason === "device_revoked";
  useEffect(() => {
    if (!phoneRemoved) return;
    setPicker(undefined);
    setPhase((now) =>
      now.kind === "remote" && !now.target.relay && !now.target.accountRelay
        ? now
        : { kind: "account" },
    );
  }, [phoneRemoved]);
  useNewDeviceNotice(
    account.kind === "signedIn" && phase.kind !== "remote" && phase.kind !== "booting",
    () => {
      setPicker(undefined);
      setPhase({ kind: "account", showDevices: true });
    },
  );
  const chooseAccount = () => {
    setPicker(undefined);
    setPhase({ kind: "account" });
  };
  const forgetAddress = async (origin: string) => {
    await Promise.all([updateRecentComputer(origin), forgetMessageDrafts(origin)]);
    if (phase.kind === "remote" && phase.target.origin === origin) setForgottenCurrent(origin);
    if (origin === lastOrigin) {
      const last = await loadLastHost();
      if (last?.origin === origin && !last.accountRelay) await forgetLastHost();
      setLastOrigin(undefined);
    }
  };
  const returnToComputer = () => {
    picker?.showPlace?.("computer");
    closePicker();
  };
  const openCloud = () => {
    if (picker?.showPlace) picker.showPlace("cloud");
    else setPhase({ kind: "cloud" });
    closePicker();
  };
  const selectDirect = async (target: HostTarget) => {
    if (
      phase.kind === "remote" &&
      !picker?.released &&
      !target.pairingToken &&
      !(phase.target.relay || phase.target.accountRelay) &&
      target.origin === phase.target.origin
    ) {
      returnToComputer();
    } else if (await releaseCurrent()) await connect(target);
  };
  const current =
    phase.kind === "remote" && !picker?.released && currentComputer?.origin === phase.target.origin
      ? currentComputer
      : undefined;
  return (
    <SafeAreaProvider>
      <StatusBar style={light ? "dark" : "light"} />
      {phase.kind === "remote" ? (
        <RemoteScreen
          key={phase.target.origin}
          target={phase.target}
          rememberAddress={forgottenCurrent !== phase.target.origin}
          onAccountChange={onAccountChange}
          onConnectionChange={setCurrentComputer}
          onSwitchHost={(current) => {
            if (!current) {
              setPhase({ kind: "account" });
              return;
            }
            setPicker(current);
          }}
          onDisconnect={() => {
            void forgetMessageDrafts(phase.target.origin);
            if (phase.target.relay || phase.target.accountRelay) {
              setPhase({ kind: "account" });
              return;
            }
            setPhase({ kind: "booting" });
            void Promise.all([forgetLastHost(), updateRecentComputer(phase.target.origin)]).then(
              () => {
                setLastOrigin(undefined);
                setPhase({ kind: "connect" });
              },
              () => setPhase({ kind: "connect", error: t("forgetFailed") }),
            );
          }}
        />
      ) : phase.kind === "cloud" ? (
        <SafeAreaView style={ui.screen}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("switchWorkspace")}
            style={[ui.ghostButton, { alignSelf: "flex-end" }]}
            onPress={() => setPicker({ release: async () => true })}
          >
            <Text style={ui.ghostText}>{t("switchWorkspace")}</Text>
          </Pressable>
          <AccountScreen
            cloud
            onAccountChange={onAccountChange}
            onBack={() => setPhase({ kind: "connect" })}
          />
        </SafeAreaView>
      ) : phase.kind === "account" ? (
        <AccountScreen
          key={phase.showDevices ? "devices" : "account"}
          entry
          hasDirectHistory={!!lastOrigin}
          showDevices={phase.showDevices}
          onDemo={() => setDemo(true)}
          onAccountChange={onAccountChange}
          onGuest={() => {
            setGuest(true);
            setPhase({ kind: "connect" });
          }}
          onAddDirect={() => {
            setGuest(false);
            setPhase({ kind: "connect" });
          }}
          onCloud={openCloud}
          autoReconnect={phase.autoReconnect}
          onBack={() => setPhase({ kind: "connect" })}
          onConnect={connect}
        />
      ) : phase.kind === "connect" ? (
        <ConnectScreen
          guest={guest}
          onForget={forgetAddress}
          onConnect={connect}
          onAccount={chooseAccount}
          lastOrigin={lastOrigin}
          onDemo={guest ? undefined : () => setDemo(true)}
          initialError={phase.error}
        />
      ) : (
        <View style={[ui.screen, { alignItems: "center", justifyContent: "center" }]}>
          <ActivityIndicator color={colors.accent} />
          <Text accessibilityLiveRegion="polite" style={[ui.muted, { marginTop: 12 }]}>
            {t(connecting.current ? "preparingComputer" : "restoringAccount")}
          </Text>
        </View>
      )}
      {demo && (
        <Modal visible onRequestClose={() => setDemo(false)}>
          <SafeAreaProvider>
            <DemoScreen onExit={() => setDemo(false)} />
          </SafeAreaProvider>
        </Modal>
      )}
      {picker && (
        <Modal visible animationType="slide" onRequestClose={closePicker}>
          <SafeAreaProvider>
            {picker.addComputer || guest ? (
              <ConnectScreen
                guest={guest}
                current={current}
                onForget={forgetAddress}
                lastOrigin={lastOrigin}
                onAdd={
                  guest && !picker.addComputer
                    ? () => setPicker({ ...picker, addComputer: true })
                    : undefined
                }
                onBack={
                  picker.addComputer
                    ? () => setPicker({ ...picker, addComputer: false })
                    : closePicker
                }
                onAccount={
                  guest ? chooseAccount : () => setPicker({ ...picker, addComputer: false })
                }
                onConnect={selectDirect}
              />
            ) : (
              <AccountScreen
                onAccountChange={onAccountChange}
                onAddDirect={() => setPicker({ ...picker, addComputer: true })}
                directory={
                  <DirectComputers
                    compact
                    onForget={forgetAddress}
                    current={current}
                    onCurrent={returnToComputer}
                    lastOrigin={lastOrigin}
                    onConnect={selectDirect}
                  />
                }
                onBack={closePicker}
                currentOrigin={current?.relay ? current.origin : undefined}
                onCurrent={returnToComputer}
                beforeClaim={releaseCurrent}
                onConnect={connect}
                onCloud={openCloud}
              />
            )}
          </SafeAreaProvider>
        </Modal>
      )}
    </SafeAreaProvider>
  );
}
