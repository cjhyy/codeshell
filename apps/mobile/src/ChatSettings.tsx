import { usePhoneLanguage } from "./phone-language";
import { configuredEffort } from "./composer-options";
import { SettingsLoading } from "./SettingsLoading";
import Feather from "@expo/vector-icons/Feather";
import { useEffect } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { turnModelLabel } from "@cjhyy/code-shell-session-client";
import { Choice, ModelChoices } from "./ModelChoices";
import { modelOptions } from "./model-options";
import { useHostConfiguration } from "./host-configuration";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

/** "" keeps the session's own model; "native:<id>" picks a Desktop connection. */
export const NATIVE_PREFIX = "native:";

export function modelRoute(choice: string | undefined) {
  if (!choice) return {};
  return choice.startsWith(NATIVE_PREFIX)
    ? { nativeConnectionId: choice.slice(NATIVE_PREFIX.length) }
    : { modelKey: choice };
}

export function Section({
  title,
  action,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <View style={{ gap: 6 }}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionTitle}>{title}</Text>
        {action}
      </View>
      <View style={styles.group}>{children}</View>
    </View>
  );
}

export function SessionGoal({ app, sessionId }: { app: RemoteApp; sessionId: string }) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online" && !app.loading.sessionHistory;
  if (!app.chat.goal)
    return (
      <Text style={ui.muted}>
        {online
          ? app.composerCatalog?.goalInput
            ? t("chooseGoalHint")
            : t("noSessionGoal")
          : t("goalAfterStart")}
      </Text>
    );
  return (
    <Section title={t("goal")}>
      <View style={styles.choice}>
        <Text style={[ui.text, { flex: 1 }]} numberOfLines={4}>
          {app.chat.goal}
        </Text>
      </View>
      <View style={[styles.choice, { gap: 10 }]}>
        <Pressable
          accessibilityRole="button"
          style={ui.ghostButton}
          disabled={app.goalControlBusy || !online}
          onPress={() => app.extendGoal(sessionId)}
        >
          <Text style={ui.ghostText}>{t("continueForMoreTurns")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          style={ui.ghostButton}
          disabled={app.goalControlBusy || !online}
          onPress={() => app.clearGoal(sessionId)}
        >
          <Text style={[ui.ghostText, { color: colors.err }]}>{t("endGoal")}</Text>
        </Pressable>
      </View>
    </Section>
  );
}

