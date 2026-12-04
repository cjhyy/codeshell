import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { fetch as nativeFetch } from "expo/fetch";
import { colors, ui } from "./theme";

/** Probe the same Host before its WebSocket handshake, which hides HTTP errors. */
export function HostAccessScreen({
  origin,
  onReady,
  onBack,
}: {
  origin: string;
  onReady: () => void;
  onBack: () => void;
}) {
  const [status, setStatus] = useState<"checking" | "passcode" | "failed">("checking");
  const [message, setMessage] = useState("");
  const [passcode, setPasscode] = useState("");
  const pending = useRef<AbortController | undefined>(undefined);
  const publicHost = origin.startsWith("https://");

  const check = useCallback(
    async (code?: string) => {
      if (pending.current || (code !== undefined && !publicHost)) return;
      const request = new AbortController();
      pending.current = request;
      const timer = setTimeout(() => request.abort(), 10000);
      setStatus("checking");
      setPasscode("");
      setMessage("");
      try {
        // Expo's native fetch honors redirect:error and shares the HTTP-only
        // cookie jar with React Native WebSocket. The pairing token never goes here.
        const response = await nativeFetch(origin + "/health", {
          credentials: "include",
          redirect: "error",
          signal: request.signal,
          headers:
            code === undefined
              ? { Accept: "application/json" }
              : { Accept: "application/json", "X-Access-Passcode": code },
        });
        if (pending.current !== request) return;
        if (response.status === 401 && publicHost) {
          const gate = response.headers.get("X-CodeShell-Access");
          // Older Desktop versions return the same challenge body without the marker.
          const challenged =
            gate === "denied" || (!gate && (await response.text()) === "访问口令无效或缺失");
          if (pending.current !== request) return;
          if (challenged) {
            setStatus("passcode");
            setMessage(code === undefined ? "" : "口令未通过，请核对电脑端设置的访问口令。");
            return;
          }
        }
        if (!response.ok) {
          setStatus("failed");
          setMessage(
            `电脑入口返回 HTTP ${response.status}。请确认桌面端「手机遥控」已开启，并使用当前配对码。`,
          );
          return;
        }
        const result = await response.json();
        if (pending.current !== request) return;
        if (result?.ok !== true) throw new Error("Unexpected Host response");
        onReady();
      } catch {
        if (pending.current !== request) return;
        setStatus("failed");
        setMessage(
          publicHost
            ? "无法访问这个公网地址。请确认电脑上的隧道已连接，用当前二维码重试；也可以切换手机网络。"
            : "手机无法访问电脑。请允许 CodeShell 访问本地网络，并确认两台设备所在的 Wi-Fi 允许设备互访。",
        );
      } finally {
        clearTimeout(timer);
        if (pending.current === request) pending.current = undefined;
      }
    },
    [origin, publicHost, onReady],
  );

  useEffect(() => {
    void check();
    return () => {
      const request = pending.current;
      pending.current = undefined;
      request?.abort();
    };
  }, [check]);

  return (
    <SafeAreaView style={ui.screen}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24, gap: 14 }}
        >
          <Text style={ui.title}>
            {status === "passcode"
              ? "输入电脑访问口令"
              : status === "failed"
                ? "连接未成功"
                : "正在连接电脑…"}
          </Text>
          <Text selectable style={ui.muted}>
            {origin}
          </Text>
          {status === "checking" && <ActivityIndicator color={colors.accent} />}
          {status === "passcode" && (
            <>
              <Text style={ui.text}>使用电脑端「手机遥控」设置的访问口令。</Text>
              <TextInput
                accessibilityLabel="电脑访问口令"
                style={ui.input}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={256}
                value={passcode}
                onChangeText={setPasscode}
                onSubmitEditing={() => {
                  if (passcode) void check(passcode);
                }}
              />
              <Pressable
                accessibilityRole="button"
                style={ui.button}
                disabled={!passcode}
                onPress={() => void check(passcode)}
              >
                <Text style={ui.buttonText}>验证并连接</Text>
              </Pressable>
            </>
          )}
          {!!message && (
            <Text accessibilityLiveRegion="polite" style={ui.text}>
              {message}
            </Text>
          )}
          {status === "failed" && (
            <Pressable accessibilityRole="button" style={ui.button} onPress={() => void check()}>
              <Text style={ui.buttonText}>重试</Text>
            </Pressable>
          )}
          <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={onBack}>
            <Text style={ui.ghostText}>返回配对</Text>
          </Pressable>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
