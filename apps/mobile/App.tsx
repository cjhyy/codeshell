import { useEffect, useState } from "react";
import { ActivityIndicator, Linking, Platform, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ConnectScreen } from "./src/ConnectScreen";
import { AccountScreen } from "./src/AccountScreen";
import { RemoteScreen } from "./src/RemoteScreen";
import { forgetLastHost, installHostPlatform, loadLastHost } from "./src/platform";
import type { HostTarget } from "./src/host-target";
import { colors, ui } from "./src/theme";

type Phase =
  | { kind: "booting" | "account" }
  | { kind: "connect"; error?: string }
  | { kind: "remote"; target: HostTarget };

export default function App() {
  const [phase, setPhase] = useState<Phase>({ kind: "booting" });
  const [lastOrigin, setLastOrigin] = useState<string>();
  const connect = async (target: HostTarget) => {
    setPhase({ kind: "booting" });
    try {
      await installHostPlatform(target);
      await AsyncStorage.setItem("app.lastConnection", target.relay ? "account" : "direct");
      if (!target.relay) setLastOrigin(target.origin);
      setPhase({ kind: "remote", target: { origin: target.origin, relay: target.relay } });
    } catch (error) {
      setPhase({
        kind: "connect",
        error: error instanceof Error ? error.message : "无法连接电脑。",
      });
    }
  };
  useEffect(() => {
    void Promise.all([loadLastHost(), AsyncStorage.getItem("app.lastConnection")])
      .then(([origin, mode]) => {
        setLastOrigin(origin ?? undefined);
        if (mode === "account" && Platform.OS !== "web") setPhase({ kind: "account" });
        else if (origin) void connect({ origin });
        else setPhase({ kind: "connect" });
      })
      .catch(() => setPhase({ kind: "connect" }));
  }, []);
  const chooseAccount = () => {
    if (Platform.OS === "web") void Linking.openURL("https://codeshell.site/app?target=choose");
    else setPhase({ kind: "account" });
  };
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {phase.kind === "remote" ? (
        <RemoteScreen
          key={phase.target.origin}
          target={phase.target}
          onSwitchHost={() => setPhase({ kind: phase.target.relay ? "account" : "connect" })}
          onDisconnect={() => {
            if (phase.target.relay) {
              setPhase({ kind: "account" });
              return;
            }
            void forgetLastHost().then(
              () => {
                setLastOrigin(undefined);
                setPhase({ kind: "connect" });
              },
              () => setPhase({ kind: "connect", error: "未能清除本机的上次连接记录。" }),
            );
          }}
        />
      ) : phase.kind === "account" ? (
        <AccountScreen
          onBack={() => setPhase({ kind: "connect" })}
          lastOrigin={lastOrigin}
          onReconnect={() => lastOrigin && void connect({ origin: lastOrigin })}
          onConnect={connect}
        />
      ) : phase.kind === "connect" ? (
        <ConnectScreen
          onConnect={connect}
          onAccount={chooseAccount}
          lastOrigin={lastOrigin}
          initialError={phase.error}
        />
      ) : (
        <View style={[ui.screen, { alignItems: "center", justifyContent: "center" }]}>
          <ActivityIndicator color={colors.muted} />
        </View>
      )}
    </SafeAreaProvider>
  );
}
