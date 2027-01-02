import { usePhoneLanguage } from "./phone-language";
import { BotModeSwitch } from "./BotChats";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { avatarColors } from "./session-avatar";
import { SessionDrawer } from "./SessionDrawer";
import type { WorkbenchApi } from "./workbench-api";
import type { MimiRecentExternalSession } from "../../../packages/pet/src/browser/mimi-recent-sessions";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import { SessionSearch } from "./SessionSearch";
import {
  filterHome,
  runtimeName,
  homeDirectory,
  initialHome,
  scopeOf,
  type HomeFilter,
  type HomeSession,
} from "./session-home";
import { DirectoryStatus, ReadStatus } from "./ReadStatus";
import Feather from "@expo/vector-icons/Feather";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  FlatList,
  Keyboard,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { MobileProjectMeta, MobileTerminalInfo } from "@cjhyy/code-shell-core";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { formatSessionListTime } from "./session-activity";
import { activityLabel } from "./work-activity";
import { colors, ui } from "./theme";

type Terminals = { enabled: boolean; terminals: MobileTerminalInfo[] };

export function useTerminalList(channel: RemoteApp["terminal"], enabled: boolean) {
  const [list, setList] = useState<Terminals>();
  useEffect(() => {
    setList(undefined);
    if (!enabled) return;
    const off = channel.subscribe((event) => {
      if (event.type === "terminal.list.ok") setList(event);
      if (event.type === "terminal.error" && event.code === "disabled")
        setList({ enabled: false, terminals: [] });
    });
    const refresh = () => {
      setList(undefined);
      channel.send({ type: "terminal.list" });
    };
    const reconnect = channel.onReconnect(refresh);
    refresh();
    return () => {
      off();
      reconnect();
    };
  }, [channel, enabled]);
  return enabled ? list : undefined;
}

export function Row({
  title,
  detail,
  onPress,
  disabled,
  icon,
}: {
  title: string;
  detail?: string;
  onPress: () => void;
  disabled?: boolean;
  icon?: React.ComponentProps<typeof Feather>["name"];
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={detail ? title + "，" + detail : title}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.panelAlt }]}
    >
      {icon && <Feather name={icon} size={19} color={colors.muted} />}
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={ui.text} numberOfLines={2}>
          {title}
        </Text>
        {detail ? (
          <Text style={ui.muted} numberOfLines={1}>
            {detail}
          </Text>
        ) : null}
      </View>
      <Feather name="chevron-right" size={16} color={colors.muted} />
    </Pressable>
  );
}

const tabNames = {
  all: "all",
  waiting: "homeWaiting",
  running: "homeRunning",
  external: "external",
} as const;

