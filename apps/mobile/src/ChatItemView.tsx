import { usePhoneLanguage } from "./phone-language";
import { memo, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import type { MobileHistoryDetail } from "@cjhyy/code-shell-core";
import type { ChatItem } from "@codeshell/web/lib/streamReducer";
import { colors, ui } from "./theme";
import { MarkdownBody } from "./MarkdownBody";
import { groupToolActivity } from "@codeshell/account-ui/toolActivityGroups";
import { foldToolDisplayRecords } from "@codeshell/account-ui/toolDisplayRecords";

export function transcriptRows(items: ChatItem[]) {
  return foldToolDisplayRecords(groupToolActivity(items));
}
export type TranscriptRow = ReturnType<typeof transcriptRows>[number];

type Loader = (reference: string) => Promise<MobileHistoryDetail>;

function Detail({
  reference,
  load,
  children,
}: {
  reference?: string;
  load?: Loader;
  children: (value?: MobileHistoryDetail) => React.ReactNode;
}) {
  const [detail, setDetail] = useState<MobileHistoryDetail>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!reference) return;
    let active = true;
    setDetail(undefined);
    setError("");
    void Promise.resolve()
      .then(() => {
        if (!active) return;
        if (!load) throw new Error("当前连接无法读取详情。");
        return load(reference);
      })
      .then(
        (v) => {
          if (active && v) setDetail(v);
        },
        (e) => {
          if (active) setError(e instanceof Error ? e.message : "读取详情失败。");
        },
      );
    return () => {
      active = false;
    };
  }, [reference, load, attempt]);
  if (!reference || detail) return <>{children(detail)}</>;
  if (error)
    return (
      <View>
        <Text style={ui.muted}>{error}</Text>
        <Pressable accessibilityRole="button" onPress={() => retry((n) => n + 1)}>
          <Text style={styles.action}>重试读取详情</Text>
        </Pressable>
      </View>
    );
  return (
    <Text style={ui.muted} accessibilityLiveRegion="polite">
      正在读取详情…
    </Text>
  );
}

function LongText({
  text,
  code = false,
  markdown,
}: {
  text: string;
  code?: boolean;
  markdown?: boolean;
}) {
  const [length, setLength] = useState(4800);
  return (
    <>
      {markdown !== undefined ? (
        <MarkdownBody text={text.slice(0, length)} done={markdown} />
      ) : (
        <Text selectable style={code ? styles.toolResult : ui.text}>
          {text.slice(0, length)}
        </Text>
      )}
      {text.length > length && (
        <Pressable accessibilityRole="button" onPress={() => setLength((n) => n + 4800)}>
          <Text style={styles.action}>显示更多</Text>
        </Pressable>
      )}
    </>
  );
}

const TOOL_OUTCOME_LABELS = {
  completed: "complete",
  failed: "failed",
  denied: "toolDenied",
  skipped: "toolSkipped",
  cancelled: "toolCancelled",
} as const;

function ToolCard({ item, load }: { item: Extract<ChatItem, { kind: "tool" }>; load?: Loader }) {
  const [open, setOpen] = useState(false);
  const { t } = usePhoneLanguage();
  const outcomeLabel = item.executionOutcome && TOOL_OUTCOME_LABELS[item.executionOutcome];
  const status = !item.done
    ? t("running")
    : outcomeLabel
      ? t(outcomeLabel)
      : item.error
        ? t("failed")
        : t("complete");

  const summary =
    item.summary ||
    ["command", "file_path", "path", "pattern", "url", "query", "description"]
      .map((k) => item.args?.[k])
      .find((v) => typeof v === "string");
  return (
    <View style={styles.tool}>
      <Pressable
        style={[ui.row, { minHeight: 38, gap: 7 }]}
        accessibilityRole="button"
        accessibilityLabel={t("toolStatus", { name: item.name, status })}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
      >
        {!item.done ? (
          <ActivityIndicator size="small" color={colors.muted} style={styles.toolIcon} />
        ) : (
          <Feather
            name={item.error ? "x-circle" : "check"}
            size={14}
            color={item.error ? colors.err : colors.muted}
            style={styles.toolIcon}
          />
        )}
        <Text numberOfLines={1} style={[ui.muted, { color: colors.text, fontWeight: "500" }]}>
          {item.name}
        </Text>
        <Text numberOfLines={1} style={[ui.muted, styles.toolSummary]}>
          {typeof summary === "string" ? summary : ""}
        </Text>
        <Feather name={open ? "chevron-up" : "chevron-right"} size={14} color={colors.muted} />
      </Pressable>
      {open && (
        <Detail key={item.detailRef ?? "inline"} reference={item.detailRef} load={load}>
          {(detail) => {
            const args = detail ? detail.args : item.args;
            const result = detail ? detail.result : item.result;
            return (
              <View style={{ gap: 6, paddingBottom: 8 }}>
                {args && Object.keys(args).length > 0 && (
                  <>
                    <Text style={ui.muted}>参数</Text>
                    <LongText text={JSON.stringify(args, null, 2)} code />
                  </>
                )}
                <Text style={ui.muted}>结果</Text>
                <LongText code text={result || (item.done ? "无文本输出" : "等待工具返回…")} />
              </View>
            );
          }}
        </Detail>
      )}
    </View>
  );
}

