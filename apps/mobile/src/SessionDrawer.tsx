import { useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { projectForCwd } from "@codeshell/web/lib/format";
import type { MimiRecentExternalSession } from "../../../packages/desktop/src/shared/mimi-recent-sessions";
import { formatSessionListTime } from "./session-activity";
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
  app,
  api,
  options,
  onChange,
  current,
  onOpen,
  onExternal,
  onCreate,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  options: DrawerOptions;
  onChange: (v: DrawerOptions) => void;
  current?: string;
  onOpen: (id: string) => void;
  onExternal: (s: MimiRecentExternalSession) => void;
  onCreate: (project?: MobileProjectMeta | null) => void;
}) {
  const [query, setQuery] = useState("");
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
    const location = (cwd: string) => {
      const project = projectForCwd(cwd, app.projects);
      return {
        project,
        projectKey: groupKey(project),
        projectName: project?.name || project?.path || "无项目",
      };
    };
    const native = app.sessions.map(
      (s): SessionRow => ({
        kind: "session",
        key: "native:" + s.id,
        title: s.title || "未命名会话",
        at: s.lastActivityAt,
        preview: s.preview,
        source: "codeshell",
        session: s,
        ...location(s.cwd),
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
          (options.provider === "all" || options.provider === row.source) &&
          (!needle ||
            [row.title, row.projectName, row.session?.cwd, row.external?.cwd].some((v) =>
              v?.toLowerCase().includes(needle),
            )),
      )
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.key.localeCompare(b.key));
  }, [app.sessions, app.projects, external.rows, options.provider, query]);
  const hasMore = app.sessionsHasMore || external.hasMore;
  const busy = app.loading.sessions || external.loading;
  const loadMore = () => {
    if (app.sessionsHasMore) app.loadMoreSessions?.();
    if (external.hasMore) external.loadMore();
  };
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
      { key: groupKey(), name: "无项目", rows: [] },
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
      if (group.rows.length === 0) items.push({ kind: "empty", key: "empty:" + group.key, group });
      if (group.rows.length > limit || hasMore)
        items.push({ kind: "more", key: "more:" + group.key, group });
    }
  }
  return (
    <View style={{ flex: 1 }}>
      <View style={styles.controls}>
        <View style={styles.bar}>
          <View style={styles.segment}>
            {(["time", "project"] as const).map((mode) => (
              <Pressable
                key={mode}
                accessibilityRole="tab"
                accessibilityState={{ selected: options.mode === mode }}
                style={[styles.choice, options.mode === mode && styles.chosen]}
                onPress={() => onChange({ ...options, mode })}
              >
                <Text style={options.mode === mode ? ui.text : ui.muted}>
                  {mode === "time" ? "时间" : "项目"}
                </Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建会话"
            disabled={!online}
            style={styles.compose}
            onPress={() =>
              onCreate(
                options.mode === "project" && Object.values(expanded).filter(Boolean).length === 1
                  ? (app.projects.find((p) => expanded[groupKey(p)]) ?? null)
                  : undefined,
              )
            }
          >
            <Feather name="edit" size={17} color={colors.text} />
            <Text style={ui.ghostText}>新建</Text>
          </Pressable>
        </View>
        <View style={styles.search}>
          <Feather name="search" size={15} color={colors.muted} />
          <TextInput
            style={[ui.text, { flex: 1, paddingVertical: 6 }]}
            accessibilityLabel="搜索会话"
            placeholder="搜索会话或项目"
            placeholderTextColor={colors.muted}
            value={query}
            onChangeText={setQuery}
          />
        </View>
        <View style={styles.bar}>
          <Text style={ui.muted}>外部会话</Text>
          <Switch
            accessibilityLabel="外部会话"
            value={options.external}
            onValueChange={(v) => onChange({ ...options, external: v })}
          />
        </View>
        <View style={styles.filters}>
          {(["all", "codeshell", "claude", "codex"] as const).map((value) => (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityState={{ checked: value === options.provider }}
              style={[styles.filter, options.provider === value && styles.chosen]}
              // External sessions are off by default; asking for one CLI's turns them on.
              onPress={() =>
                onChange({
                  ...options,
                  provider: value,
                  external: options.external || value === "claude" || value === "codex",
                })
              }
            >
              <Text style={options.provider === value ? ui.text : ui.muted}>
                {value === "all" ? "全部" : providerNames[value]}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
      <FlatList
        data={items}
        keyExtractor={(r) => r.key}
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
                {hasMore ? "尚未载入此项目的会话" : "暂无会话"}
              </Text>
            );
          if (item.kind === "more") {
            const g = item.group,
              limit = limits[g.key] ?? previewSize;
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={g.name + "，加载更多"}
                disabled={busy && g.rows.length <= limit}
                style={styles.indent}
                onPress={() => {
                  if (g.rows.length <= limit) loadMore();
                  setLimits((v) => ({ ...v, [g.key]: limit + previewSize }));
                }}
              >
                <Text style={ui.ghostText}>加载更多</Text>
              </Pressable>
            );
          }
          if (item.kind !== "session") return null;
          const s = item.session;
          const grouped = options.mode === "project";
          const fallback =
            [!grouped && item.projectName, item.external && "外部 " + providerNames[item.source]]
              .filter(Boolean)
              .join(" · ") || "还没有消息";
          return (
            <SessionListRow
              title={item.title}
              avatarKey={
                grouped ? undefined : item.projectKey === groupKey() ? item.key : item.projectKey
              }
              avatarName={item.project ? item.projectName : item.title}
              preview={item.preview?.trim() || fallback}
              time={formatSessionListTime(item.at)}
              source={item.source}
              unread={!!s && app.unreadSessionIds.has(s.id)}
              awaitingApproval={!!s?.awaitingApproval}
              selected={!!s && s.id === current}
              disabled={!online || (!!item.external && !!app.ccModeRequest)}
              nested={grouped}
              onPress={() => (item.external ? onExternal(item.external) : s && onOpen(s.id))}
            />
          );
        }}
        ListEmptyComponent={
          <Text style={[ui.muted, styles.entry]}>{busy ? "正在读取会话…" : "没有匹配的会话"}</Text>
        }
        ListFooterComponent={
          <View style={{ paddingHorizontal: 12 }}>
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
                <Text style={ui.ghostText}>{busy ? "正在加载…" : "加载更多会话"}</Text>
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
    paddingBottom: 10,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  bar: { ...ui.row, justifyContent: "space-between", gap: 6 },
  segment: { ...ui.row, backgroundColor: colors.panel, borderRadius: 14, padding: 3 },
  choice: { paddingHorizontal: 16, minHeight: 40, justifyContent: "center", borderRadius: 11 },
  chosen: { backgroundColor: colors.userBubble },
  filters: { ...ui.row, gap: 6 },
  filter: { borderRadius: 8, paddingHorizontal: 12, minHeight: 32, justifyContent: "center" },
  compose: {
    ...ui.row,
    gap: 7,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 14,
    backgroundColor: colors.primary,
  },
  search: {
    ...ui.row,
    gap: 8,
    backgroundColor: colors.panel,
    paddingHorizontal: 12,
    minHeight: 44,
    borderRadius: 14,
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
    marginLeft: 22,
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderLeftColor: colors.border,
    borderLeftWidth: 1,
  },
});
