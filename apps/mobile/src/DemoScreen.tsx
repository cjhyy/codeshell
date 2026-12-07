import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MobileSessionMeta } from "@cjhyy/code-shell-core";
import { useDemoApp, type PhoneApp } from "./demo-app";
import { PhoneLanguageControl, usePhoneLanguage } from "./phone-language";
import type { PhoneTranslate } from "./phone-messages";
import { PhoneConversation } from "./PhoneConversation";
import { MobileMessageDraft } from "./message-draft";
import { colors, ui } from "./theme";

function relativeTime(ms: number, t: PhoneTranslate): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return t("justNow");
  if (diff < 3_600_000) return t("minutesAgo", { count: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t("hoursAgo", { count: Math.floor(diff / 3_600_000) });
  return t("daysAgo", { count: Math.floor(diff / 86_400_000) });
}

function projectName(cwd: string | null | undefined, t: PhoneTranslate): string {
  if (!cwd) return t("noProject");
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
}

export function DemoScreen({ onExit }: { onExit: () => void }) {
  const app = useDemoApp();
  const { t } = usePhoneLanguage();
  const insets = useSafeAreaInsets();
  const [selection, setSelection] = useState<{ id?: string; creationFailures: number }>();
  const drafts = useRef(new Map<string, MobileMessageDraft>());
  useEffect(() => {
    const entries = drafts.current;
    return () => {
      for (const draft of entries.values()) draft.dispose();
    };
  }, []);
  const [, refreshDraft] = useReducer((revision: number) => revision + 1, 0);
  const view = selection ? "chat" : "sessions";
  const sessionId = selection?.id ?? app.activeSessionId;
  const draft = sessionId ? drafts.current.get(sessionId) : undefined;

  useEffect(() => {
    if (!selection) return;
    if (
      (selection.id && app.activeSessionId !== selection.id) ||
      (!selection.id && (app.sessionCreationFailures ?? 0) !== selection.creationFailures)
    ) {
      setSelection(undefined);
    } else if (!selection.id && app.activeSessionId) {
      setSelection({ ...selection, id: app.activeSessionId });
    }
    if (sessionId && !drafts.current.has(sessionId)) {
      drafts.current.set(sessionId, new MobileMessageDraft());
      refreshDraft();
    }
  }, [selection, sessionId, app.activeSessionId, app.sessionCreationFailures]);

  useEffect(() => {
    if (app.status === "online") app.refreshSessions();
    // Mirrors the web client: pull the catalog whenever the socket comes online.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.status]);

  return (
    <View style={[ui.screen, { paddingTop: insets.top }]}>
      <Header
        app={app}
        view={view}
        onBack={() => {
          app.subagents?.close();
          setSelection(undefined);
        }}
        onExit={onExit}
      />
      {app.notice ? <Text style={styles.notice}>{app.notice}</Text> : null}
      {view === "sessions" ? (
        <SessionList
          app={app}
          onOpen={(id) => {
            if (app.status !== "online") return;
            if (id ? app.selectSession(id) : app.newSession()) {
              setSelection({ id, creationFailures: app.sessionCreationFailures ?? 0 });
            }
          }}
        />
      ) : sessionId && sessionId === app.activeSessionId && draft ? (
        <PhoneConversation
          rememberScope={false}
          key={sessionId}
          app={app}
          sessionId={sessionId}
          composer={draft}
          refreshDraft={refreshDraft}
          bottomInset={insets.bottom}
        />
      ) : (
        <ActivityIndicator accessibilityLabel={t("openingSession")} color={colors.muted} />
      )}
    </View>
  );
}

function Header({
  app,
  view,
  onBack,
  onExit,
}: {
  app: PhoneApp;
  view: "sessions" | "chat";
  onBack: () => void;
  onExit: () => void;
}) {
  const { t } = usePhoneLanguage();
  const active = app.sessions.find((s) => s.id === app.activeSessionId);
  return (
    <View style={styles.header}>
      {view === "chat" && (
        <Pressable onPress={onBack} hitSlop={12} accessibilityLabel={t("backToSessions")}>
          <Text style={styles.headerAction}>{t("sessionsBack")}</Text>
        </Pressable>
      )}
      <View style={{ flex: 1, marginHorizontal: 8 }}>
        <Text style={ui.title} numberOfLines={1}>
          {view === "chat"
            ? app.chat.title || active?.title || t("newChat")
            : app.deviceName || "CodeShell"}
        </Text>
        <Text style={ui.muted}>{t("localDemo")}</Text>
      </View>
      <Pressable accessibilityRole="button" onPress={onExit} hitSlop={8}>
        <Text style={styles.headerAction}>{t("exitDemo")}</Text>
      </Pressable>
      <PhoneLanguageControl />
    </View>
  );
}
function SessionList({ app, onOpen }: { app: PhoneApp; onOpen: (id?: string) => void }) {
  const { t } = usePhoneLanguage();
  const renderItem = useCallback(
    ({ item }: { item: MobileSessionMeta }) => {
      const unread = app.unreadSessionIds.has(item.id);
      const active = item.id === app.activeSessionId;
      return (
        <Pressable
          style={[styles.sessionRow, active && { backgroundColor: colors.panelAlt }]}
          disabled={app.status !== "online"}
          onPress={() => onOpen(item.id)}
        >
          <View style={ui.row}>
            {unread ? <View style={[styles.dot, { backgroundColor: colors.accent }]} /> : null}
            <Text style={[ui.text, { flex: 1, fontWeight: "500" }]} numberOfLines={1}>
              {item.title || t("untitledSession")}
            </Text>
            <Text style={ui.muted}>{relativeTime(item.updatedAt, t)}</Text>
          </View>
          <Text style={[ui.muted, { marginTop: 2 }]} numberOfLines={1}>
            {projectName(item.cwd, t)}
            {item.model ? ` · ${item.model}` : ""}
          </Text>
        </Pressable>
      );
    },
    [app.unreadSessionIds, app.activeSessionId, app.status, onOpen],
  );

  return (
    <View style={{ flex: 1 }}>
      <Pressable
        style={[ui.button, { margin: 12 }]}
        onPress={() => onOpen()}
        disabled={app.status !== "online"}
      >
        <Text style={ui.buttonText}>{t("newChat")}</Text>
      </Pressable>
      <FlatList
        data={app.sessions}
        keyExtractor={(s) => s.id}
        renderItem={renderItem}
        refreshControl={
          <RefreshControl
            refreshing={app.loading.sessions}
            onRefresh={() => app.refreshSessions()}
            tintColor={colors.muted}
          />
        }
        onEndReached={() => app.sessionsHasMore && app.loadMoreSessions?.()}
        ListEmptyComponent={
          <Text style={[ui.muted, styles.centerText]}>
            {app.status === "online"
              ? app.loading.sessions
                ? t("loadingSessions")
                : t("noSessions")
              : t("sessionsAfterConnect")}
          </Text>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center", paddingHorizontal: 28 },
  centerText: { textAlign: "center", marginVertical: 20, lineHeight: 20 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  headerAction: { color: colors.accent, fontSize: 15 },
  dot: { width: 7, height: 7, borderRadius: 4, marginRight: 6 },
  notice: {
    color: colors.err,
    backgroundColor: "#3a1f24",
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  sessionRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
});