function HomeRow({
  row,
  current,
  unread,
  disabled,
  onPress,
}: {
  row: HomeSession;
  current: boolean;
  unread: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const { t } = usePhoneLanguage();
  const { session: s, project, waiting, running, last } = row;
  const title = s.title?.trim() || t("untitledSession");
  const name =
    project?.name || project?.path || (s.projectId ? t("originalProject") : t("noProject"));
  const time = formatSessionListTime(s.lastActivityAt ?? s.createdAt ?? s.updatedAt, Date.now(), t);
  const label = !current
    ? t("lastSyncReadOnly")
    : waiting
      ? t("homeConfirm")
      : running
        ? t("homeRunning")
        : s.activity?.status === "completed"
          ? t("homeFinished")
          : activityLabel(s.activity, t);
  const tone = !current
    ? colors.muted
    : waiting
      ? colors.warn
      : running
        ? colors.accent
        : s.activity?.status === "failed"
          ? colors.err
          : s.activity?.status === "completed"
            ? colors.ok
            : colors.muted;
  const glyph = !current
    ? "cloud-off"
    : waiting
      ? "alert-circle"
      : running
        ? "loader"
        : s.activity?.status === "completed"
          ? "check-circle"
          : s.activity?.status === "failed"
            ? "x-circle"
            : "clock";
  const palette = avatarColors(project ? scopeOf(project) : (s.projectId ?? s.id));
  const preview = s.preview?.trim();
  const runtime = runtimeName(s.provider);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityHint={[unread && t("unread"), label, preview, runtime, name, time]
        .filter(Boolean)
        .join("，")}
      disabled={disabled}
      accessibilityState={{ disabled }}
      onPress={onPress}
      style={({ pressed }) => [styles.thread, pressed && styles.pressed]}
    >
      <View style={[styles.avatar, { backgroundColor: palette.background }]}>
        <Feather
          name={s.origin === "automation" ? "clock" : project ? "folder" : "message-circle"}
          size={17}
          color={palette.foreground}
        />
        {unread && <View style={styles.unread} />}
      </View>
      <View style={styles.info}>
        <View style={styles.line}>
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          <Text style={styles.small}>{time}</Text>
        </View>
        {!!preview && preview !== title && (
          <Text style={styles.preview} numberOfLines={1}>
            {preview}
          </Text>
        )}
        <View style={styles.line}>
          {!!label && (
            <View style={styles.badge}>
              <Feather name={glyph} size={13} color={tone} />
              <Text style={[styles.small, { color: tone, fontWeight: "600" }]}>{label}</Text>
            </View>
          )}
          <Text style={[styles.small, { flex: 1 }]} numberOfLines={1}>
            {[runtime, name].filter(Boolean).join(" · ")}
          </Text>
          {last && (
            <Feather
              name="bookmark"
              color={colors.muted}
              size={13}
              accessibilityLabel={t("lastOpened")}
            />
          )}
        </View>
      </View>
    </Pressable>
  );
}

