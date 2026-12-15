import Feather from "@expo/vector-icons/Feather";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Keyboard, Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ActivityBar, ActivityTabs, stamp, styles, useCopy } from "./ActivityUI";
import { ReadStatus } from "./ReadStatus";
import { SessionSearch } from "./SessionSearch";
import { colors, ui } from "./theme";

type Browser = NonNullable<RemoteApp["roomBrowser"]>;
type Room = Browser["list"]["rooms"][number];
type Detail = NonNullable<Browser["detail"]>;
type Entry = Detail["entries"][number];
const provider = (room: Room) => (room.kind === "codex" ? "Codex" : "Claude Code");
// Distinguish identical names even when the project and provider also match.
function roomLocations(rooms: readonly Room[]) {
  const matches = new Map<string, string[]>();
  const key = (r: Room) => JSON.stringify([r.kind, r.name, r.project?.name || r.cwd]);
  for (const r of rooms) {
    if (!r.duplicateName) continue;
    const group = matches.get(key(r)) ?? [];
    group.push(r.roomId);
    matches.set(key(r), group);
  }
  const numbers = new Map<string, string>();
  for (const ids of matches.values()) {
    if (ids.length > 1) ids.sort().forEach((id, i) => numbers.set(id, " · #" + (i + 1)));
  }
  return (room: Room) => (room.project?.name || room.cwd) + (numbers.get(room.roomId) ?? "");
}

