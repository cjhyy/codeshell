import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, Modal, Platform, Pressable, Text, View } from "react-native";
import { PhoneLanguageProvider, usePhoneLanguage } from "./src/phone-language";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DemoScreen } from "./src/DemoScreen";
import { ConnectScreen, DirectComputers } from "./src/ConnectScreen";
import { AccountScreen } from "./src/AccountScreen";
import { RemoteScreen } from "./src/RemoteScreen";
import { forgetLastHost, installHostPlatform, loadLastHost } from "./src/platform";
import type { HostTarget } from "./src/host-target";
import type { CurrentComputer } from "./src/direct-computer-list";
import { updateRecentComputer } from "./src/recent-computers";
import { colors, ui } from "./src/theme";

type Phase =
  | { kind: "booting" | "cloud" | "demo" }
  | { kind: "account"; autoReconnect?: boolean }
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
  const [lastOrigin, setLastOrigin] = useState<string>();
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
          relay: target.relay,
          accountRelay: target.accountRelay ? {} : undefined,
        },
      });
    } catch (error) {
      setPhase({
        kind: "connect",
        error: error instanceof Error ? error.message : "无法连接电脑。",
      });
    } finally {
      connecting.current = false;
    }
  };
  useEffect(() => {
    void Promise.all([loadLastHost(), AsyncStorage.getItem("app.lastConnection")])
      .then(([target, mode]) => {
        setLastOrigin(target && !target.accountRelay ? target.origin : undefined);
        if ((mode === "account" || mode === "remembered-account") && Platform.OS !== "web")
          setPhase({ kind: "account", autoReconnect: mode === "remembered-account" });
        else if (target) void connect(target);
        else setPhase({ kind: "connect" });
      })
      .catch(() => setPhase({ kind: "connect" }));
  }, []);
  const chooseAccount = () => {
    if (Platform.OS === "web") void Linking.openURL("https://codeshell.site/app?target=choose");
    else setPhase({ kind: "account" });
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
      <StatusBar style="light" />
      {phase.kind === "remote" ? (
        <RemoteScreen
          key={phase.target.origin}
          target={phase.target}
          onConnectionChange={setCurrentComputer}
          onSwitchHost={(current) => {
            if (!current) {
              setPhase({ kind: "account" });
              return;
            }
            setPicker(current);
          }}
          onDisconnect={() => {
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
      ) : phase.kind === "demo" ? (
        <DemoScreen onExit={() => setPhase({ kind: "connect" })} />
      ) : phase.kind === "cloud" ? (
        <SafeAreaView style={ui.screen}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="切换工作区"
            style={[ui.ghostButton, { alignSelf: "flex-end" }]}
            onPress={() => setPicker({ release: async () => true })}
          >
            <Text style={ui.ghostText}>切换工作区</Text>
          </Pressable>
          <AccountScreen cloud onBack={() => setPhase({ kind: "connect" })} />
        </SafeAreaView>
      ) : phase.kind === "account" ? (
        <AccountScreen
          onCloud={openCloud}
          autoReconnect={phase.autoReconnect}
          onBack={() => setPhase({ kind: "connect" })}
          onConnect={connect}
        />
      ) : phase.kind === "connect" ? (
        <ConnectScreen
          onConnect={connect}
          onAccount={chooseAccount}
          lastOrigin={lastOrigin}
          onDemo={() => setPhase({ kind: "demo" })}
          initialError={phase.error}
        />
      ) : (
        <View style={[ui.screen, { alignItems: "center", justifyContent: "center" }]}>
          <ActivityIndicator color={colors.muted} />
        </View>
      )}
      {picker && (
        <Modal visible animationType="slide" onRequestClose={closePicker}>
          <SafeAreaProvider>
            {picker.addComputer ? (
              <ConnectScreen
                lastOrigin={lastOrigin}
                onBack={() => setPicker({ ...picker, addComputer: false })}
                onAccount={() => setPicker({ ...picker, addComputer: false })}
                onConnect={selectDirect}
              />
            ) : (
              <AccountScreen
                directory={
                  <>
                    <DirectComputers
                      current={current}
                      onCurrent={returnToComputer}
                      lastOrigin={lastOrigin}
                      onConnect={selectDirect}
                    />
                    <Pressable
                      accessibilityRole="button"
                      style={ui.ghostButton}
                      onPress={() => setPicker({ ...picker, addComputer: true })}
                    >
                      <Text style={ui.ghostText}>添加电脑</Text>
                    </Pressable>
                  </>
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