export function HostHome({
  botHome,
  app,
  api,
  onExternal,
  onNewCli,
  deviceName,
  quick,
  lastSession,
  filter,
  scrollPosition,
  onFilter,
  onPicker,
  onOpenSession,
  onCreate,
  onSwitch,
  onMore,
}: {
  app: RemoteApp;
  botHome?: React.ReactNode;
  api: WorkbenchApi;
  onExternal: (row: MimiRecentExternalSession) => void;
  onNewCli: (scope?: MobileProjectMeta) => void;
  deviceName: string;
  quick: React.ReactNode;
  lastSession?: { id: string } | null;
  filter: HomeFilter;
  scrollPosition: RefObject<number>;
  onFilter: (next: HomeFilter) => void;
  onPicker: () => void;
  onOpenSession: (id: string) => void;
  onCreate: (scope: MobileProjectMeta | null) => void;
  onSwitch: () => void;
  onMore: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [searching, setSearching] = useState<"opened" | "restored" | null>(
    filter.query ? "restored" : null,
  );
  const list = useRef<FlatList<HomeSession>>(null);
  // The chat replaces the list. Wait for its rows to have a height before
  // restoring the old viewport, without focusing the keyboard again.
  const restore = useRef(scrollPosition.current);
  const viewport = useRef(0);
  useEffect(() => {
    if (!scrollPosition.current) restore.current = 0;
  }, [filter, scrollPosition]);
  const [choose, setChoose] = useState<"filter" | "create">();
  const [pulling, setPulling] = useState(false);
  useEffect(() => {
    if (!app.loading.sessions) setPulling(false);
  }, [app.loading.sessions]);
  const online = app.status === "online";
  const current = online && !app.workSessionRead?.status;
  const { sessions, projects, approvals, activeSessionId, goalConsent } = app;
  const run = app.chat.run;
  const directory = useMemo(
    () =>
      homeDirectory(
        { sessions, projects, approvals, activeSessionId, goalConsent, run },
        current,
        lastSession?.id,
      ),
    [sessions, projects, approvals, activeSessionId, goalConsent, run, current, lastSession?.id],
  );
  const { items, waiting } = useMemo(
    () => filterHome(directory.rows, filter, current),
    [directory.rows, filter, current],
  );
  const unscoped = filter.project === undefined && !filter.query.trim();
  const rooms =
    current && unscoped
      ? (app.roomAttention?.filter((r) => r.canInspectApprovals && r.approvalIds.length).length ??
        0)
      : 0;
  const outside = current && unscoped ? directory.unlisted : [];
  const count = waiting + rooms + outside.length;
  const selected = projects.find((p) => scopeOf(p) === filter.project);
  const selectedName =
    filter.project === undefined
      ? t("homeProjects")
      : filter.project === null
        ? t("noProject")
        : selected?.name || selected?.path || t("originalProject");
  const canPage = current && !!app.sessionsHasMore && !app.loading.sessions;
  const more = () => {
    if (canPage) app.loadMoreSessions?.();
  };
  const pick = (p: MobileProjectMeta | null) => {
    setChoose(undefined);
    if (choose === "create") {
      if (current) onCreate(p);
      return;
    }
    onFilter({ ...filter, project: p ? scopeOf(p) : null });
  };
  const external = filter.tab === "external";
  const showPending = filter.tab !== "running";
  const canCreate =
    (external ? online && !app.ccModeRequest : current) && (!filter.project || !!selected);
  return (
    <View style={styles.home}>
      <View style={styles.top}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("switchComputer") + deviceName}
          onPress={onSwitch}
          style={styles.device}
        >
          <View>
            <Feather name="monitor" size={19} color={colors.text} />
            <View style={[styles.dot, { backgroundColor: online ? colors.ok : colors.warn }]} />
          </View>
          <Text numberOfLines={1} style={styles.host}>
            {deviceName}
          </Text>
          <Feather name="chevron-down" color={colors.muted} size={15} />
        </Pressable>
        <View style={{ flex: 1 }} />
        {!app.bots?.enabled && (
          <>
            {quick}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={searching ? t("close") : t("homeSearch")}
              accessibilityState={{ expanded: !!searching }}
              onPress={() => {
                setSearching(searching ? null : "opened");
                onFilter({ ...filter, query: "" });
              }}
              style={styles.icon}
            >
              <Feather name={searching ? "x" : "search"} size={21} color={colors.text} />
            </Pressable>
          </>
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("homeMore")}
          onPress={onMore}
          style={styles.icon}
        >
          <Feather name="more-horizontal" size={23} color={colors.text} />
        </Pressable>
      </View>
      <View style={styles.heading}>
        {app.bots && botHome ? (
          <BotModeSwitch bots={app.bots} />
        ) : (
          <Text accessibilityRole="header" style={styles.headline}>
            {t("sessionsTab")}
          </Text>
        )}
        {app.bots?.enabled ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("loadLatest")}
            style={styles.icon}
            onPress={app.bots.refresh}
          >
            <Feather name="refresh-cw" size={17} color={colors.ok} />
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            onPress={() => setChoose("filter")}
            style={styles.scope}
          >
            <Text style={styles.link} numberOfLines={1}>
              {selectedName}
            </Text>
            <Feather name="chevron-down" size={15} color={colors.accent} />
          </Pressable>
        )}
      </View>
      {app.bots?.enabled && botHome ? (
        botHome
      ) : (
        <>
          {searching && (
            <View style={styles.search}>
              <SessionSearch
                label={t("homeSearch")}
                autoFocus={searching === "opened"}
                value={filter.query}
                placeholder={t("homeSearch")}
                onChange={(query) => onFilter({ ...filter, query })}
              />
            </View>
          )}
          <View style={styles.rail} accessibilityRole="tablist">
            {(["all", "waiting", "running", "external"] as const).map((tab) => {
              if (!current && (tab === "waiting" || tab === "running")) return null;
              const active = filter.tab === tab || (!current && !external && tab === "all");
              return (
                <Pressable
                  key={tab}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => onFilter({ ...filter, tab })}
                  style={[
                    styles.tab,
                    tab === "waiting" && count > 0 && { flex: 1.45 },
                    active && styles.active,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    style={[styles.tabLabel, active && styles.selectedLabel]}
                  >
                    {t(tabNames[tab])}
                  </Text>
                  {tab === "waiting" && count > 0 && (
                    <Text style={styles.count}>{count > 99 ? "99+" : count}</Text>
                  )}
                </Pressable>
              );
            })}
          </View>
          {!external && <DirectoryStatus app={app} />}
          {!online && (
            <ReadStatus
              text={app.status === "offline" ? t("homeLastSync") : t("connectingComputer")}
              retry={app.status === "offline" ? app.reconnectNow : undefined}
              busy={app.status !== "offline"}
            />
          )}
          {external ? (
            <SessionDrawer
              app={app}
              api={api}
              home={filter}
              options={{ provider: filter.provider ?? "all", mode: "time", external: true }}
              onChange={({ provider }) => {
                if (provider !== "codeshell") onFilter({ ...filter, provider });
              }}
              onOpen={onOpenSession}
              onExternal={onExternal}
              onCreate={(scope) => onNewCli(scope ?? undefined)}
            />
          ) : (
            <FlatList
              key={JSON.stringify([filter.project, filter.tab, filter.query])}
              testID="session-home"
              ref={list}
              onLayout={({ nativeEvent }) => {
                viewport.current = nativeEvent.layout.height;
              }}
              onContentSizeChange={(_, height) => {
                if (!restore.current || !height || !items.length) return;
                // A virtualized list initially reports only its first batch of rows.
                list.current?.scrollToOffset({ offset: restore.current, animated: false });
                if (viewport.current && height >= restore.current + viewport.current)
                  restore.current = 0;
              }}
              onScrollBeginDrag={() => {
                restore.current = 0;
              }}
              onScroll={({ nativeEvent }) => {
                // React Native Web can send a final event for a detached list.
                // Its zero-sized viewport must not overwrite the saved offset.
                if (!list.current || !nativeEvent.layoutMeasurement.height) return;
                const y = Math.max(0, nativeEvent.contentOffset.y);
                if (Math.abs(y - restore.current) < 1) restore.current = 0;
                if (!restore.current) scrollPosition.current = y;
              }}
              scrollEventThrottle={32}
              data={items}
              style={{ flex: 1 }}
              keyExtractor={(r) => r.session.id}
              automaticallyAdjustKeyboardInsets
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              refreshControl={
                <RefreshControl
                  refreshing={pulling && app.loading.sessions}
                  tintColor={colors.accent}
                  onRefresh={() => {
                    if (online && !app.loading.sessions) {
                      setPulling(true);
                      app.refreshSessions([]);
                    }
                  }}
                />
              }
              ListHeaderComponent={
                showPending ? (
                  <>
                    {rooms > 0 && (
                      <Row title={t("externalApprovals")} icon="shield" onPress={onPicker} />
                    )}
                    {outside.map((id) => (
                      <Row
                        key={id}
                        title={t("approvalPending")}
                        detail={approvals.find((a) => a.sessionId === id && !a.roomId)?.summary}
                        icon="alert-circle"
                        onPress={() => onOpenSession(id)}
                      />
                    ))}
                  </>
                ) : undefined
              }
              renderItem={({ item }) => (
                <HomeRow
                  row={item}
                  current={current}
                  unread={app.unreadSessionIds.has(item.session.id)}
                  disabled={!current}
                  onPress={() => onOpenSession(item.session.id)}
                />
              )}
              ListEmptyComponent={
                current && !(showPending && count > 0) ? (
                  <View style={styles.empty}>
                    {app.loading.sessions ? (
                      <ReadStatus busy text={t("loadingSessions")} />
                    ) : (
                      <>
                        <Feather
                          name={filter.tab === "waiting" ? "check-circle" : "message-circle"}
                          color={colors.muted}
                          size={26}
                        />
                        <Text style={ui.muted}>
                          {filter.query.trim()
                            ? t("noMatchingSessions")
                            : filter.tab === "waiting"
                              ? t("homeNoWaiting")
                              : filter.tab === "running"
                                ? t("homeNoRunning")
                                : t("noSessions")}
                        </Text>
                        {(!unscoped || filter.tab !== "all") && (
                          <Pressable
                            accessibilityRole="button"
                            style={ui.ghostButton}
                            onPress={() => onFilter(initialHome)}
                          >
                            <Text style={styles.link}>{t("homeReset")}</Text>
                          </Pressable>
                        )}
                      </>
                    )}
                  </View>
                ) : undefined
              }
              onEndReached={unscoped && filter.tab === "all" ? more : undefined}
              ListFooterComponent={
                items.length > 0 && app.loading.sessions && !pulling ? (
                  <ReadStatus busy text={t("loadingMoreSessions")} />
                ) : current && app.sessionsHasMore ? (
                  <Pressable
                    accessibilityRole="button"
                    style={styles.load}
                    onPress={more}
                    disabled={!canPage}
                  >
                    <Text style={styles.link}>{t("loadMoreSessions")}</Text>
                  </Pressable>
                ) : undefined
              }
            />
          )}
          <View style={styles.footer}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(external ? "newTerminalChat" : "newChat")}
              accessibilityState={{ disabled: !canCreate }}
              disabled={!canCreate}
              onPress={() => {
                if (external) return onNewCli(selected);
                if (filter.project === undefined && projects.length) setChoose("create");
                else onCreate(selected ?? null);
              }}
              style={({ pressed }) => [styles.newChat, (!canCreate || pressed) && styles.dim]}
            >
              <Feather name={external ? "terminal" : "edit"} size={18} color={colors.accentText} />
              <Text style={ui.buttonText}>{t(external ? "newTerminalChat" : "newChat")}</Text>
            </Pressable>
          </View>
          {choose && (
            <WorkbenchSheet
              title={t(choose === "filter" ? "homeProjects" : "homeLocation")}
              subtitle={deviceName}
              side="full"
              onClose={() => setChoose(undefined)}
            >
              {choose === "filter" && (
                <Row
                  icon="layers"
                  title={t("homeProjects")}
                  onPress={() => {
                    setChoose(undefined);
                    onFilter({ ...filter, project: undefined });
                  }}
                />
              )}
              <ProjectList
                online={choose === "filter" || current}
                projects={projects}
                onOpen={pick}
                onUnassigned={() => pick(null)}
              />
            </WorkbenchSheet>
          )}
        </>
      )}
    </View>
  );
}

