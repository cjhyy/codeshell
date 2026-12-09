import { usePhoneLanguage } from "./phone-language";
import { useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { CcCliKind, RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { PhoneApp } from "./demo-app";
import { cliCreateProblem, cliKindNames } from "./cli-room-create";
import { codexPermissions, permissions } from "./SessionChatControls";
import { colors, ui } from "./theme";

const cliKinds = (Object.keys(cliKindNames) as CcCliKind[]).map((id) => ({
  id,
  name: cliKindNames[id],
}));

export function CliSessionBrowser({
  app,
  onBrowse,
}: {
  app: PhoneApp;
  onBrowse: (visible: boolean) => void;
}) {
  const { t } = usePhoneLanguage();
  const [visible, setVisible] = useState(false);
  const [composing, setComposing] = useState(false);
  const [mode, setMode] = useState<RemoteApp["permissionMode"] | "desktop">("desktop");
  const close = () => {
    setVisible(false);
    setComposing(false);
    onBrowse(false);
  };
  const project = app.projects?.find((item) => item.path === app.activeProjectCwd);
  const creating = app.ccRoomCreating;
  const opening = (!!app.ccModeRequest && !app.ccModeRequest.switching) || !!creating;
  const online = app.status === "online";
  if (!app.openCcSession) return null;
  const createProblem = cliCreateProblem(t, {
    online,
    supported: !!app.ccRoomCreateSupported && !!app.createCcRoom,
    projectPath: project?.path,
    probe: app.ccProbe,
  });
  return (
    <View style={styles.entry}>
      <Pressable
        accessibilityRole="button"
        style={ui.ghostButton}
        disabled={!online || opening}
        onPress={() => {
          onBrowse(true);
          setVisible(true);
        }}
      >
        <Text style={ui.ghostText}>{t("olderCliSessions")}</Text>
      </Pressable>
      {creating && (
        <View style={styles.row} accessibilityLiveRegion="polite">
          <ActivityIndicator color={colors.muted} />
          <Text style={ui.muted}>{t("startingCli", { name: cliKindNames[creating.kind] })}</Text>
        </View>
      )}
      <Modal transparent visible={visible} animationType="slide" onRequestClose={close}>
        <View style={styles.backdrop}>
          <View style={styles.sheet} accessibilityViewIsModal>
            <View style={styles.header}>
              <Text style={ui.title}>{t("externalSession")}</Text>
              <View style={styles.row}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: composing }}
                  style={composing ? ui.button : ui.ghostButton}
                  onPress={() => setComposing((value) => !value)}
                >
                  <Text style={composing ? ui.buttonText : ui.ghostText}>{t("newCliSession")}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
                  <Text style={ui.ghostText}>{t("close")}</Text>
                </Pressable>
              </View>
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
            {composing && (
              <CliCreateForm
                kind={app.ccCliKind ?? "claude-code"}
                mode={mode}
                setMode={setMode}
                createProblem={createProblem}
                opening={opening}
                creating={!!creating}
                onSubmit={() => {
                  if (createProblem || opening || !project) return;
                  app.createCcRoom?.(
                    project.path,
                    app.ccCliKind ?? "claude-code",
                    mode === "desktop" ? undefined : mode,
                  );
                  close();
                }}
              />
            )}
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
                    close();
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

export function CliCreateForm({
  kind,
  mode,
  setMode,
  createProblem,
  opening,
  creating,
  onSubmit,
}: {
  kind: CcCliKind;
  mode: RemoteApp["permissionMode"] | "desktop";
  setMode: (mode: RemoteApp["permissionMode"] | "desktop") => void;
  createProblem?: string;
  opening: boolean;
  creating: boolean;
  onSubmit: () => void;
}) {
  const { t } = usePhoneLanguage();
  const modeOptions =
    kind === "codex"
      ? permissions.map((entry, index) => ({ ...entry, label: codexPermissions[index]! }))
      : permissions;

  return (
    <View style={styles.create}>
      <Text style={ui.muted}>{t("permissionMode")}</Text>
      <View style={[styles.row, styles.wrap]}>
        {[{ value: "desktop", label: "followDesktop" } as const, ...modeOptions].map(
          ({ value, label }) => (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityState={{ checked: value === mode }}
              style={value === mode ? ui.button : ui.ghostButton}
              onPress={() => setMode(value)}
            >
              <Text style={value === mode ? ui.buttonText : ui.ghostText}>{t(label)}</Text>
            </Pressable>
          ),
        )}
      </View>
      {mode === "bypassPermissions" && <Text style={ui.muted}>{t("cliCreateBypassNote")}</Text>}
      {createProblem ? (
        <Text style={ui.muted} accessibilityLiveRegion="polite">
          {createProblem}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        style={[ui.button, (!!createProblem || opening) && { opacity: 0.5 }]}
        disabled={!!createProblem || opening}
        onPress={onSubmit}
      >
        <Text style={ui.buttonText}>
          {creating ? t("startingCli", { name: cliKindNames[kind] }) : t("createCliSession")}
        </Text>
      </Pressable>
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
  wrap: { flexWrap: "wrap" },
  create: {
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  session: {
    paddingVertical: 12,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
});
