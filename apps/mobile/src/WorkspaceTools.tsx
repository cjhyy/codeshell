import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { colors, ui } from "./theme";
import { Row } from "./HostHome";
import type { WorkbenchApi } from "./workbench-api";

type CatalogEntry = {
  name: string;
  displayName?: string;
  description?: string;
  sourceLabel?: string;
  enabled?: boolean;
};
export function Catalog({
  api,
  kind,
  cwd,
}: {
  api: WorkbenchApi;
  kind: "skills" | "plugins";
  cwd?: string;
}) {
  const [rows, setRows] = useState<CatalogEntry[]>(),
    [error, setError] = useState(""),
    [attempt, retry] = useState(0),
    [selected, select] = useState<string>(),
    [body, setBody] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    setRows(undefined);
    setError("");
    setBody("");
    const path = kind === "skills" ? "/api/v1/skills" : "/api/v1/mobile-workbench/plugins";
    void (async () => {
      if (selected && kind === "skills") {
        const data = await api.read<{ content: string }>(
          path + "/detail?name=" + encodeURIComponent(selected),
          cwd,
          abort.signal,
        );
        if (!abort.signal.aborted) setBody(data.content);
      }
      const data = await api.read<Record<string, CatalogEntry[]>>(path, cwd, abort.signal);
      if (!abort.signal.aborted) setRows(data[kind]);
    })().catch((e) => {
      if (!abort.signal.aborted) setError(e.message);
    });
    return () => abort.abort();
  }, [api, kind, cwd, attempt, selected]);
  return (
    <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
      {selected && <Row title="返回列表" onPress={() => select(undefined)} />}
      {error ? (
        <Row title={error} detail="点按重试" onPress={() => retry((n) => n + 1)} />
      ) : !rows ? (
        <ActivityIndicator />
      ) : selected ? (
        <>
          <Text style={ui.title}>{selected}</Text>
          <Text selectable style={ui.text}>
            {kind === "skills" ? body : rows.find((x) => x.name === selected)?.sourceLabel}
          </Text>
        </>
      ) : rows.length ? (
        rows.map((r, i) => (
          <Row
            key={r.name + i}
            title={r.displayName || r.name}
            detail={r.description || r.sourceLabel}
            onPress={() => select(r.name)}
          />
        ))
      ) : (
        <Text style={ui.muted}>当前工作区没有已安装的{kind === "skills" ? " Skill" : "插件"}</Text>
      )}
    </ScrollView>
  );
}
type Activity = { id: string; title: string; panels: string[] };
export function Mimi({
  api,
  onOpen,
  visible,
  online,
}: {
  online: boolean;
  api: WorkbenchApi;
  onOpen: (id: string) => void;
  visible: boolean;
}) {
  const [items, setItems] = useState<Activity[]>(),
    [notice, setNotice] = useState(""),
    [draft, edit] = useState(""),
    [busy, setBusy] = useState(false),
    [messages, setMessages] = useState<Array<{ role: string; text: string }>>([]);
  const sending = useRef(false),
    scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const wide = useWindowDimensions().width >= 760;
  useEffect(() => {
    if (!visible) return;
    const abort = new AbortController();
    let pending = false;
    async function refresh() {
      if (pending) return;
      pending = true;
      try {
        const value = await api.read<{ sessions: Activity[] }>(
          "/api/v1/mobile-workbench/activity",
          undefined,
          abort.signal,
        );
        if (!abort.signal.aborted) {
          setItems(value.sessions);
          setNotice("");
        }
      } catch (e) {
        if (!abort.signal.aborted) setNotice(e instanceof Error ? e.message : "无法读取活动面板");
      } finally {
        pending = false;
      }
    }
    void refresh();
    const timer = setInterval(refresh, 10000);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [api, visible]);
  const send = async () => {
    const message = draft.trim();
    if (!message || sending.current) return;
    sending.current = true;
    setBusy(true);
    edit("");
    setMessages((rows) => [...rows, { role: "你", text: message }]);
    try {
      const reply = await api.chat(message);
      setMessages((rows) => [
        ...rows,
        { role: "Mimi", text: reply.text || (reply.queued ? "已加入当前对话。" : "本轮已结束。") },
      ]);
    } catch (e) {
      setMessages((rows) => [
        ...rows,
        { role: "发送状态", text: e instanceof Error ? e.message : "发送失败" },
      ]);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1, flexDirection: wide ? "row" : "column" }}
    >
      <View
        style={{ padding: 14, gap: 8, ...(wide ? { width: 290 } : { maxHeight: "35%" as const }) }}
      >
        <Text style={ui.title}>有活动面板的会话</Text>
        <ScrollView>
          {notice ? (
            <Text style={ui.muted}>{notice}</Text>
          ) : items ? (
            items.length ? (
              items.map((s) => (
                <Row
                  key={s.id}
                  icon="layers"
                  title={s.title || "未命名会话"}
                  detail={s.panels.join(" · ")}
                  onPress={() => onOpen(s.id)}
                />
              ))
            ) : (
              <Text style={ui.muted}>当前没有打开面板的会话</Text>
            )
          ) : (
            <ActivityIndicator />
          )}
        </ScrollView>
      </View>
      <View style={{ flex: 1, padding: 14, gap: 8 }}>
        <Text style={ui.title}>Mimi Chat</Text>
        <ScrollView
          ref={scroll}
          onContentSizeChange={() => scroll.current?.scrollToEnd()}
          contentContainerStyle={{ gap: 12 }}
        >
          {messages.map((m, i) => (
            <View key={i}>
              <Text style={ui.muted}>{m.role}</Text>
              <Text selectable style={ui.text}>
                {m.text}
              </Text>
            </View>
          ))}
        </ScrollView>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <TextInput
            style={[ui.input, { flex: 1 }]}
            accessibilityLabel="给 Mimi 发消息"
            placeholder="给 Mimi 发消息"
            placeholderTextColor={colors.muted}
            value={draft}
            maxLength={8000}
            onChangeText={edit}
          />
          <Pressable disabled={!online || busy || !draft.trim()} style={ui.button} onPress={send}>
            <Text style={ui.buttonText}>{busy ? "等待回复" : "发送"}</Text>
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}