export function ProjectList({
  onUnassigned,
  projects,
  online,
  onOpen,
  selectedPath,
  onSelectionHidden,
}: {
  onSelectionHidden?: () => void;
  onUnassigned?: () => void;
  projects: MobileProjectMeta[];
  online: boolean;
  onOpen: (project: MobileProjectMeta) => void;
  selectedPath?: string;
}) {
  const { t } = usePhoneLanguage();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const matches = (p: MobileProjectMeta, term: string) =>
    [p.name, p.path].some((value) => value?.toLowerCase().includes(term));
  const filtered = needle ? projects.filter((p) => matches(p, needle)) : projects;
  return (
    <KeyboardAvoidingBox style={{ flex: 1 }}>
      {projects.length > 5 || query ? (
        <View style={styles.search}>
          <SessionSearch
            label={t("searchProject")}
            placeholder={t("searchProject")}
            value={query}
            onChange={(next) => {
              setQuery(next);
              // Never start a CLI in a project that vanished from the search results.
              const selected = selectedPath && projects.find((p) => p.path === selectedPath);
              if (selected && !matches(selected, next.trim().toLowerCase())) onSelectionHidden?.();
            }}
          />
        </View>
      ) : null}
      <FlatList
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        key={needle}
        ListHeaderComponent={
          onUnassigned && !needle ? (
            <Row
              title={t("noProject")}
              icon="message-square"
              disabled={!online}
              onPress={onUnassigned}
            />
          ) : undefined
        }
        data={filtered}
        keyExtractor={(p) => p.id ?? p.path}
        contentContainerStyle={styles.content}
        renderItem={({ item }) => {
          const choose = () => {
            Keyboard.dismiss();
            onOpen(item);
          };
          if (onUnassigned)
            return (
              <Row
                title={item.name || item.path}
                detail={item.path}
                disabled={!online}
                onPress={choose}
              />
            );
          const selected = selectedPath === item.path;
          return (
            <Pressable
              accessibilityRole="radio"
              accessibilityLabel={item.name || item.path}
              accessibilityState={{ checked: selected, disabled: !online }}
              aria-checked={selected}
              disabled={!online}
              style={[styles.row, selected && { backgroundColor: colors.userBubble }]}
              onPress={choose}
            >
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={ui.text} numberOfLines={1}>
                  {item.name || item.path}
                </Text>
                {item.name && (
                  <Text style={ui.muted} numberOfLines={2} ellipsizeMode="middle">
                    {item.path}
                  </Text>
                )}
              </View>
              {selected && <Feather name="check" size={18} color={colors.accent} />}
            </Pressable>
          );
        }}
        ListEmptyComponent={
          <Text style={ui.muted}>
            {needle
              ? t("searchNoResults")
              : online
                ? t("firstProjectHint")
                : t("connectToSeeProjects")}
          </Text>
        }
      />
    </KeyboardAvoidingBox>
  );
}