export function RoomLibrary({ browser, online }: { browser: Browser; online: boolean }) {
  const tr = useCopy();
  const { list, detail, close } = browser;
  const [query, search] = useState("");
  const [filter, select] = useState<"all" | Room["kind"]>("all");
  const [removed, setRemoved] = useState<string>();
  useEffect(() => {
    if (detail?.phase === "removed") {
      setRemoved(detail.roomId);
      close();
    }
  }, [close, detail?.phase, detail?.roomId]);
  const location = useMemo(() => roomLocations(list.rooms), [list.rooms]);
  const rows = useMemo(() => {
    const term = query.trim().toLowerCase();
    return list.rooms.filter(
      (room) =>
        (filter === "all" || room.kind === filter) &&
        [room.name, location(room), provider(room)].some((field) =>
          field.toLowerCase().includes(term),
        ),
    );
  }, [list.rooms, filter, query, location]);
  const active = list.rooms.find((r) => r.roomId === detail?.roomId);
  const busy = list.status === "loading";
  const stale = !online || list.stale;
  const error = online && list.status === "error";
  const status = {
    running: tr("运行中", "Running"),
    observing: tr("观察中", "Observing"),
    closed: tr("已关闭", "Closed"),
  };
  const blocked = stale || list.status !== "ready";
  return (
    <View style={{ flex: 1 }}>
      <View
        style={active ? styles.hidden : { flex: 1 }}
        pointerEvents={active ? "none" : "auto"}
        aria-hidden={!!active}
        importantForAccessibility={active ? "no-hide-descendants" : "auto"}
      >
        <View style={{ paddingHorizontal: 14, paddingTop: 12 }}>
          <SessionSearch
            label={tr("搜索房间", "Search rooms")}
            placeholder={tr("搜索房间或项目", "Room or project")}
            value={query}
            onChange={search}
          />
        </View>
        <ActivityTabs
          choices={[
            ["all", tr("全部", "All")],
            ["claude-code", "Claude Code"],
            ["codex", "Codex"],
          ]}
          selected={filter}
          onSelect={select}
        />
        <ActivityBar
          label={
            !online
              ? tr("离线 · 可能过期", "Offline · May be stale")
              : list.stale
                ? tr("等待新目录 · 可能过期", "Waiting for catalog · May be stale")
                : tr("只读", "Read only") + " · " + rows.length
          }
          busy={busy}
          refresh={online && !error ? browser.refreshList : undefined}
        />
        {error && (
          <ReadStatus
            text={tr("房间目录同步失败", "Catalog update failed")}
            retry={browser.refreshList}
          />
        )}
        {removed && !list.rooms.some((room) => room.roomId === removed) && (
          <ReadStatus text={tr("该房间已从目录移除。", "Room removed from catalog.")} />
        )}
        <FlatList
          data={rows}
          keyExtractor={(item) => item.roomId}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            error || !online ? undefined : blocked ? (
              <ReadStatus busy text={tr("正在同步房间…", "Loading rooms…")} />
            ) : (
              <ReadStatus
                text={
                  list.rooms.length
                    ? tr("没有匹配的房间", "No matching rooms")
                    : tr("暂无房间", "No rooms")
                }
              />
            )
          }
          renderItem={({ item }) => {
            const pending = item.pendingApprovals;
            const unread = item.unreadCount;
            const attention = [
              unread ? unread + tr(" 未读", " unread") : "",
              stale || !pending.known
                ? tr("审批未知", "Approvals unknown")
                : pending.count
                  ? pending.count + tr(" 待审批", " pending")
                  : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={[
                  provider(item),
                  item.name,
                  location(item),
                  status[item.status],
                  attention,
                  stamp(item.lastActivityAt),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                disabled={blocked}
                onPress={() => {
                  Keyboard.dismiss();
                  setRemoved(undefined);
                  browser.open(item.roomId);
                }}
                style={styles.item}
              >
                <View style={styles.between}>
                  <Text style={[styles.meta, { fontWeight: "600", color: colors.accent }]}>
                    {provider(item)}
                  </Text>
                  <Text style={styles.meta}>{stamp(item.lastActivityAt)}</Text>
                </View>
                <View style={styles.between}>
                  <Text style={styles.title} numberOfLines={2}>
                    {item.name}
                  </Text>
                  {!blocked && <Feather name="chevron-right" size={17} color={colors.muted} />}
                </View>
                <Text style={styles.meta} numberOfLines={1} ellipsizeMode="middle">
                  {location(item)}
                </Text>
                <View style={[ui.row, { gap: 10, flexWrap: "wrap" }]}>
                  <Text
                    style={[
                      styles.meta,
                      item.status === "running" && !stale && { color: colors.ok },
                    ]}
                  >
                    {status[item.status]}
                  </Text>
                  {!!attention && (
                    <Text
                      style={[
                        styles.meta,
                        !stale && (unread || pending.known) ? { color: colors.warn } : null,
                      ]}
                    >
                      {attention}
                    </Text>
                  )}
                </View>
              </Pressable>
            );
          }}
        />
      </View>
      {active && detail && (
        <RoomLog
          key={active.roomId}
          room={active}
          detail={detail}
          online={online}
          browser={browser}
        />
      )}
    </View>
  );
}

function RoomLog({
  room,
  detail,
  online,
  browser,
}: {
  room: Room;
  detail: Detail;
  online: boolean;
  browser: Browser;
}) {
  const tr = useCopy();
  const list = useRef<FlatList<Entry>>(null);
  const rows = useMemo(() => detail.entries.slice().reverse(), [detail.entries]);
  const [away, setAway] = useState(false);
  const waiting = browser.list.stale || browser.list.status === "idle";
  const offline = !online || detail.phase === "offline";
  const unsupported = detail.phase === "unsupported";
  const failed = detail.phase === "error" || unsupported;
  const busy = detail.phase === "loading" || detail.refreshing;
  const gap = detail.newerAvailable;
  const catalogueFailed = browser.list.status === "error" && waiting;
  return (
    <View style={ui.screen}>
      <ActivityBar
        label={provider(room) + tr(" · 仅房间记录", " · Room log only")}
        busy={busy}
        refresh={!offline && !failed && !waiting && !gap ? browser.refresh : undefined}
      />
      {detail.omittedBefore > 0 && (
        <Text style={styles.note}>
          {tr("未显示更早的记录", "Earlier entries omitted") + " · " + detail.omittedBefore}
        </Text>
      )}
      {(offline || waiting || detail.stale) && (
        <Text style={[styles.note, { color: colors.warn }]}>
          {offline
            ? tr("已离线，记录可能过期。", "Offline. History may be stale.")
            : waiting
              ? tr("等待新目录，记录可能过期。", "Awaiting catalog. History may be stale.")
              : tr("记录尚未核实，可能过期。", "Unverified update. History may be stale.")}
        </Text>
      )}
      {!offline && catalogueFailed ? (
        <ReadStatus
          text={tr("目录同步失败", "Catalog update failed")}
          retry={browser.refreshList}
        />
      ) : !offline && !waiting && failed ? (
        <ReadStatus
          text={
            unsupported
              ? tr("此电脑不支持完整房间记录。", "Full room history unsupported.")
              : tr("读取房间记录失败。", "Could not read history.")
          }
          retry={browser.refresh}
        />
      ) : !offline && busy && (!rows.length || detail.slow) ? (
        <ReadStatus
          busy
          text={
            detail.slow
              ? tr("读取较慢，正在等待电脑…", "Still waiting for this computer…")
              : tr("正在读取房间记录…", "Loading room history…")
          }
        />
      ) : null}
      <FlatList
        ref={list}
        inverted
        contentContainerStyle={{ flexGrow: 1, justifyContent: "flex-end" }}
        data={rows}
        keyExtractor={(entry) => String(entry.seq)}
        maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 40 }}
        onScroll={(event) => setAway(event.nativeEvent.contentOffset.y > 80)}
        scrollEventThrottle={80}
        ListEmptyComponent={
          detail.phase === "ready" ? (
            <ReadStatus text={tr("暂无房间记录", "No room history")} />
          ) : undefined
        }
        renderItem={({ item }) => <LogEntry entry={item} />}
      />
      {!offline && !waiting && gap && !failed ? (
        <Pressable
          accessibilityRole="button"
          style={styles.action}
          onPress={browser.refresh}
          disabled={busy}
        >
          <Text style={ui.ghostText}>
            {tr("记录有缺口 · 读取更新", "Gap in log · Load updates")}
          </Text>
        </Pressable>
      ) : (
        away && (
          <Pressable
            accessibilityRole="button"
            style={styles.action}
            onPress={() => list.current?.scrollToOffset({ offset: 0 })}
          >
            <Text style={ui.ghostText}>{tr("回到最新", "Jump to latest")}</Text>
          </Pressable>
        )
      )}
    </View>
  );
}

