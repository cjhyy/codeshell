import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  Text,
  View,
  KeyboardAvoidingView,
  Platform,
  Alert,
  Pressable,
  ScrollView,
} from "react-native";
import type { TerminalControls } from "@codeshell/account-ui/RemoteTerminal";
import Feather from "@expo/vector-icons/Feather";
import { colors, ui } from "./theme";
import type { MobileProjectMeta } from "@cjhyy/code-shell-core";
import type {
  RemoteTerminalChannel,
  TerminalClientEvent,
} from "@codeshell/web/hooks/remoteTerminalChannel";
import TerminalSurface, { type TerminalSurfaceHandle } from "./TerminalSurface";

export function NativeTerminal({
  channel,
  project,
  online,
}: {
  channel: RemoteTerminalChannel;
  project?: MobileProjectMeta;
  online: boolean;
}) {
  const surface = useRef<TerminalSurfaceHandle>(null);
  const [inventory, showList] = useState(false);
  const [controls, setControls] = useState<TerminalControls>();
  const latest = useRef(controls);
  latest.current = controls;
  const onControls = useCallback(async (state: TerminalControls) => {
    if (live.current) setControls(state);
  }, []);
  const current = controls?.terminals.find((t) => t.id === controls.selected);
  const canOpen = !!(online && controls?.enabled && !controls.opening);
  const stop = () => {
    if (!current) return;
    const id = current.id,
      epoch = generation.current;
    Alert.alert("结束终端？", current.title + " 在电脑上也会关闭。", [
      { text: "取消", style: "cancel" },
      {
        text: "结束",
        style: "destructive",
        onPress: () => {
          if (
            live.current &&
            channel.online &&
            generation.current === epoch &&
            latest.current?.selected === id
          )
            channel.send({ type: "terminal.kill", terminalId: id });
        },
      },
    ]);
  };
  const generation = useRef(0);
  const [socketGeneration, setSocketGeneration] = useState(0);
  const live = useRef(false);
  const attached = useRef(new Set<string>());
  const requests = useRef(new Set<string>());
  useLayoutEffect(() => {
    live.current = true;
    const off = channel.subscribe((event) => {
      if (event.type === "terminal.opened" && requests.current.delete(event.requestId)) {
        attached.current.add(event.terminal.id);
      }
      if (event.type === "terminal.error" && event.requestId)
        requests.current.delete(event.requestId);
      if (event.type === "terminal.exit") attached.current.delete(event.terminalId);
      surface.current?.receive?.(JSON.stringify(event));
    });
    const reconnect = channel.onReconnect(() => {
      requests.current.clear();
      attached.current.clear();
      setSocketGeneration(++generation.current);
    });
    return () => {
      live.current = false;
      reconnect();
      off();
      for (const id of attached.current) channel.send({ type: "terminal.detach", terminalId: id });
      attached.current.clear();
      // An open may already be in flight when the sheet closes. Release its viewer on acknowledgement.
      const pending = new Set(requests.current);
      if (pending.size) {
        const unsubscribe = channel.subscribe((event) => {
          if (event.type === "terminal.opened" && pending.delete(event.requestId)) {
            channel.send({ type: "terminal.detach", terminalId: event.terminal.id });
          } else if (event.type === "terminal.error" && event.requestId)
            pending.delete(event.requestId);
          if (!pending.size) {
            clearTimeout(timer);
            unsubscribe();
          }
        });
        const timer = setTimeout(unsubscribe, 15000);
      }
      requests.current.clear();
    };
  }, [channel]);
  const send = useCallback(
    async (event: TerminalClientEvent, revision: number) => {
      if (
        !live.current ||
        revision !== generation.current ||
        !channel.online ||
        !event.type.startsWith("terminal.")
      )
        return;
      if (event.type === "terminal.open") requests.current.add(event.requestId);
      if (event.type === "terminal.detach") attached.current.delete(event.terminalId);
      if (!channel.send(event) && event.type === "terminal.open") {
        requests.current.delete(event.requestId);
        surface.current?.receive?.(
          JSON.stringify({
            type: "terminal.error",
            requestId: event.requestId,
            code: "failed",
            message: "连接已断开，请重连后再试。",
          }),
        );
      }
    },
    [channel],
  );
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1 }}
    >
      <View style={{ flexDirection: "row", padding: 10, gap: 8, alignItems: "center" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="选择终端"
          accessibilityState={{ expanded: inventory, disabled: !canOpen }}
          disabled={!canOpen}
          style={[ui.ghostButton, { flex: 1, flexDirection: "row", gap: 6, alignItems: "center" }]}
          onPress={() => {
            showList(!inventory);
            channel.send({ type: "terminal.list" });
          }}
        >
          <Feather name="terminal" size={16} color={colors.text} />
          <Text style={[ui.text, { flex: 1 }]} numberOfLines={1}>
            {controls?.opening
              ? "正在连接…"
              : (current?.title ?? (controls?.ended ? "终端已结束" : "选择终端"))}
          </Text>
          <Feather name="chevron-down" size={15} color={colors.muted} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={!canOpen}
          style={[ui.ghostButton, !canOpen && { opacity: 0.5 }]}
          onPress={() => {
            showList(false);
            surface.current?.open?.();
          }}
        >
          <Text style={ui.text}>新建</Text>
        </Pressable>
        {current && !controls?.ended && (
          <Pressable
            disabled={!canOpen}
            accessibilityRole="button"
            style={ui.ghostButton}
            onPress={stop}
          >
            <Text style={ui.text}>结束</Text>
          </Pressable>
        )}
      </View>
      {inventory && online && (
        <ScrollView
          style={{ maxHeight: 188, flexGrow: 0 }}
          contentContainerStyle={{ paddingHorizontal: 12, gap: 4 }}
        >
          {controls?.terminals.length ? (
            controls.terminals.map((t) => (
              <Pressable
                key={t.id}
                style={{ paddingVertical: 9 }}
                accessibilityRole="button"
                disabled={!canOpen}
                onPress={() => {
                  showList(false);
                  surface.current?.open?.(t.id);
                }}
              >
                <Text style={ui.text}>{t.title}</Text>
                <Text style={ui.muted}>
                  {t.origin === "remote" ? "远程创建" : "桌面创建"} · {t.pid}
                </Text>
              </Pressable>
            ))
          ) : (
            <Text style={ui.muted}>当前没有运行中的终端</Text>
          )}
        </ScrollView>
      )}
      {online && (controls?.enabled === false || controls?.message) && (
        <Text style={[ui.muted, { paddingHorizontal: 12 }]}>
          {controls.enabled === false
            ? "请在电脑「设置 → 手机遥控」中开启「允许远程终端」。"
            : controls.message}
        </Text>
      )}
      {!online && (
        <Text style={[ui.muted, { padding: 12 }]} accessibilityRole="alert">
          与电脑的连接已断开，重连后会重新接入终端。
        </Text>
      )}
      <View style={{ flex: 1 }} pointerEvents={online ? "auto" : "none"}>
        <TerminalSurface
          ref={surface}
          online={online}
          generation={socketGeneration}
          project={project}
          send={send}
          onControls={onControls}
          dom={{
            useExpoDOMWebView: false,
            style: { flex: 1, backgroundColor: colors.bg },
            scrollEnabled: false,
          }}
        />
      </View>
    </KeyboardAvoidingView>
  );
}
