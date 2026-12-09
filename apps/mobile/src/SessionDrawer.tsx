import { useMemo, useState } from "react";
import { FlatList, Pressable, StyleSheet, Switch, Text, TextInput, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { projectForCwd } from "@codeshell/web/lib/format";
import type { MimiRecentExternalSession } from "../../../packages/desktop/src/shared/mimi-recent-sessions";
import { formatSessionActivity } from "./session-activity";
import { useDrawerExternalSessions, type ProviderFilter } from "./use-drawer-external-sessions";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

export type DrawerOptions = {
  mode: "time" | "project";
  external: boolean;
  provider: ProviderFilter;
};
const providerNames = { codeshell: "CodeShell", codex: "Codex", claude: "Claude Code" };
const previewSize = 5;
interface SessionRow {
  kind: "session";
  key: string;
  title: string;
  at?: number;
  projectKey: string;
  projectName: string;
  source: keyof typeof providerNames;
  session?: MobileSessionMeta;
  external?: MimiRecentExternalSession;
}
type Group = { key: string; project?: MobileProjectMeta; name: string; rows: SessionRow[] };
type ListRow = SessionRow | { kind: "group" | "more" | "empty"; key: string; group: Group };
const groupKey = (p?: MobileProjectMeta) => (p ? "project:" + (p.id ?? p.path) : "unassigned");
function sourceOf(s: MobileSessionMeta): keyof typeof providerNames {
  const provider = s.provider || s.model?.split("/")[0];
  return provider === "codex" ? "codex" : provider === "claude-code" ? "claude" : "codeshell";
}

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
  onCreate: (p?: MobileProjectMeta | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const s = app.sessions.find((s) => s.id === current);
    return s ? { [groupKey(projectForCwd(s.cwd, app.projects))]: true } : {};
  });
  const [limits, setLimits] = useState<Record<string, number>>({});
  const online = app.status === "online";
  const external = useDrawerExternalSessions(api, online && options.external, options.provider);
  const rows = useMemo(() => {
    const location = (cwd: string) => {
      const project = projectForCwd(cwd, app.projects);
      return {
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
        source: sourceOf(s),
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
            accessibilityLabel="新对话"
            disabled={!online}
            style={styles.new}
            onPress={() => onCreate()}
          >
            <Feather name="edit-3" size={18} color={colors.text} />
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
          {(["all", "codex", "claude"] as const).map((value) => (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityState={{ checked: value === options.provider }}
              style={[styles.filter, options.provider === value && styles.chosen]}
              onPress={() => onChange({ ...options, provider: value })}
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
                {open && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={g.project ? "在此项目中新建会话" : "新建无项目会话"}
                    style={styles.new}
                    disabled={!online}
                    onPress={() => onCreate(g.project ?? null)}
                  >
                    <Feather name="plus" size={17} color={colors.text} />
                  </Pressable>
                )}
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
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={item.title}
              accessibilityState={{ selected: !!s && s.id === current }}
              disabled={!online || (!!item.external && !!app.ccModeRequest)}
              style={[
                styles.entry,
                options.mode === "project" && styles.nested,
                !!s && s.id === current && styles.chosen,
              ]}
              onPress={() => (item.external ? onExternal(item.external) : s && onOpen(s.id))}
            >
              <View style={styles.bar}>
                <Text numberOfLines={1} style={[ui.text, { flex: 1 }]}>
                  {s && app.unreadSessionIds.has(s.id) ? "● " : ""}
                  {item.title}
                </Text>
                {s?.awaitingApproval && <Text style={{ color: colors.warn }}>待审批</Text>}
              </View>
              <Text numberOfLines={1} style={ui.muted}>
                {[
                  item.external ? "外部 " + providerNames[item.source] : providerNames[item.source],
                  options.mode === "time" && item.projectName,
                  formatSessionActivity(item.at),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </Pressable>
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
  segment: { ...ui.row, backgroundColor: colors.panel, borderRadius: 9, padding: 3 },
  choice: { paddingHorizontal: 18, minHeight: 34, justifyContent: "center", borderRadius: 7 },
  chosen: { backgroundColor: colors.panelAlt },
  filters: { ...ui.row, gap: 6 },
  filter: { borderRadius: 8, paddingHorizontal: 12, minHeight: 32, justifyContent: "center" },
  new: { width: 40, minHeight: 40, alignItems: "center", justifyContent: "center" },
  search: {
    ...ui.row,
    gap: 8,
    backgroundColor: colors.panel,
    paddingHorizontal: 10,
    borderRadius: 8,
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
  nested: { marginLeft: 22, borderLeftColor: colors.border, borderLeftWidth: 1 },
  indent: {
    marginLeft: 22,
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderLeftColor: colors.border,
    borderLeftWidth: 1,
  },
});
