import { usePhoneLanguage } from "./phone-language";
import { useState } from "react";
import { FlatList, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { CcCliKind } from "@codeshell/web/hooks/useRemoteApp";
import type { PhoneApp } from "./demo-app";
import { colors, ui } from "./theme";

const cliKinds: { id: CcCliKind; name: string }[] = [
  { id: "claude-code", name: "Claude Code" },
  { id: "codex", name: "Codex" },
];

export function CliSessionBrowser({ app, onBrowse }: { app: PhoneApp; onBrowse?: () => void }) {
  const { t } = usePhoneLanguage();
  const [visible, setVisible] = useState(false);
  const project = app.projects?.find((item) => item.path === app.activeProjectCwd);
  const opening = !!app.ccModeRequest && !app.ccModeRequest.switching;
  const online = app.status === "online";
  if (!app.openCcSession) return null;

  return (
    <View style={styles.entry}>
      <Pressable
        accessibilityRole="button"
        style={ui.ghostButton}
        disabled={!online || opening}
        onPress={() => {
          onBrowse?.();
          setVisible(true);
        }}
      >
        <Text style={ui.ghostText}>{t("cliSessions")}</Text>
      </Pressable>
      {opening ? (
        <View style={styles.row}>
          <Text accessibilityLiveRegion="polite" style={ui.muted}>
            {t("openingExternalSession")}
          </Text>
          <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={app.leaveRoom}>
            <Text style={ui.ghostText}>{t("cancelOpening")}</Text>
          </Pressable>
        </View>
      ) : null}
      <Modal
        transparent
        visible={visible}
        animationType="slide"
        onRequestClose={() => setVisible(false)}
      >
        <View style={styles.backdrop}>
          <View style={styles.sheet} accessibilityViewIsModal>
            <View style={styles.header}>
              <Text style={ui.title}>{t("externalSession")}</Text>
              <Pressable
                accessibilityRole="button"
                style={ui.ghostButton}
                onPress={() => setVisible(false)}
              >
                <Text style={ui.ghostText}>{t("close")}</Text>
              </Pressable>
            </View>
            <View style={styles.row}>
              {cliKinds.map(({ id, name }) => (
                <Pressable
                  key={id}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: id === app.ccCliKind }}
                  disabled={!online}
                  style={id === app.ccCliKind ? ui.button : ui.ghostButton}
                  onPress={() => app.setCcCliKind?.(id)}
                >
                  <Text style={id === app.ccCliKind ? ui.buttonText : ui.ghostText}>{name}</Text>
                </Pressable>
              ))}
            </View>
            <Text style={ui.muted}>{t("project")}</Text>
            <ScrollView horizontal style={styles.projects} contentContainerStyle={styles.row}>
              {app.projects?.map((item) => (
                <Pressable
                  key={item.id ?? item.path}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: item.path === project?.path }}
                  disabled={!online}
                  style={item.path === project?.path ? ui.button : ui.ghostButton}
                  onPress={() => app.selectProject?.(item.id ?? item.path)}
                >
                  <Text style={item.path === project?.path ? ui.buttonText : ui.ghostText}>
                    {item.name}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
            <FlatList
              data={online && project && !app.loading.ccSessions ? (app.ccSessions ?? []) : []}
              keyExtractor={(item) => item.sessionId}
              ListEmptyComponent={
                <Text style={ui.muted} accessibilityLiveRegion="polite">
                  {!online
                    ? t("reconnectExternalSessions")
                    : !project
                      ? app.projects?.length
                        ? t("selectProject")
                        : t("noProjects")
                      : app.loading.ccSessions || !app.ccProbe
                        ? t("loadingExternalSessions")
                        : !app.ccProbe.available
                          ? app.ccProbe.reason || t("runtimeUnavailable")
                          : t("noProjectHistory")}
                </Text>
              }
              ListFooterComponent={
                online &&
                project &&
                (app.ccSessionsTotal ?? 0) > (app.ccSessions?.length ?? 0) &&
                !app.loading.ccSessions ? (
                  <Pressable
                    accessibilityRole="button"
                    style={ui.ghostButton}
                    onPress={app.loadAllCcSessions}
                  >
                    <Text style={ui.ghostText}>{t("allSessions")}</Text>
                  </Pressable>
                ) : undefined
              }
              renderItem={({ item }) => (
                <Pressable
                  accessibilityRole="button"
                  style={styles.session}
                  disabled={!online || opening}
                  onPress={() => {
                    if (!project || !online || opening) return;
                    app.openCcSession?.(
                      item.sessionId,
                      item.cwd ?? project.path,
                      "default",
                      app.ccCliKind,
                    );
                    setVisible(false);
                  }}
                >
                  <Text style={ui.text} numberOfLines={2}>
                    {item.firstMessage || item.sessionId}
                  </Text>
                  {!!item.lastModified && (
                    <Text style={ui.muted}>{new Date(item.lastModified).toLocaleString()}</Text>
                  )}
                </Pressable>
              )}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  entry: { gap: 6, paddingHorizontal: 12, paddingBottom: 12 },
  row: { ...ui.row, gap: 8 },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "#0008" },
  sheet: {
    padding: 16,
    paddingBottom: 28,
    height: "85%",
    gap: 12,
    backgroundColor: colors.panel,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  header: { ...ui.row, justifyContent: "space-between" },
  projects: { flexGrow: 0 },
  session: {
    paddingVertical: 12,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
});