const styles = StyleSheet.create({
  home: { flex: 1, backgroundColor: colors.panel },
  top: { ...ui.row, paddingHorizontal: 9, minHeight: 46 },
  device: {
    ...ui.row,
    gap: 9,
    paddingLeft: 7,
    paddingRight: 6,
    minHeight: 44,
    flexShrink: 1,
    maxWidth: "70%",
  },
  dot: {
    width: 11,
    height: 11,
    backgroundColor: colors.ok,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: colors.panel,
    position: "absolute",
    bottom: 0,
    right: -3,
  },
  host: { color: colors.text, fontSize: 15, fontWeight: "600", flexShrink: 1 },
  icon: { width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
  heading: {
    ...ui.row,
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingBottom: 2,
    gap: 8,
  },
  headline: { color: colors.text, fontSize: 23, fontWeight: "700", letterSpacing: -0.5 },
  scope: { ...ui.row, flexShrink: 1, gap: 5, minHeight: 44 },
  link: { fontSize: 14, fontWeight: "500", color: colors.accent, flexShrink: 1 },
  rail: {
    ...ui.row,
    marginHorizontal: 14,
    marginBottom: 3,
    padding: 3,
    borderRadius: 13,
    backgroundColor: colors.panelAlt,
  },
  tab: {
    ...ui.row,
    flex: 1,
    gap: 5,
    minHeight: 36,
    paddingHorizontal: 4,
    borderRadius: 12,
    justifyContent: "center",
  },
  tabLabel: { fontSize: 14, color: colors.muted, flexShrink: 1 },
  active: {
    backgroundColor: colors.panel,
    shadowColor: "#10102a",
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08,
    shadowRadius: 3,
    elevation: 1,
  },
  selectedLabel: { fontWeight: "600", color: colors.text },
  count: {
    fontSize: 12,
    fontWeight: "700",
    color: colors.warn,
    backgroundColor: colors.warn + "1a",
    borderRadius: 7,
    paddingHorizontal: 5,
    paddingVertical: 1,
    overflow: "hidden",
  },
  search: { marginHorizontal: 18, marginBottom: 10 },
  thread: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    paddingHorizontal: 15,
    minHeight: 60,
  },
  pressed: { backgroundColor: colors.panelAlt },
  avatar: {
    width: 34,
    height: 34,
    marginTop: 12,
    borderRadius: 11,
    justifyContent: "center",
    alignItems: "center",
  },
  unread: {
    position: "absolute",
    right: -2,
    top: -2,
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: colors.panel,
    backgroundColor: colors.primary,
  },
  info: {
    flex: 1,
    borderColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
    gap: 2,
  },
  line: { ...ui.row, gap: 8 },
  badge: { ...ui.row, gap: 4 },
  title: { flex: 1, fontSize: 15, lineHeight: 21, fontWeight: "600", color: colors.text },
  preview: { fontSize: 13, lineHeight: 18, color: colors.muted },
  small: { fontSize: 12, lineHeight: 17, color: colors.muted },
  empty: { alignItems: "center", paddingVertical: 45, gap: 12, paddingHorizontal: 20 },
  load: { minHeight: 52, justifyContent: "center", alignItems: "center" },
  footer: { paddingVertical: 6, paddingHorizontal: 14 },
  newChat: { ...ui.button, ...ui.row, minHeight: 44, gap: 8, borderRadius: 13 },
  content: { padding: 16, gap: 12, paddingBottom: 36 },
  dim: { opacity: 0.65 },
  row: {
    backgroundColor: colors.panel,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 48,
  },
});
