import { usePhoneLanguage } from "./phone-language";
import { SessionSearch } from "./SessionSearch";
import { DirectoryStatus, ReadStatus } from "./ReadStatus";
import { useMemo, useState } from "react";
import { FlatList, Pressable, RefreshControl, StyleSheet, Switch, Text, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { projectForCwd } from "@codeshell/web/lib/format";
import type { MimiRecentExternalSession } from "../../../packages/pet/src/browser/mimi-recent-sessions";
import { formatSessionListTime } from "./session-activity";
import { scopeOf, type HomeFilter } from "./session-home";
import { RoomApprovalInbox } from "./RoomApprovalInbox";
import { activityCaption } from "./work-activity";
import { providerNames, SessionListRow, type SessionSource } from "./SessionListRow";
import { useDrawerExternalSessions } from "./use-drawer-external-sessions";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

export type DrawerOptions = {
  mode: "time" | "project";
  external: boolean;
  /** CodeShell's own sessions, or external ones from one CLI. */
  provider: "all" | SessionSource;
};
const previewSize = 5;
interface SessionRow {
  kind: "session";
  key: string;
  title: string;
  at?: number;
  projectKey: string;
  projectName: string;
  /** Absent for sessions outside every known project. */
  project?: MobileProjectMeta;
  preview?: string;
  source: SessionSource;
  session?: MobileSessionMeta;
  external?: MimiRecentExternalSession;
}
type Group = { key: string; project?: MobileProjectMeta; name: string; rows: SessionRow[] };
type ListRow = SessionRow | { kind: "group" | "more" | "empty"; key: string; group: Group };
const groupKey = (p?: MobileProjectMeta) => (p ? "project:" + (p.id ?? p.path) : "unassigned");

export function SessionDrawer({
  activity,
  home,
  app,
  api,
  options,
  onChange,
  current,
  onOpen,
  onExternal,
  onCreate,
}: {
  /** Home already owns search, project selection and the create button. */
  home?: HomeFilter;
  activity?: React.ReactNode;
  app: RemoteApp;
  api: WorkbenchApi;
  options: DrawerOptions;
  onChange: (v: DrawerOptions) => void;
  current?: string;
  onOpen: (id: string) => void;
  onExternal: (s: MimiRecentExternalSession) => void;
  onCreate: (project?: MobileProjectMeta | null) => void;
}) {
  const { t } = usePhoneLanguage();
  const [search, setQuery] = useState("");
  const query = home?.query ?? search;
  const externalOnly = !!home || options.provider === "claude" || options.provider === "codex";
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const s = app.sessions.find((s) => s.id === current);
    return s ? { [groupKey(projectForCwd(s.cwd, app.projects))]: true } : {};
  });
  const [limits, setLimits] = useState<Record<string, number>>({});
  const online = app.status === "online";
  // A Session of CodeShell's is CodeShell's whatever runs it (a Claude Code or
  // Codex CLI included); only sessions started outside it are external.
  const external = useDrawerExternalSessions(
    api,
    online && options.external && options.provider !== "codeshell",
    options.provider === "codeshell" ? "all" : options.provider,
  );
  const rows = useMemo(() => {
    const location = (cwd: string, projectId?: string) => {
      const project = projectId
        ? app.projects.find((p) => p.id === projectId)
        : projectForCwd(cwd, app.projects);
      return {
        project,
        projectKey: groupKey(project),
        projectName: project?.name || project?.path || t("noProject"),
      };
    };
    const native = externalOnly
      ? []
      : app.sessions.map(
          (s): SessionRow => ({
            kind: "session",
            key: "native:" + s.id,
            title: s.title || t("untitledSession"),
            at: s.lastActivityAt ?? s.createdAt,
            preview: s.preview,
            source: "codeshell",
            session: s,
            ...location(s.cwd, s.projectId),
          }),
        );
    const cli = external.rows.map(
      (s): SessionRow => ({
        kind: "session",
        key: s.source + ":" + s.sessionId,
        title: s.title || s.sessionId,
        at: s.lastActiveAt,
        preview: s.latest?.text,
        source: s.source,
        external: s,
        ...location(s.cwd),
      }),
    );
    const needle = query.trim().toLowerCase();
    return [...native, ...cli]
      .filter(
        (row) =>
          (home?.project === undefined ||
            (row.project ? scopeOf(row.project) : null) === home.project) &&
          (options.provider === "all" || options.provider === row.source) &&
          (!needle ||
            [
              row.title,
              row.preview,
              providerNames[row.source],
              row.projectName,
              row.session?.cwd,
              row.external?.cwd,
            ].some((v) => v?.toLowerCase().includes(needle))),
      )
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.key.localeCompare(b.key));
  }, [
    app.sessions,
    app.projects,
    external.rows,
    options.provider,
    query,
    t,
    externalOnly,
    home?.project,
  ]);
  const hasMore = (!externalOnly && app.sessionsHasMore) || external.hasMore;
  const busy = (!externalOnly && app.loading.sessions) || external.loading;
  const loadMore = () => {
    if (!externalOnly && app.sessionsHasMore) app.loadMoreSessions?.();
    if (external.hasMore) external.loadMore();
  };
  const items = useMemo(() => {
    const items: ListRow[] = [];
    if (options.mode === "time") items.push(...rows);
    else {
      const groups: Group[] = [
        ...app.projects.map((project) => ({
          key: groupKey(project),
          name: project.name || project.path,
          project,
          rows: [] as SessionRow[],
        })),
        { key: groupKey(), name: t("noProject"), rows: [] },
      ];
      const byKey = new Map(groups.map((g) => [g.key, g]));
      for (const row of rows) byKey.get(row.projectKey)?.rows.push(row);
      const needle = query.trim().toLowerCase();
      for (const group of groups) {
        if (
          !group.rows.length &&
          (options.provider !== "all" || (needle && !group.name.toLowerCase().includes(needle)))
        )
          continue;
        items.push({ kind: "group", key: group.key, group });
        if (!(expanded[group.key] ?? !!needle)) continue;
        const limit = limits[group.key] ?? previewSize;
        items.push(...group.rows.slice(0, limit));
        if (group.rows.length === 0)
          items.push({ kind: "empty", key: "empty:" + group.key, group });
        if (group.rows.length > limit || hasMore)
          items.push({ kind: "more", key: "more:" + group.key, group });
      }
    }
    return items;
  }, [rows, expanded, limits, options.mode, options.provider, app.projects, query, hasMore, t]);
  const stale = !externalOnly && app.workSessionRead?.status === "error";
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.controls}>
        {!home && (
          <>
            <View style={styles.bar}>
              <View style={styles.segment}>
                {(["time", "project"] as const).map((mode) => (
                  <Pressable
                    key={mode}
                    accessibilityRole="tab"
                    aria-selected={options.mode === mode}
                    accessibilityState={{ selected: options.mode === mode }}
                    style={[styles.choice, options.mode === mode && styles.chosen]}
                    onPress={() => onChange({ ...options, mode })}
                  >
                    <Text style={options.mode === mode ? ui.text : ui.muted}>
                      {mode === "time" ? t("time") : t("project")}
                    </Text>
                  </Pressable>
                ))}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("createSession")}
                disabled={!online}
                style={styles.compose}
                onPress={() =>
                  onCreate(
                    options.mode === "project" &&
                      Object.values(expanded).filter(Boolean).length === 1
                      ? (app.projects.find((p) => expanded[groupKey(p)]) ?? null)
                      : undefined,
                  )
                }
              >
                <Feather name="edit" size={17} color={colors.accentText} />
                <Text style={ui.buttonText}>{t("newCliSession")}</Text>
              </Pressable>
            </View>
            <SessionSearch value={query} onChange={setQuery} />
            <View style={styles.bar}>
              <Text style={ui.muted}>{t("showExternalSessions")}</Text>
              <Switch
                accessibilityLabel={t("externalSession")}
                thumbColor={options.external ? colors.accent : colors.muted}
                trackColor={{ true: colors.primary, false: colors.panelAlt }}
                value={options.external}
                onValueChange={(v) =>
                  onChange({
                    ...options,
                    external: v,
                    provider: !v && options.provider !== "codeshell" ? "all" : options.provider,
                  })
                }
              />
            </View>
          </>
        )}
        <View style={styles.filters}>
          {(home
            ? (["all", "codex", "claude"] as const)
            : (["all", "codeshell", "claude", "codex"] as const)
          ).map((value) => (
            <Pressable
              key={value}
              accessibilityRole="radio"
              aria-checked={value === options.provider}
              accessibilityState={{ checked: value === options.provider }}
              style={[
                styles.filter,
                home && { flex: 1 },
                options.provider === value && styles.activeLine,
              ]}
              // Asking for one CLI's sessions turns external ones back on.
              onPress={() =>
                onChange({
                  ...options,
                  provider: value,
                  external: options.external || value === "claude" || value === "codex",
                })
              }
            >
              <Text style={[styles.filterText, options.provider === value && styles.activeFilter]}>
                {value === "all" ? t(home ? "allSources" : "all") : providerNames[value]}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
      {!externalOnly && <DirectoryStatus app={app} />}
      {external.failure && (
        <ReadStatus
          text={external.failure}
          busy={external.loading}
          retry={external.retry}
          label={t("retryExternalSessions")}
        />
      )}
      <FlatList
        key={home && JSON.stringify([home.project, options.provider, query])}
        testID={home ? "session-home" : "session-drawer"}
        refreshControl={
          home && online ? (
            <RefreshControl
              refreshing={external.loading && !!items.length}
              onRefresh={external.refresh}
              tintColor={colors.accent}
            />
          ) : undefined
        }
        ListHeaderComponent={
          <>
            {activity}
            {!home && <RoomApprovalInbox app={app} />}
          </>
        }
        data={items}
        keyExtractor={(r) => r.key}
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 16 }}
        renderItem={({ item }) => {
          if (item.kind === "group") {
            const g = item.group;
            const open = expanded[g.key] ?? !!query.trim();
            return (
              <View style={styles.folder}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={g.name}
                  accessibilityState={{ expanded: open }}
                  style={[styles.folderButton, open && styles.chosen]}
                  onPress={() => setExpanded((v) => ({ ...v, [g.key]: !open }))}
                >
                  <Feather
                    name={open ? "chevron-down" : "chevron-right"}
                    size={15}
                    color={colors.muted}
                  />
                  <Feather name="folder" size={17} color={colors.text} />
                  <Text style={[ui.text, { flex: 1 }]} numberOfLines={1}>
                    {g.name}
                  </Text>
                  <Text style={ui.muted}>
                    {g.rows.length || !hasMore ? g.rows.length + (hasMore ? "+" : "") : ""}
                  </Text>
                </Pressable>
              </View>
            );
          }
          if (item.kind === "empty")
            return (
              <Text style={[ui.muted, styles.indent]}>
                {stale
                  ? t("sessionSyncIncomplete")
                  : hasMore
                    ? t("projectSessionsPending")
                    : t("emptySessions")}
              </Text>
            );
          if (item.kind === "more") {
            const g = item.group,
              limit = limits[g.key] ?? previewSize;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={g.name + t("loadMore")}
                disabled={busy && g.rows.length <= limit}
                style={styles.indent}
                onPress={() => {
                  if (g.rows.length <= limit) loadMore();
                  setLimits((v) => ({ ...v, [g.key]: limit + previewSize }));
                }}
              >
                <Text style={ui.ghostText}>{t("moreSessions")}</Text>
              </Pressable>
            );
          }
          if (item.kind !== "session") return null;
          const s = item.session;
          const sourceSession = item.external;
          const attention = sourceSession
            ? app.roomAttention?.filter(
                (room) =>
                  room.kind === (sourceSession.source === "claude" ? "claude-code" : "codex") &&
                  room.cwd === sourceSession.cwd &&
                  room.sessionId === sourceSession.sessionId,
              )
            : undefined;
          const grouped = options.mode === "project";
          const fallback = !grouped ? item.projectName : s?.activity ? "" : t("noMessagesYet");
          return (
            <SessionListRow
              title={item.title}
              avatarKey={
                grouped
                  ? undefined
                  : home && item.project
                    ? scopeOf(item.project)
                    : item.projectKey === groupKey()
                      ? item.key
                      : item.projectKey
              }
              avatarName={item.project ? item.projectName : item.title}
              projectLabel={
                home ? item.project?.name || item.external?.cwd || item.projectName : undefined
              }
              preview={[
                online && !stale && activityCaption(s?.activity, t),
                item.preview?.trim() || (!home && fallback),
              ]
                .filter(Boolean)
                .join(" · ")}
              time={formatSessionListTime(item.at, undefined, t)}
              source={item.source}
              unread={s ? app.unreadSessionIds.has(s.id) : attention?.some((room) => room.unread)}
              awaitingApproval={
                s ? s.awaitingApproval : attention?.some((room) => !!room.approvalIds.length)
              }
              selected={!!s && s.id === current}
              disabled={
                !online ||
                (item.external
                  ? !!app.ccModeRequest || !external.verified(item.external.source)
                  : stale)
              }
              nested={grouped}
              onPress={() => (item.external ? onExternal(item.external) : s && onOpen(s.id))}
            />
          );
        }}
        ListEmptyComponent={
          (home && !online) ||
          stale ||
          external.failure ||
          (externalOnly && external.disabled.length > 0) ? undefined : (
            <ReadStatus
              busy={busy}
              text={
                !online
                  ? t("sessionsAfterConnect")
                  : busy
                    ? t("loadingSessions")
                    : home && home.project === undefined && !query.trim()
                      ? t("noExternalHistory")
                      : t("noMatchingSessions")
              }
            />
          )
        }
        ListFooterComponent={
          <View style={{ paddingHorizontal: 12 }}>
            {external.disabled.length > 0 && (
              <ReadStatus
                text={t("externalSessionsDisabled", { sources: external.disabled.join(" / ") })}
                busy={external.loading}
                retry={external.retry}
                label={t("retryExternalSessions")}
              />
            )}
            {external.messages.map((m) => (
              <Text key={m} style={ui.muted}>
                {m}
              </Text>
            ))}
            {hasMore && (
              <Pressable
                accessibilityRole="button"
                style={ui.ghostButton}
                disabled={!online || busy}
                onPress={loadMore}
              >
                <Text style={ui.ghostText}>{busy ? t("loadingPage") : t("loadMoreSessions")}</Text>
              </Pressable>
            )}
          </View>
        }
      />
    </View>
  );
}
const styles = StyleSheet.create({
  controls: {
    paddingHorizontal: 14,
    paddingTop: 2,
    gap: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  bar: { ...ui.row, justifyContent: "space-between", gap: 6 },
  segment: { ...ui.row, backgroundColor: colors.panelAlt, borderRadius: 14, padding: 2 },
  choice: { paddingHorizontal: 16, minHeight: 44, justifyContent: "center", borderRadius: 11 },
  chosen: { backgroundColor: colors.panel },
  filters: { ...ui.row, justifyContent: "space-between", flexWrap: "wrap" },
  filter: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
    minWidth: 44,
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
  },
  filterText: { color: colors.muted, fontSize: 13, fontWeight: "500" },
  activeFilter: { color: colors.accent, fontWeight: "700" },
  activeLine: { borderBottomColor: colors.accent },
  compose: {
    ...ui.row,
    gap: 7,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 14,
    backgroundColor: colors.primary,
  },
  folder: { ...ui.row, marginHorizontal: 8, marginTop: 4 },
  folderButton: {
    ...ui.row,
    flex: 1,
    paddingHorizontal: 5,
    minHeight: 44,
    gap: 7,
    borderRadius: 8,
  },
  entry: { paddingHorizontal: 16, paddingVertical: 9, gap: 3 },
  indent: {
    minHeight: 44,
    marginLeft: 22,
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderLeftColor: colors.border,
    borderLeftWidth: 1,
  },
});