const LogEntry = memo(function LogEntry({ entry }: { entry: Entry }) {
  const tr = useCopy();
  const labels = {
    user: tr("用户", "User"),
    assistant: tr("助手", "Assistant"),
    tool: tr("工具", "Tool"),
    toolResult: tr("工具结果", "Tool result"),
    turnEnd: tr("回合结束", "Turn ended"),
    status: tr("状态", "Status"),
    exit: tr("已退出", "Exited"),
    error: tr("错误", "Error"),
    other: tr("其他记录", "Other entry"),
  };
  const body =
    "text" in entry
      ? entry.text
      : entry.kind === "tool"
        ? [entry.toolName, entry.summary].filter(Boolean).join(" · ")
        : entry.kind === "toolResult"
          ? entry.summary
          : entry.kind === "turnEnd"
            ? entry.reason
            : entry.kind === "exit"
              ? entry.code?.toString()
              : undefined;
  const error = entry.kind === "error" || (entry.kind === "toolResult" && entry.isError);
  return (
    <View style={styles.item}>
      <View style={styles.between}>
        <Text
          style={[
            styles.meta,
            { color: error ? colors.err : entry.kind === "user" ? colors.accent : colors.muted },
          ]}
        >
          {labels[entry.kind]}
        </Text>
        <Text style={styles.meta}>{stamp(entry.ts)}</Text>
      </View>
      {!!body && (
        <Text selectable style={ui.chatText}>
          {body}
        </Text>
      )}
      {entry.kind === "user" && !!entry.attachments?.length && (
        <Text style={styles.meta}>{entry.attachments.map((a) => a.name).join(" · ")}</Text>
      )}
    </View>
  );
});
