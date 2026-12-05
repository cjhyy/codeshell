import { PhoneLanguageProvider, usePhoneLanguage } from "./src/phone-language";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ConnectScreen } from "./src/ConnectScreen";
import { DemoScreen, RemoteScreen } from "./src/RemoteScreen";
import { forgetLastHost, installHostPlatform, loadLastHost } from "./src/platform";
import type { HostTarget } from "./src/host-target";
import { colors, ui } from "./src/theme";

type Phase =
  | { kind: "booting" }
  | { kind: "demo" }
  | { kind: "connect"; error?: string }
  | { kind: "remote"; origin: string; mount: number };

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

  const connect = async (target: HostTarget) => {
    setPhase({ kind: "booting" });
    try {
      // The shared client reads credentials synchronously; hydrate first.
      await installHostPlatform(target);
      setPhase({ kind: "remote", origin: target.origin, mount: Date.now() });
    } catch (error) {
      setPhase({ kind: "connect", error: error instanceof Error ? error.message : String(error) });
    }
  };

  useEffect(() => {
    loadLastHost()
      .then((origin) => (origin ? connect({ origin }) : setPhase({ kind: "connect" })))
      .catch(() => setPhase({ kind: "connect" }));
  }, []);

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {phase.kind === "booting" ? (
        <View style={[ui.screen, { alignItems: "center", justifyContent: "center" }]}>
          <ActivityIndicator color={colors.muted} />
        </View>
      ) : phase.kind === "connect" ? (
        <ConnectScreen
          initialError={phase.error}
          onConnect={connect}
          onDemo={() => setPhase({ kind: "demo" })}
        />
      ) : phase.kind === "demo" ? (
        <DemoScreen onExit={() => setPhase({ kind: "connect" })} />
      ) : (
        <RemoteScreen
          // A new Host or a fresh pairing grant remounts the whole client state.
          key={`${phase.origin}#${phase.mount}`}
          origin={phase.origin}
          onDisconnect={() => {
            setPhase({ kind: "booting" });
            void forgetLastHost().then(
              () => setPhase({ kind: "connect" }),
              () => setPhase({ kind: "connect", error: t("forgetFailed") }),
            );
          }}
        />
      )}
    </SafeAreaProvider>
  );
}
