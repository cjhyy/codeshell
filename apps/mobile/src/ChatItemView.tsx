import { Brand } from "./WorkspaceArt";
import { HistoryAttachment } from "./WorkSessionAttachment";
import { ChatImage, useChatScope } from "./ChatImage";
import type { PhoneMessageKey } from "./phone-messages";
import { usePhoneLanguage } from "./phone-language";
import { memo, useContext, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import type { MobileHistoryDetail } from "@cjhyy/code-shell-core";
import type { ChatItem, UserAttachmentSummary } from "@codeshell/web/lib/streamReducer";
import { colors, ui } from "./theme";
import { MarkdownBody } from "./MarkdownBody";
import {
  projectProcessActivity,
  type ProcessActivityGroup,
} from "@codeshell/account-ui/processActivityProjection";

import { readAskQuestions, type AskQuestionView } from "./ask-question";
import { RoomDetailContext, RoomToolDetail } from "./RoomToolDetail";

export type TranscriptRow = ChatItem | ProcessActivityGroup;
export function transcriptRows(items: ChatItem[], running = false): TranscriptRow[] {
  const rows: TranscriptRow[] = [];
  for (const row of projectProcessActivity(items, {
    running,
    groupToolErrors: true,
    standalone: (item) =>
      item.kind === "tool" &&
      !item.error &&
      (item.name === "AskUserQuestion" || !!item.browserTakeover),
  })) {
    if (row.kind === "answer") rows.push(...row.items);
    else if (row.kind === "browser-activity")
      rows.push({
        kind: "process",
        id: row.id,
        items: row.items,
        running: running && row.items.some((item) => !item.done),
      });
    else rows.push(row);
  }
  return rows;
}
export function transcriptKey(item: TranscriptRow) {
  return item.kind === "tool" && (item.sourceRunId || item.agentId)
    ? JSON.stringify([item.sourceRunId, item.agentId, item.id])
    : item.id;
}

type Loader = (reference: string) => Promise<MobileHistoryDetail>;
/** Set when the transcript is a read-only view of a CLI running elsewhere, so
 * an open question says where it must be answered. */
export type ObservedQuestionHint = "terminal" | "terminalThenTakeOver";

function Detail({
  reference,
  load,
  children,
}: {
  reference?: string;
  load?: Loader;
  children: (value?: MobileHistoryDetail) => React.ReactNode;
}) {
  const { t } = usePhoneLanguage();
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
        if (!load) throw new Error(t("detailsUnsupported"));
        return load(reference);
      })
      .then(
        (v) => {
          if (active && v) setDetail(v);
        },
        (e) => {
          if (active) setError(e instanceof Error ? e.message : t("couldNotLoadDetails"));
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
          <Text style={styles.action}>{t("retryLoadingDetails")}</Text>
        </Pressable>
      </View>
    );
  return (
    <Text style={ui.muted} accessibilityLiveRegion="polite">
      {t("loadingDetails")}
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
  const { t } = usePhoneLanguage();
  const [length, setLength] = useState(4800);
  return (
    <>
      {markdown !== undefined ? (
        <MarkdownBody text={text.slice(0, length)} done={markdown} />
      ) : (
        <Text selectable style={code ? styles.toolResult : ui.chatText}>
          {text.slice(0, length)}
        </Text>
      )}
      {text.length > length && (
        <Pressable accessibilityRole="button" onPress={() => setLength((n) => n + 4800)}>
          <Text style={styles.action}>{t("showMore")}</Text>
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
  const room = useContext(RoomDetailContext);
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
      {open && room && !item.detailRef && (
        <View style={{ gap: 6, paddingBottom: 8 }}>
          {item.args && Object.keys(item.args).length > 0 && (
            <>
              <Text style={ui.muted}>{t("arguments")}</Text>
              <LongText text={JSON.stringify(item.args, null, 2)} code />
            </>
          )}
          <RoomToolDetail item={item} source={room} />
        </View>
      )}
      {open && !(room && !item.detailRef) && (
        <Detail key={item.detailRef ?? "inline"} reference={item.detailRef} load={load}>
          {(detail) => {
            const args = detail ? detail.args : item.args;
            const result = detail ? detail.result : item.result;
            return (
              <View style={{ gap: 6, paddingBottom: 8 }}>
                {args && Object.keys(args).length > 0 && (
                  <>
                    <Text style={ui.muted}>{t("arguments")}</Text>
                    <LongText text={JSON.stringify(args, null, 2)} code />
                  </>
                )}
                <Text style={ui.muted}>{t("result")}</Text>
                <LongText
                  code
                  text={result || (item.done ? t("noTextOutput") : t("waitingForTheTool"))}
                />
              </View>
            );
          }}
        </Detail>
      )}
    </View>
  );
}

/** A Claude Code question stays open in the transcript: the questions and
 * their options are the content, not a collapsible parameter dump. */
function QuestionCard({
  item,
  questions,
  hint,
}: {
  item: Extract<ChatItem, { kind: "tool" }>;
  questions: AskQuestionView[];
  hint?: ObservedQuestionHint;
}) {
  const { t } = usePhoneLanguage();
  const status = !item.done
    ? t("questionWaiting")
    : item.error
      ? t("failed")
      : t("questionAnswered");
  return (
    <View style={[styles.tool, styles.question]}>
      <View style={[ui.row, { gap: 7 }]}>
        <Feather
          name={item.done ? (item.error ? "x-circle" : "check") : "help-circle"}
          size={14}
          color={item.error ? colors.err : item.done ? colors.muted : colors.link}
          style={styles.toolIcon}
        />
        <Text style={[ui.muted, { flex: 1 }]} numberOfLines={1}>
          {item.name} · {status}
        </Text>
      </View>
      {questions.map((q, index) => (
        <View key={index} style={{ gap: 4 }}>
          {q.header || q.multiSelect ? (
            <Text style={styles.questionHeader}>
              {[q.header, q.multiSelect ? t("questionMultiSelect") : undefined]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          ) : null}
          <Text selectable style={ui.text}>
            {q.question}
          </Text>
          {q.options.map((option, optionIndex) => (
            <View key={optionIndex} style={styles.questionOption}>
              <Text selectable style={[ui.text, { fontWeight: "500" }]}>
                {option.label}
              </Text>
              {option.description ? (
                <Text selectable style={ui.muted}>
                  {option.description}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ))}
      {!item.done && hint ? (
        <Text style={styles.questionHint} accessibilityLiveRegion="polite">
          {t(hint === "terminalThenTakeOver" ? "answerInTerminalThenTakeOver" : "answerInTerminal")}
        </Text>
      ) : null}
      {item.done && item.result ? (
        <View>
          <Text style={ui.muted}>{t("questionAnswer")}</Text>
          <LongText text={item.result} />
        </View>
      ) : null}
    </View>
  );
}

function ToolRow({
  item,
  load,
  hint,
}: {
  item: Extract<ChatItem, { kind: "tool" }>;
  load?: Loader;
  hint?: ObservedQuestionHint;
}) {
  const questions = item.name === "AskUserQuestion" ? readAskQuestions(item.args) : [];
  return questions.length ? (
    <QuestionCard item={item} questions={questions} hint={hint} />
  ) : (
    <ToolCard item={item} load={load} />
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
  const { t } = usePhoneLanguage();
  const body =
    markdown !== undefined ? (
      <MarkdownBody text={text} done={markdown} />
    ) : (
      <Text style={ui.chatText} selectable>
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
          {t(
            reasoning
              ? open
                ? "hideThinking"
                : "showThinking"
              : open
                ? "collapseMessage"
                : "showMessage",
          )}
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

function ProcessDetails({ group, load }: { group: ProcessActivityGroup; load?: Loader }) {
  const [expanded, setExpanded] = useState(false);
  const { t } = usePhoneLanguage();
  const failed = group.items.some((item) => item.kind === "tool" && item.error);
  const counts = new Map<PhoneMessageKey, number>();
  for (const item of group.items) {
    if (item.kind !== "tool") continue;
    const name = item.name.toLowerCase();
    const category = ["read", "read_file"].includes(name)
      ? "reads"
      : ["grep", "glob", "search", "websearch", "list_files"].includes(name)
        ? "searches"
        : ["bash", "shell", "exec_command", "shell_command"].includes(name)
          ? "commands"
          : ["edit", "write", "apply_patch", "write_file"].includes(name)
            ? "edits"
            : "otherTools";
    counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const label = [...counts].map(([category, count]) => t(category, { count })).join(" · ");
  return (
    <View style={styles.process}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={[ui.row, styles.group]}
        onPress={() => setExpanded((value) => !value)}
      >
        {group.running ? (
          <ActivityIndicator size="small" color={colors.chatAccent} />
        ) : (
          <Feather
            name={failed ? "alert-circle" : "activity"}
            size={15}
            color={failed ? colors.warn : colors.muted}
          />
        )}
        <Text numberOfLines={1} style={[ui.muted, { flexShrink: 1 }]}>
          {[
            group.running ? t("running") : "",
            label || t("processDetails"),
            failed ? t("failed") : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        <Feather name={expanded ? "chevron-up" : "chevron-down"} size={14} color={colors.muted} />
      </Pressable>
      {expanded && (
        <View style={styles.steps}>
          {group.items.map((item) => (
            <ChatItemView key={transcriptKey(item)} item={item} load={load} />
          ))}
        </View>
      )}
    </View>
  );
}

export const writerConflict = /thread-store conflict[^\n]*already has an active writer/i;

export function TranscriptError({ text, detail }: { text: string; detail?: string }) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  const inUse = !detail && writerConflict.test(text);
  const hasDetails = !!detail || inUse || text.length > 160 || text.includes("\n");
  return (
    <View style={styles.error}>
      <View style={[ui.row, { gap: 8 }]}>
        <Feather name="alert-circle" size={16} color={colors.warn} />
        <Text accessibilityRole="alert" selectable style={[ui.text, { flex: 1 }]}>
          {detail ? text : inUse ? t("sessionInUse") : hasDetails ? t("runInterrupted") : text}
        </Text>
      </View>
      {inUse && <Text style={ui.muted}>{t("sessionInUseHint")}</Text>}
      {hasDetails && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={t(open ? "hideErrorDetails" : "errorDetails")}
          style={styles.errorToggle}
          onPress={() => setOpen((value) => !value)}
        >
          <Text style={ui.muted}>{t(open ? "hideErrorDetails" : "errorDetails")}</Text>
          <Feather name={open ? "chevron-up" : "chevron-down"} size={14} color={colors.muted} />
        </Pressable>
      )}
      {open && <LongText text={detail ?? text} code />}
    </View>
  );
}

type AttachmentPreview = { name: string; uri?: string; fullImage?: () => Promise<string> };

/** A message's files: images inline, any other file by its name. */
export function ChatAttachments({
  attachments,
  previews,
  visible,
}: {
  attachments: readonly (Partial<UserAttachmentSummary> & { name: string })[];
  previews?: AttachmentPreview[];
  visible?: boolean;
}) {
  const { t } = usePhoneLanguage();
  const scope = useChatScope();
  return (
    <View style={styles.attachments}>
      {attachments.map((attachment, index) => {
        const preview = previews?.[index];
        const local = preview?.name === attachment.name ? preview : undefined;
        const path = attachment.path ?? attachment.absPath;
        const { roomSeq, offset, attachmentId, mime, preview: kind } = attachment;
        if (
          scope?.roomThread !== undefined &&
          mime &&
          attachmentId &&
          roomSeq &&
          offset !== undefined &&
          scope.roomHost &&
          scope.cwd
        )
          return (
            <HistoryAttachment
              key={attachmentId}
              name={attachment.name}
              mime={mime}
              visible={!!visible}
              media={kind && { preview: kind, width: attachment.width, height: attachment.height }}
              reference={{
                hostId: scope.roomHost,
                roomId: scope.id,
                workspace: scope.cwd,
                thread: scope.roomThread,
                seq: roomSeq,
                offset,
                attachmentId,
              }}
            />
          );
        if (scope?.roomThread !== undefined && /^image\//.test(mime ?? ""))
          return (
            <Text key={index} style={ui.muted}>
              {attachment.name} {t("roomAttachmentUnverified")}
            </Text>
          );
        return local?.uri ||
          /^image\/(png|jpeg|webp|gif)$/.test(attachment.mime ?? "") ||
          (!mime && /\.(png|jpe?g|gif|webp)$/i.test(attachment.name)) ? (
          <ChatImage
            key={JSON.stringify([index, attachment.name, path])}
            name={attachment.name}
            preview={local?.uri}
            fullImage={local?.fullImage}
            path={path}
          />
        ) : (
          <View key={index} style={styles.attachmentFile}>
            <Feather name="paperclip" size={14} color={colors.muted} />
            <Text style={[ui.muted, { flexShrink: 1 }]} numberOfLines={2}>
              {attachment.name}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

export const ChatItemView = memo(function ChatItemView({
  item,
  load,
  observedQuestionHint,
  previews,
  hideBrand,
  visible,
}: {
  visible?: boolean;
  item: TranscriptRow;
  load?: Loader;
  observedQuestionHint?: ObservedQuestionHint;
  previews?: AttachmentPreview[];
  hideBrand?: boolean;
}) {
  const { t } = usePhoneLanguage();
  switch (item.kind) {
    case "process":
      return <ProcessDetails group={item} load={load} />;
    case "user":
      return (
        <View style={styles.userWrap}>
          <View style={styles.userBubble}>
            {item.text || item.textDetailRef ? (
              <CollapsedText text={item.text} reference={item.textDetailRef} load={load} />
            ) : null}
            {!!item.attachments?.length && (
              <ChatAttachments
                attachments={item.attachments}
                previews={previews}
                visible={visible}
              />
            )}
          </View>
        </View>
      );
    case "assistant":
      if (!item.text && !item.reasoning && !item.textDetailRef && !item.reasoningDetailRef) {
        return item.done ? null : <Text style={[ui.muted, styles.block]}>…</Text>;
      }
      return (
        <View style={styles.block}>
          {item.agentId ? (
            <Text style={styles.agentTag}>{t("subtask")}</Text>
          ) : hideBrand ? null : (
            <View style={{ marginBottom: 8 }}>
              <Brand compact />
            </View>
          )}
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
      return <ToolRow item={item} load={load} hint={observedQuestionHint} />;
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
      return <TranscriptError text={item.text} detail={item.detail} />;
    default:
      return null;
  }
});

const styles = StyleSheet.create({
  action: { color: colors.link, fontSize: 13, paddingVertical: 8 },
  block: { paddingHorizontal: 16, paddingVertical: 8 },
  attachments: { ...ui.row, flexWrap: "wrap", gap: 4 },
  attachmentFile: { ...ui.row, maxWidth: "100%", gap: 5 },
  userWrap: { alignItems: "flex-end", paddingHorizontal: 14, paddingVertical: 8 },
  userBubble: {
    backgroundColor: colors.userBubble,
    borderRadius: 18,
    borderBottomRightRadius: 6,
    paddingHorizontal: 15,
    paddingVertical: 10,
    maxWidth: "90%",
    gap: 6,
  },
  // Tool calls read as quiet activity lines, not cards, so the answer text
  // stays the visual focus; the raw arguments and output open on demand.
  tool: {
    marginHorizontal: 16,
    marginVertical: 1,
    gap: 4,
  },
  process: { marginHorizontal: 16 },
  group: { minHeight: 44, gap: 8 },
  steps: { borderLeftWidth: 2, borderLeftColor: colors.border, marginLeft: 7, marginBottom: 8 },
  error: {
    marginHorizontal: 16,
    marginVertical: 6,
    padding: 12,
    gap: 5,
    borderRadius: 12,
    backgroundColor: colors.panel,
  },
  errorToggle: { ...ui.row, gap: 6, minHeight: 44, alignSelf: "flex-start" },
  toolIcon: { width: 16 },
  question: { gap: 8, paddingVertical: 8 },
  questionHeader: { color: colors.muted, fontSize: 12 },
  questionOption: {
    borderLeftWidth: 2,
    borderLeftColor: colors.border,
    paddingLeft: 10,
    gap: 2,
  },
  questionHint: { color: colors.link, fontSize: 13 },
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
  agentTag: { color: colors.link, fontSize: 12, marginBottom: 2 },
  system: { textAlign: "center", paddingHorizontal: 16, paddingVertical: 6, fontSize: 12 },
});
