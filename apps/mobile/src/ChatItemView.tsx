import { usePhoneLanguage } from "./phone-language";
import { memo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { ChatItem } from "@codeshell/web/lib/streamReducer";
import { colors, ui } from "./theme";
import { MarkdownBody } from "./MarkdownBody";

const TOOL_RESULT_PREVIEW = 600;
const TOOL_OUTCOME_LABELS = {
  completed: "complete",
  failed: "failed",
  denied: "toolDenied",
  skipped: "toolSkipped",
  cancelled: "toolCancelled",
} as const;

function summarizeArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  for (const key of ["command", "file_path", "path", "pattern", "url", "query", "description"]) {
    const value = args[key];
    if (typeof value === "string" && value) return value;
  }
  const text = JSON.stringify(args);
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

function ToolCard({ item }: { item: Extract<ChatItem, { kind: "tool" }> }) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  const detail = item.summary || summarizeArgs(item.args);
  const outcomeLabel = item.executionOutcome && TOOL_OUTCOME_LABELS[item.executionOutcome];
  const status = !item.done
    ? t("running")
    : outcomeLabel
      ? t(outcomeLabel)
      : item.error
        ? t("failed")
        : t("complete");
  const statusColor = !item.done ? colors.warn : item.error ? colors.err : colors.ok;
  const result = item.result ?? "";
  return (
    <Pressable
      style={styles.tool}
      onPress={() => setOpen((v) => !v)}
      accessibilityRole="button"
      accessibilityLabel={t("toolStatus", { name: item.name, status })}
    >
      <View style={ui.row}>
        <Text style={styles.toolName} numberOfLines={1}>
          {item.name}
        </Text>
        <Text style={[styles.toolStatus, { color: statusColor }]}>{status}</Text>
      </View>
      {detail ? (
        <Text style={ui.muted} numberOfLines={open ? undefined : 2}>
          {detail}
        </Text>
      ) : null}
      {open && result ? (
        <Text style={styles.toolResult} selectable>
          {result.length > TOOL_RESULT_PREVIEW * 10
            ? `${result.slice(0, TOOL_RESULT_PREVIEW * 10)}\n…`
            : result}
        </Text>
      ) : null}
    </Pressable>
  );
}

function Reasoning({ text }: { text: string }) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  return (
    <Pressable onPress={() => setOpen((v) => !v)} style={styles.reasoning}>
      <Text style={ui.muted} numberOfLines={open ? undefined : 1}>
        {open ? text : t("reasoning", { text: text.replace(/\s+/g, " ") })}
      </Text>
    </Pressable>
  );
}

export const ChatItemView = memo(function ChatItemView({ item }: { item: ChatItem }) {
  const { t } = usePhoneLanguage();
  switch (item.kind) {
    case "user":
      return (
        <View style={styles.userWrap}>
          <View style={styles.userBubble}>
            <Text style={ui.text} selectable>
              {item.text}
            </Text>
            {item.attachments?.length ? (
              <Text style={ui.muted}>{t("attachments", { count: item.attachments.length })}</Text>
            ) : null}
          </View>
        </View>
      );
    case "assistant":
      if (!item.text && !item.reasoning) {
        return item.done ? null : <Text style={[ui.muted, styles.block]}>…</Text>;
      }
      return (
        <View style={styles.block}>
          {item.agentId ? <Text style={styles.agentTag}>{t("subtask")}</Text> : null}
          {item.reasoning ? <Reasoning text={item.reasoning} /> : null}
          {item.text ? <MarkdownBody text={item.text} done={item.done} /> : null}
        </View>
      );
    case "tool":
      return <ToolCard item={item} />;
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
  block: { paddingHorizontal: 14, paddingVertical: 6 },
  userWrap: { alignItems: "flex-end", paddingHorizontal: 12, paddingVertical: 6 },
  userBubble: {
    backgroundColor: colors.userBubble,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 8,
    maxWidth: "88%",
  },
  tool: {
    marginHorizontal: 12,
    marginVertical: 4,
    padding: 10,
    borderRadius: 10,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    gap: 4,
  },
  toolName: { color: colors.text, fontSize: 14, fontWeight: "600", flex: 1 },
  toolStatus: { fontSize: 12, marginLeft: 8 },
  toolResult: {
    color: colors.text,
    fontFamily: "Menlo",
    fontSize: 12,
    lineHeight: 17,
    marginTop: 6,
  },
  reasoning: { marginBottom: 4 },
  agentTag: { color: colors.accent, fontSize: 12, marginBottom: 2 },
  system: { textAlign: "center", paddingHorizontal: 16, paddingVertical: 6, fontSize: 12 },
});
