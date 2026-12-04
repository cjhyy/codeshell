import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { ConnectScreen } from "./src/ConnectScreen";
import { HostAccessScreen } from "./src/HostAccessScreen";
import { RemoteScreen } from "./src/RemoteScreen";
import { forgetLastHost, installHostPlatform, loadLastHost } from "./src/platform";
import type { HostTarget } from "./src/host-target";
import { colors, ui } from "./src/theme";

type Phase =
  | { kind: "booting" }
  | { kind: "connect"; direct?: boolean; error?: string }
  | { kind: "access"; target: HostTarget }
  | { kind: "remote"; origin: string; mount: number };

export default function App() {
  const [lastOrigin, setLastOrigin] = useState<string>();
  const [phase, setPhase] = useState<Phase>({ kind: "booting" });

  const connect = (target: HostTarget) => setPhase({ kind: "access", target });
  const enterRemote = useCallback(async () => {
    if (phase.kind !== "access") return;
    const target = phase.target;
    setPhase({ kind: "booting" });
    try {
      // The shared client reads credentials synchronously; hydrate first.
      await installHostPlatform(target);
      setLastOrigin(target.origin);
      setPhase({ kind: "remote", origin: target.origin, mount: Date.now() });
    } catch (error) {
      setPhase({ kind: "connect", error: error instanceof Error ? error.message : String(error) });
    }
  }, [phase]);

  useEffect(() => {
    loadLastHost()
      .then((origin) => {
        setLastOrigin(origin ?? undefined);
        setPhase({ kind: "connect" });
      })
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
          lastOrigin={lastOrigin}
          initialDirect={phase.direct}
          initialError={phase.error}
          onConnect={connect}
        />
      ) : phase.kind === "access" ? (
        <HostAccessScreen
          origin={phase.target.origin}
          onReady={enterRemote}
          onBack={() => setPhase({ kind: "connect", direct: true })}
        />
      ) : (
        <RemoteScreen
          // A new Host or a fresh pairing grant remounts the whole client state.
          key={`${phase.origin}#${phase.mount}`}
          origin={phase.origin}
          onDisconnect={() => {
            setPhase({ kind: "booting" });
            void forgetLastHost().then(
              () => {
                setLastOrigin(undefined);
                setPhase({ kind: "connect" });
              },
              () =>
                setPhase({ kind: "connect", error: "暂时无法清除上次连接，可以重新选择电脑。" }),
            );
          }}
        />
      )}
    </SafeAreaProvider>
  );
}
