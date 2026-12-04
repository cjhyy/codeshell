import { useEffect, useRef, useState, type ComponentRef } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { randomUUID } from "expo-crypto";
import type { AccountWebClient } from "@codeshell/account-ui/account-api";
import { colors, ui } from "./theme";

type Provider = "openai" | "deepseek" | "openrouter";
type Catalog = {
  dialogs: { id: string; title: string }[];
  provider: Provider | null;
  model: string | null;
};
type Turn = { id: string; prompt: string; reply: string };
type Draft = { text: string; retry?: { turnId: string; after: number; text: string } };
const providerNames: Record<Provider, string> = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
};

function Action({
  label,
  onPress,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      hitSlop={5}
      style={{ paddingVertical: 8, opacity: disabled ? 0.45 : 1 }}
    >
      <Text style={{ color: colors.accent, fontSize: 15 }}>{label}</Text>
    </Pressable>
  );
}

export function CloudChatScreen({
  api,
  onComputers,
}: {
  api: AccountWebClient;
  onComputers: () => void;
}) {
  const [page, setPage] = useState<"chat" | "history" | "model">("chat");
  const [catalog, setCatalog] = useState<Catalog>();
  const [id, setId] = useState(() => randomUUID() as string);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  const [provider, setProvider] = useState<Provider>("openai");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const active = useRef<AbortController | undefined>(undefined);
  const drafts = useRef(new Map<string, Draft>());
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);

  const report = (cause: unknown) =>
    setError(cause instanceof Error ? cause.message : "连接失败，请重试。");
  const run = async (operation: (signal: AbortSignal) => Promise<void>) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      await operation(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted) report(cause);
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        setBusy(false);
      }
    }
  };
  async function reload(signal: AbortSignal) {
    const result = await api.request<Catalog>("/chat", "GET", undefined, signal);
    if (!signal.aborted) setCatalog(result);
  }
  useEffect(() => {
    void run(reload);
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [api]);

  function select(next: string, saved: boolean) {
    if (active.current) return;
    setId(next);
    setText(drafts.current.get(next)?.text ?? "");
    setTurns([]);
    setError("");
    setPage("chat");
    setUnreadable(saved);
    if (saved)
      void run(async (signal) => {
        const result = await api.request<{ turns: Turn[] }>(
          "/chat/dialogs/" + encodeURIComponent(next),
          "GET",
          undefined,
          signal,
        );
        if (!signal.aborted) {
          setTurns(result.turns);
          setUnreadable(false);
        }
      });
  }
  function changeText(value: string) {
    const draft = drafts.current.get(id);
    drafts.current.set(id, { text: value, retry: draft?.retry });
    setText(value);
  }
  function openModel() {
    setKey("");
    setModel(catalog?.model ?? "");
    setProvider(catalog?.provider ?? "openai");
    setError("");
    setPage("model");
  }
  function send() {
    if (!text.trim() || !catalog || unreadable || active.current) return;
    if (!catalog.model) {
      openModel();
      return;
    }
    const prior = drafts.current.get(id)?.retry;
    const turn =
      prior && prior.text === text && prior.after === turns.length
        ? prior
        : { turnId: randomUUID(), after: turns.length, text };
    drafts.current.set(id, { text, retry: turn });
    void run(async (signal) => {
      const result = await api.request<{ turns: Turn[] }>(
        "/chat/dialogs/" + encodeURIComponent(id),
        "POST",
        turn,
        signal,
      );
      if (signal.aborted) return;
      setTurns(result.turns);
      setText("");
      drafts.current.delete(id);
      await reload(signal);
    });
  }
  function saveModel() {
    void run(async (signal) => {
      const saved = await api.request<{ model: string; provider: Provider }>(
        "/chat/model",
        "PUT",
        { model: model.trim(), key: key.trim(), provider },
        signal,
      );
      if (!signal.aborted) {
        setKey("");
        setCatalog((old) => (old ? { ...old, ...saved } : old));
        setPage("chat");
      }
    });
  }
  return (
    <SafeAreaView style={ui.screen}>
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <View style={styles.header}>
          <Text style={[ui.title, { flex: 1 }]}>
            {page === "history" ? "云端会话" : page === "model" ? "云端模型" : "云端聊天"}
          </Text>
          {page === "chat" ? (
            <>
              <Action
                label="会话"
                disabled={busy}
                onPress={() => {
                  setError("");
                  setPage("history");
                  void run(reload);
                }}
              />
              <Action label="我的电脑" onPress={onComputers} />
            </>
          ) : (
            <Action
              label="返回聊天"
              disabled={busy}
              onPress={() => {
                setKey("");
                setError("");
                setPage("chat");
              }}
            />
          )}
        </View>
        {!!error && (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        )}
        {page === "history" ? (
          <ScrollView contentContainerStyle={styles.body}>
            <Action label="新建对话" disabled={busy} onPress={() => select(randomUUID(), false)} />
            {catalog?.dialogs.map((d) => (
              <Pressable
                accessibilityRole="button"
                key={d.id}
                disabled={busy}
                style={ui.ghostButton}
                onPress={() => select(d.id, true)}
              >
                <Text style={ui.text}>{d.title || "云端对话"}</Text>
              </Pressable>
            ))}
            {!busy && catalog?.dialogs.length === 0 && <Text style={ui.muted}>暂无云端会话</Text>}
          </ScrollView>
        ) : page === "model" ? (
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
            <Text style={ui.text}>模型服务</Text>
            <View style={styles.providers}>
              {(Object.keys(providerNames) as Provider[]).map((p) => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: provider === p }}
                  style={provider === p ? ui.button : ui.ghostButton}
                  key={p}
                  onPress={() => setProvider(p)}
                >
                  <Text style={ui.text}>{providerNames[p]}</Text>
                </Pressable>
              ))}
            </View>
            <TextInput
              style={ui.input}
              accessibilityLabel="模型名称"
              placeholder="模型名称"
              placeholderTextColor={colors.muted}
              value={model}
              onChangeText={setModel}
              maxLength={101}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <TextInput
              style={ui.input}
              accessibilityLabel="模型 API Key"
              placeholder="API Key"
              placeholderTextColor={colors.muted}
              value={key}
              onChangeText={setKey}
              maxLength={403}
              autoCorrect={false}
              autoCapitalize="none"
              secureTextEntry
            />
            <Text style={ui.muted}>保存到你的 CodeShell 云账号，供云端聊天调用这个模型。</Text>
            <Pressable
              accessibilityRole="button"
              disabled={busy || !key.trim() || !model.trim()}
              style={ui.button}
              onPress={saveModel}
            >
              <Text style={ui.buttonText}>保存模型</Text>
            </Pressable>
          </ScrollView>
        ) : (
          <>
            <ScrollView
              ref={scroll}
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.body}
              onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
            >
              {!turns.length && !busy && (
                <View style={{ flex: 1, justifyContent: "center", gap: 8 }}>
                  <Text style={ui.title}>{unreadable ? "未能读取这段会话" : "有什么想聊的？"}</Text>
                  {unreadable && <Action label="重新读取" onPress={() => select(id, true)} />}
                  {!catalog && <Action label="重新连接云端" onPress={() => void run(reload)} />}
                </View>
              )}
              {turns.map((t) => (
                <View key={t.id} style={{ gap: 10 }}>
                  <View style={styles.question}>
                    <Text selectable style={ui.text}>
                      {t.prompt}
                    </Text>
                  </View>
                  <Text selectable style={ui.text}>
                    {t.reply}
                  </Text>
                </View>
              ))}
              {busy && (
                <ActivityIndicator accessibilityLabel="正在请求云端" color={colors.accent} />
              )}
            </ScrollView>
            <View style={styles.composer}>
              <TextInput
                style={[ui.input, { minHeight: 48, maxHeight: 130 }]}
                editable={!busy}
                multiline
                accessibilityLabel="云端消息"
                placeholder="发送消息到云端…"
                placeholderTextColor={colors.muted}
                maxLength={4800}
                value={text}
                onChangeText={changeText}
              />
              <View style={[ui.row, { justifyContent: "space-between", gap: 12 }]}>
                <Action
                  label={catalog?.model || "设置模型"}
                  disabled={busy || !catalog}
                  onPress={openModel}
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={busy || !text.trim() || !catalog || unreadable}
                  style={[
                    ui.button,
                    { opacity: busy || !text.trim() || !catalog || unreadable ? 0.45 : 1 },
                  ]}
                  onPress={send}
                >
                  <Text style={ui.buttonText}>发送</Text>
                </Pressable>
              </View>
            </View>
          </>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  header: {
    paddingHorizontal: 18,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    flexDirection: "row",
    gap: 18,
    alignItems: "center",
  },
  body: { padding: 18, gap: 16, flexGrow: 1 },
  question: {
    alignSelf: "flex-end",
    backgroundColor: colors.userBubble,
    borderRadius: 12,
    padding: 12,
    maxWidth: "88%",
  },
  composer: {
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 4,
    gap: 5,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  providers: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  error: { color: colors.err, padding: 12 },
});
