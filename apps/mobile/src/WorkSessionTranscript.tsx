import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { SessionOutputPage } from "@cjhyy/code-shell-core/session-v2";
import { WorkSessionAttachment } from "./WorkSessionAttachment";
import { MarkdownBody } from "./MarkdownBody";
import { LatestMessageButton } from "./HistoryPaging";
import { useInvertedChatScroll } from "./inverted-chat-scroll";
import { colors, ui } from "./theme";

type Read = NonNullable<RemoteApp["workSessionRead"]>;
type Selection = NonNullable<Read["selection"]>;
type Item = SessionOutputPage["items"][number];

const errors = {
  gap: "会话记录存在缺口。",
  expired: "上次读取位置已过期。",
  invalid_cursor: "上次读取位置无法验证。",
  unavailable: "电脑暂时无法读取会话记录。",
} as const;

const itemLabels: Record<string, string> = {
  session_user_message: "你",
  steer_injected: "你",
  text_delta: "回复片段",
  assistant_message: "回复",
  tool_use_start: "调用工具",
  tool_use_result: "工具结果",
  session_started: "开始一轮",
  turn_complete: "本轮结束",
  large_output: "大型输出",
};

export function WorkSessionTranscript({ read, selection }: { read: Read; selection?: Selection }) {
  const list = useRef<FlatList<Item>>(null);
  const [visible, setVisible] = useState<ReadonlySet<string>>(() => new Set());
  const onViewableItemsChanged = useRef(({ viewableItems }: { viewableItems: { item: Item }[] }) =>
    setVisible(new Set(viewableItems.map(({ item }) => item.itemId))),
  ).current;
  const scroll = useInvertedChatScroll();
  const live = selection?.output;
  const history = selection?.history;
  const output = history ?? live;
  const journal = output?.journal;
  const historicalPage = history && journal?.status === "ok" ? journal : undefined;
  const earlier = historicalPage ? historicalPage.earlier : !!live?.historyBefore;
  const rows = useMemo(() => [...(output?.items ?? [])].reverse(), [output?.items]);
  const messages = useMemo(() => {
    const byId = new Map<string, Item>();
    const deltas = new Map<string, Item>();
    for (const item of output?.items ?? []) {
      if (!item.turnId || item.source.agentId || !item.preview) continue;
      if (item.kind === "text_delta") {
        const previous = deltas.get(item.turnId);
        deltas.set(item.turnId, item);
        byId.set(item.itemId, {
          ...item,
          preview: (
            (previous ? (byId.get(previous.itemId)?.preview ?? "") : "") + item.preview
          ).slice(-65536),
        });
        if (previous) byId.delete(previous.itemId);
      }
      if (item.kind === "assistant_message" || item.kind === "turn_complete") {
        const previous = deltas.get(item.turnId);
        if (previous) byId.delete(previous.itemId);
        deltas.delete(item.turnId);
      }
    }
    return byId;
  }, [output?.items]);
  const phase = selection?.phase ?? read.status ?? "loading";
  if (phase === "loading")
    return <ActivityIndicator accessibilityLabel="正在读取工作会话" color={colors.muted} />;
  if (phase === "upgrade" || phase === "denied" || phase === "error" || phase === "disconnected") {
    const message = {
      upgrade: "会话读协议不匹配，请升级手机和电脑到配套版本。",
      denied: "工作会话授权已结束，请核对电脑、设备与项目授权。",
      error: "暂时无法读取工作会话。可点「加载最新内容」重试。",
      disconnected: "连接恢复后继续读取工作会话。",
    }[phase];
    return (
      <Text accessibilityRole="alert" style={ui.muted}>
        {message}
      </Text>
    );
  }
  if (selection?.coverage)
    return (
      <View style={{ flex: 1, gap: 8, padding: 12 }}>
        <Text style={ui.muted} accessibilityRole="alert">
          {errors[selection.coverage]}
        </Text>
        {selection.coverage !== "unavailable" && (
          <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={read.restart}>
            <Text style={ui.ghostText}>从电脑仍保留的记录重新读取</Text>
          </Pressable>
        )}
      </View>
    );
  return (
    <View style={{ flex: 1 }}>
      {((journal?.status === "ok" && journal.historicalGap) ||
        (live?.journal.status === "ok" && live.journal.historicalGap)) && (
        <Text style={ui.muted} accessibilityRole="alert">
          较早的会话记录已缺失，以下显示电脑仍保留的记录。
        </Text>
      )}
      <FlatList
        key={historicalPage?.through ?? "live"}
        ref={list}
        testID="work-session-transcript"
        inverted
        data={rows}
        keyExtractor={(item) => item.itemId}
        maintainVisibleContentPosition={scroll.maintainVisibleContentPosition}
        onScroll={scroll.onScroll}
        onViewableItemsChanged={onViewableItemsChanged}
        scrollEventThrottle={64}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={
          !historicalPage ? (
            <Text style={[ui.muted, { textAlign: "center", padding: 16 }]}>发一条消息开始</Text>
          ) : undefined
        }
        ListFooterComponent={
          earlier ? (
            <View style={{ gap: 8, padding: 12 }}>
              {selection?.historyError && (
                <Text accessibilityRole="alert" style={ui.muted}>
                  {selection.historyError === "error"
                    ? "暂时无法加载较早记录。"
                    : errors[selection.historyError]}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ busy: selection?.historyLoading }}
                disabled={selection?.historyLoading}
                onPress={read.loadEarlier}
                style={ui.ghostButton}
              >
                <Text style={ui.ghostText}>
                  {selection?.historyLoading ? "正在加载较早记录…" : "加载较早记录"}
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
        renderItem={({ item }) => {
          const turn = output?.turns.find((candidate) => candidate.turnId === item.turnId);
          const preview =
            item.kind === "text_delta" ? messages.get(item.itemId)?.preview : item.preview;
          const earlierReply =
            item.kind === "turn_complete" &&
            rows.some(
              (candidate) =>
                candidate.turnId === item.turnId &&
                candidate.kind === "assistant_message" &&
                candidate.preview === item.preview,
            );
          return (
            <WorkItem
              item={item}
              preview={earlierReply ? undefined : preview}
              status={turn?.sequence === item.sequence ? turn.status : undefined}
              readItem={read.readItem}
              visible={visible.has(item.itemId)}
            />
          );
        }}
      />
      {(historicalPage || scroll.scrolledUp) && (
        <LatestMessageButton
          onPress={() => {
            if (historicalPage) {
              scroll.reset();
              read.showLatest();
            } else {
              list.current?.scrollToOffset({ offset: 0, animated: true });
            }
          }}
        />
      )}
    </View>
  );
}

function WorkItem({
  item,
  preview,
  status,
  readItem,
  visible,
}: {
  item: Item;
  preview?: string;
  status?: SessionOutputPage["state"]["status"];
  readItem: Read["readItem"];
  visible: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<Awaited<ReturnType<Read["readItem"]>>>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const title = itemLabels[item.kind] ?? item.kind;
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: preview ? 8 : 3, gap: 4 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={"查看条目详情 · " + title}
        accessibilityState={{ expanded: open }}
        onPress={() => {
          setOpen(!open);
          if (open || detail || loading) return;
          setLoading(true);
          setFailed(false);
          void readItem(item.detail)
            .then(setDetail, () => setFailed(true))
            .finally(() => setLoading(false));
        }}
      >
        <Text style={ui.muted}>
          {title}
          {status?.kind === "unknown" ? " · 结果未知" : ""}
        </Text>
      </Pressable>
      {!!preview && <MarkdownBody text={preview} done={item.kind !== "text_delta"} />}
      {item.attachments?.map((attachment) => (
        <WorkSessionAttachment
          key={attachment.attachmentId}
          attachment={attachment}
          item={item.detail}
          visible={visible}
        />
      ))}
      {item.attachmentsUnavailable && (
        <Text style={ui.muted}>部分附件缺少可验证的历史归属，无法从此条目打开。</Text>
      )}
      {open &&
        (loading ? (
          <ActivityIndicator color={colors.muted} accessibilityLabel="正在读取条目详情" />
        ) : failed ? (
          <Text style={ui.muted}>未能读取条目详情。合上后可重试。</Text>
        ) : detail?.status === "ok" ? (
          <View style={{ borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10 }}>
            <Text selectable style={ui.muted}>
              {detail.text ?? "此条目没有公开的正文。"}
            </Text>
            {detail.truncated && <Text style={ui.muted}>详情达到读取上限。</Text>}
          </View>
        ) : detail ? (
          <Text style={ui.muted}>
            {detail.status === "missing" ? "条目已不存在。" : errors[detail.status]}
          </Text>
        ) : null)}
    </View>
  );
}
