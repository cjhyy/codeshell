import { EdgeBack } from "./EdgeBack";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

interface Detail {
  name: string;
  content: string;
  revision: string;
  editable: boolean;
}

export function SkillInstructions({
  api,
  workspace,
  global = false,
  name,
  onClose,
  onSaved,
}: {
  api: WorkbenchApi;
  workspace: string;
  global?: boolean;
  name: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    const abort = new AbortController();
    setError("");
    api
      .read<Detail>(
        (global ? "/api/v1/configuration/global/skill?name=" : "/api/v1/skills/detail?name=") +
          encodeURIComponent(name),
        workspace,
        abort.signal,
      )
      .then((next) => {
        if (abort.signal.aborted) return;
        if (
          next.name !== name ||
          typeof next.content !== "string" ||
          (!global && typeof next.revision !== "string")
        )
          throw new Error("电脑返回的 Skill 说明无效。");
        setDetail(global ? { ...next, editable: false } : next);
        setDraft(next.content);
      })
      .catch((cause) => {
        if (!abort.signal.aborted) setError(cause instanceof Error ? cause.message : "读取失败。");
      });
    return () => {
      active.current = false;
      abort.abort();
    };
  }, [api, workspace, name, attempt, global]);

  async function save() {
    if (!detail?.editable || writing.current) return;
    setError("");
    writing.current = true;
    setSaving(true);
    try {
      await api.put(
        "/api/v1/skills/local",
        { name, content: draft, revision: detail.revision },
        workspace,
      );
      if (active.current) onSaved();
    } catch (cause) {
      if (active.current) setError(cause instanceof Error ? cause.message : "保存失败。");
    } finally {
      writing.current = false;
      if (active.current) setSaving(false);
    }
  }
  const dirty = detail?.editable && draft !== detail.content;
  const close = () => {
    if (writing.current) return;
    if (!dirty) return onClose();
    Alert.alert("放弃未保存的修改？", name, [
      { text: "继续编辑", style: "cancel" },
      { text: "放弃修改", style: "destructive", onPress: onClose },
    ]);
  };
  return (
    <Modal visible animationType="slide" onRequestClose={close}>
      <SafeAreaView style={ui.screen}>
        <KeyboardAvoidingView
          style={{ flex: 1, padding: 16, gap: 14 }}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <View style={[ui.row, { gap: 12 }]}>
            <Pressable
              accessibilityRole="button"
              disabled={saving}
              style={ui.ghostButton}
              onPress={close}
            >
              <Text style={ui.ghostText}>{dirty ? "取消编辑" : "关闭"}</Text>
            </Pressable>
            <Text style={[ui.title, { flex: 1 }]} numberOfLines={2}>
              {name}
            </Text>
            {detail?.editable && (
              <Pressable
                accessibilityRole="button"
                disabled={!dirty || saving}
                onPress={() => void save()}
                style={[ui.button, (!dirty || saving) && { opacity: 0.5 }]}
              >
                <Text style={ui.buttonText}>{saving ? "保存中" : "保存"}</Text>
              </Pressable>
            )}
          </View>
          {error && (
            <Text accessibilityRole="alert" style={{ color: colors.err }}>
              {error}
            </Text>
          )}
          {!detail ? (
            error ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => retry((n) => n + 1)}
                style={ui.ghostButton}
              >
                <Text style={ui.ghostText}>重试</Text>
              </Pressable>
            ) : (
              <ActivityIndicator color={colors.muted} />
            )
          ) : detail.editable ? (
            <TextInput
              accessibilityLabel="Skill 说明"
              multiline
              autoCapitalize="none"
              autoCorrect={false}
              editable={!saving}
              value={draft}
              onChangeText={setDraft}
              textAlignVertical="top"
              style={[ui.input, { flex: 1 }]}
            />
          ) : (
            <ScrollView>
              <Text selectable style={ui.text}>
                {detail.content}
              </Text>
            </ScrollView>
          )}
        </KeyboardAvoidingView>
        <EdgeBack onBack={close} />
      </SafeAreaView>
    </Modal>
  );
}