export function ChatSettings({
  app,
  api,
  cwd,
  sessionId,
  model,
  onModel,
  draftLocked,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  cwd?: string;
  sessionId?: string;
  model: string;
  draftLocked: boolean;
  onModel: (choice: string, label: string) => void;
}) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online";
  const running = app.chat.run === "running" || app.chat.run === "waiting";
  const selection = app.workSessionRead?.selection;
  const rebinding =
    !app.activeRoomId &&
    selection?.phase === "ready" &&
    selection.sessionId === sessionId &&
    !selection.bound;
  const locked =
    !online ||
    rebinding ||
    running ||
    draftLocked ||
    !!app.turnQueue?.entries.length ||
    app.loading.sessionHistory;
  const scoped =
    online &&
    !rebinding &&
    !!sessionId &&
    app.activeSessionId === sessionId &&
    !app.activeRoomId &&
    !!app.nativeModelSelection &&
    !!cwd;
  const refreshModels = (force = false) =>
    app.refreshRuntimeModels?.(scoped ? sessionId : undefined, force);
  useEffect(() => {
    if (rebinding) return;
    if (scoped || (online && !app.runtimeModels?.length && !app.runtimeModelsLoading))
      refreshModels();
    // Scope changes need a fresh catalog, even when the provider list is cached.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rebinding, scoped, sessionId, cwd]);
  const configuration = useHostConfiguration(api, cwd, scoped);
  const session = app.sessions.find((item) => item.id === sessionId);
  // The newest turn held is the last one only while nothing newer waits to load.
  const read = selection?.sessionId === sessionId ? selection?.session : undefined;
  const answered = read && !read.hasNewer ? turnModelLabel(read.turns.at(-1)?.model) : undefined;
  const current = [session?.provider, session?.model].filter(Boolean).join(" · ");
  // The project snapshot includes connections the Host cannot use for this Session.
  const native =
    scoped && app.nativeModelCatalog?.sessionId === sessionId
      ? app.nativeModelCatalog.connections
      : [];
  const options = modelOptions(configuration.value, app.runtimeModels, NATIVE_PREFIX, t).flatMap(
    (option) => {
      if (!option.value.startsWith(NATIVE_PREFIX)) return [option];
      const id = option.value.slice(NATIVE_PREFIX.length);
      const selected = native.find((item) => item.id === id && item.label === option.label);
      if (!selected) return [];
      const effort = configuration.verified && configuredEffort(selected, configuration.value);
      return [
        effort
          ? { ...option, detail: [option.detail, effort].filter(Boolean).join(" · ") }
          : option,
      ];
    },
  );

  return (
    <ScrollView contentContainerStyle={styles.content}>
      {(app.runtimeModelsLoading || configuration.loading) &&
        !configuration.value &&
        !app.runtimeModels?.length && <SettingsLoading label={t("fetchingModels")} />}
      <Section
        title={t("model")}
        action={
          app.refreshRuntimeModels ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("refreshModelList")}
              hitSlop={8}
              disabled={!online || rebinding || app.runtimeModelsLoading}
              onPress={() => {
                refreshModels(true);
                void configuration.refresh();
              }}
            >
              {(app.runtimeModelsLoading || configuration.loading) &&
              (configuration.value || !!app.runtimeModels?.length) ? (
                <ActivityIndicator size="small" color={colors.muted} />
              ) : (
                <Feather name="refresh-cw" size={15} color={colors.muted} />
              )}
            </Pressable>
          ) : null
        }
      >
        <Choice
          title={t("currentSessionModel")}
          detail={current || t("computerDefaultModel")}
          selected={!model}
          disabled={locked}
          onPress={() => onModel("", "")}
        />
        {answered && (
          <View style={[styles.choice, { flexDirection: "column", alignItems: "stretch" }]}>
            <Text style={ui.muted}>{t("lastTurnModel")}</Text>
            <Text style={ui.text}>{answered}</Text>
          </View>
        )}
        <ModelChoices
          options={options}
          value={model}
          disabled={locked || (!!configuration.value && !configuration.verified)}
          onSelect={(o) => onModel(o.value, o.label)}
        />
        {app.runtimeModelsError || configuration.error ? (
          <Text style={[ui.muted, styles.note, { color: colors.err }]}>
            {app.runtimeModelsError || configuration.error}
          </Text>
        ) : null}
      </Section>
      <Text style={[ui.muted, styles.note]}>
        {running ? t("modelChangeBusy") : t("nextMessageModelHint")}
      </Text>

      {app.chat.goal && sessionId ? <SessionGoal app={app} sessionId={sessionId} /> : null}

      {session ? (
        <Section title={t("sessionsTab")}>
          <View style={[styles.choice, { flexDirection: "column", alignItems: "stretch" }]}>
            <Text style={ui.muted}>{t("project")}</Text>
            <Text style={ui.text} selectable numberOfLines={2}>
              {session.cwd || t("noProject")}
            </Text>
          </View>
          <View style={[styles.choice, { flexDirection: "column", alignItems: "stretch" }]}>
            <Text style={ui.muted}>{t("source")}</Text>
            <Text style={ui.text}>
              {session.origin === "automation" ? t("automation") : t("desktopSession")}
            </Text>
          </View>
        </Section>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 40, gap: 18 },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  sectionTitle: { color: colors.muted, fontSize: 13, fontWeight: "600" },
  group: {
    backgroundColor: colors.panel,
    borderRadius: 14,
    overflow: "hidden",
  },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  note: { paddingHorizontal: 4 },
});
