import { usePhoneLanguage } from "./phone-language";
import { SettingsLoading } from "./SettingsLoading";
import { EdgeBack } from "./EdgeBack";
import { useEffect, useRef, useState } from "react";
import {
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
  const { t } = usePhoneLanguage();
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
          throw new Error(t("invalidSkillInstructions"));
        setDetail(global ? { ...next, editable: false } : next);
        setDraft(next.content);
      })
      .catch((cause) => {
        if (!abort.signal.aborted)
          setError(cause instanceof Error ? cause.message : t("couldNotLoad"));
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
      if (active.current) setError(cause instanceof Error ? cause.message : t("couldNotSave"));
    } finally {
      writing.current = false;
      if (active.current) setSaving(false);
    }
  }
  const dirty = detail?.editable && draft !== detail.content;
  const close = () => {
    if (writing.current) return;
    if (!dirty) return onClose();
    Alert.alert(t("discardUnsavedChanges"), name, [
      { text: t("keepEditing"), style: "cancel" },
      { text: t("discardChanges"), style: "destructive", onPress: onClose },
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
              <Text style={ui.ghostText}>{dirty ? t("cancelEditing") : t("close")}</Text>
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
                <Text style={ui.buttonText}>{saving ? t("savingChanges") : t("save")}</Text>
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
                <Text style={ui.ghostText}>{t("retry")}</Text>
              </Pressable>
            ) : (
              <SettingsLoading label={t("loadingSkillInstructions")} />
            )
          ) : detail.editable ? (
            <TextInput
              accessibilityLabel={t("skillInstructions")}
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