function CollapsedText({
  text,
  reference,
  load,
  reasoning = false,
  markdown,
}: {
  text: string;
  reference?: string;
  load?: Loader;
  reasoning?: boolean;
  markdown?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const body =
    markdown !== undefined ? (
      <MarkdownBody text={text} done={markdown} />
    ) : (
      <Text style={ui.text} selectable>
        {text}
      </Text>
    );
  if (!reference && !reasoning) return body;
  return (
    <View>
      {!reasoning && !open && body}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
      >
        <Text style={styles.action} numberOfLines={1}>
          {open ? "收起" : reasoning ? "思考 · " + text : "查看完整消息"}
        </Text>
      </Pressable>
      {open && (
        <Detail key={reference ?? "inline"} reference={reference} load={load}>
          {(d) => (
            <LongText text={(reasoning ? d?.reasoning : d?.text) ?? text} markdown={markdown} />
          )}
        </Detail>
      )}
    </View>
  );
}

function ToolGroup({
  items,
  load,
}: {
  items: Extract<ChatItem, { kind: "tool" }>[];
  load?: Loader;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <Pressable
        style={[ui.row, styles.group]}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
      >
        <Feather name="layers" size={15} color={colors.muted} />
        <Text style={[ui.muted, { flex: 1 }]}>已完成 {items.length} 次工具调用</Text>
        <Feather name={open ? "chevron-up" : "chevron-down"} size={15} color={colors.muted} />
      </Pressable>
      {open && items.map((item) => <ToolCard key={item.id} item={item} load={load} />)}
    </View>
  );
}

export const ChatItemView = memo(function ChatItemView({
  item,
  load,
}: {
  item: TranscriptRow;
  load?: Loader;
}) {
  const { t } = usePhoneLanguage();
  switch (item.kind) {
    case "tool_group":
    case "tool_records":
      return <ToolGroup items={item.items} load={load} />;
    case "user":
      return (
        <View style={styles.userWrap}>
          <View style={styles.userBubble}>
            {item.text || item.textDetailRef ? (
              <CollapsedText text={item.text} reference={item.textDetailRef} load={load} />
            ) : null}
            {item.attachments?.map((attachment, index) => (
              <View key={index} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Feather name="paperclip" size={14} color={colors.muted} />
                <Text style={[ui.muted, { flexShrink: 1 }]} numberOfLines={2}>
                  {attachment.name}
                </Text>
              </View>
            ))}
          </View>
        </View>
      );
    case "assistant":
      if (!item.text && !item.reasoning && !item.textDetailRef && !item.reasoningDetailRef) {
        return item.done ? null : <Text style={[ui.muted, styles.block]}>…</Text>;
      }
      return (
        <View style={styles.block}>
          {item.agentId ? <Text style={styles.agentTag}>{t("subtask")}</Text> : null}
          {item.reasoning || item.reasoningDetailRef ? (
            <CollapsedText
              reasoning
              text={item.reasoning}
              reference={item.reasoningDetailRef}
              load={load}
            />
          ) : null}
          {item.text || item.textDetailRef ? (
            <CollapsedText
              markdown={item.done}
              text={item.text}
              reference={item.textDetailRef}
              load={load}
            />
          ) : null}
        </View>
      );
    case "tool":
      return <ToolCard item={item} load={load} />;
    case "subagent":
      return (
        <View style={styles.tool}>
          <View style={ui.row}>
            <Text style={styles.toolName} numberOfLines={1}>
              {item.label}
            </Text>
            <Text style={[styles.toolStatus, { color: colors.muted }]}>{item.status}</Text>
          </View>
          {item.error ? <Text style={{ color: colors.err }}>{item.error}</Text> : null}
          {item.text ? (
            <Text style={ui.muted} numberOfLines={4}>
              {item.text}
            </Text>
          ) : null}
        </View>
      );
    case "system":
      return <Text style={[ui.muted, styles.system]}>{item.text}</Text>;
    case "system_error":
      return <Text style={[styles.system, { color: colors.err }]}>{item.text}</Text>;
    default:
      return null;
  }
});

const styles = StyleSheet.create({
  action: { color: colors.link, fontSize: 13, paddingVertical: 8 },
  block: { paddingHorizontal: 16, paddingVertical: 8 },
  userWrap: { alignItems: "flex-end", paddingHorizontal: 14, paddingVertical: 8 },
  userBubble: {
    backgroundColor: colors.userBubble,
    borderRadius: 20,
    paddingHorizontal: 14,
    paddingVertical: 10,
    maxWidth: "85%",
  },
  // Tool calls read as quiet activity lines, not cards, so the answer text
  // stays the visual focus; the raw arguments and output open on demand.
  tool: {
    marginHorizontal: 16,
    marginVertical: 1,
    gap: 4,
  },
  group: { minHeight: 44, marginHorizontal: 16, gap: 8 },
  toolIcon: { width: 16 },
  toolSummary: { flex: 1, fontFamily: "Menlo", fontSize: 12 },
  toolName: { color: colors.text, fontSize: 14, fontWeight: "600", flex: 1 },
  toolStatus: { fontSize: 12, marginLeft: 8 },
  toolResult: {
    color: colors.text,
    backgroundColor: colors.panel,
    borderRadius: 10,
    padding: 10,
    overflow: "hidden",
    fontFamily: "Menlo",
    fontSize: 12,
    lineHeight: 17,
    marginTop: 6,
  },
  reasoning: { marginBottom: 4 },
  agentTag: { color: colors.link, fontSize: 12, marginBottom: 2 },
  system: { textAlign: "center", paddingHorizontal: 16, paddingVertical: 6, fontSize: 12 },
});
