import { readHubField, type HubFieldRead } from "@codeshell/account-ui/hub-session/range";
import { memo, useContext, useEffect, useState, type ReactNode } from "react";
import Feather from "@expo/vector-icons/Feather";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { browserHandoff, type SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { usePhoneLanguage } from "./phone-language";
import type { PhoneTranslate } from "./phone-messages";
import type { OpenFile } from "./WorkspaceFilePreview";
import { WorkSessionAttachment } from "./WorkSessionAttachment";
import { MarkdownBody } from "./MarkdownBody";
import { useHeldSection } from "./transcript-anchor";
import { blocks, DiffLines, LongText, TerminalBlock } from "./item-blocks";
import {
  commandTerminal,
  changedFileTitle,
  fileDiffLines,
  itemText,
  itemTitle,
  workItemKind,
} from "./work-turns";
import { BotContext, botOutgoing } from "./BotChats";
import { colors, ui } from "./theme";

type Read = Pick<RemoteApp["workSessionRead"], "readItem" | "readRange" | "readMessage">;
type Of<T extends SessionItem["type"]> = Extract<SessionItem, { type: T }>;
type ChangedFile = NonNullable<Of<"fileChange">["files"]>[number];

export type WorkItemProps = {
  item: SessionItem;
  incoming?: boolean;
  read: Read;
  sessionId: string;
  hostId?: string;
  openFile: OpenFile;
  /** Opens a subagent row on the subagent screen; absent where it cannot. */
  openSubagent?: (item: Of<"subAgent">) => void;
};

/**
 * One work Session item drawn by its type (§13.11): messages as chat,
 * commands as terminal blocks, file changes as per-file diffs, subagents as
 * rows that open the subagent screen; every other tool uses one generic
 * row. Bodies the summary left out are read on demand with `items/read`.
 */
export const WorkItem = memo(function WorkItem(props: WorkItemProps) {
  const { item } = props;
  const kind = workItemKind(item);
  if (kind === "message" && (item.type === "userMessage" || item.type === "agentMessage"))
    return (
      <Message key={item.text.truncated ? item.updatedOrdinal : undefined} {...props} item={item} />
    );
  if (kind === "command" && item.type === "commandExecution")
    return <Command {...props} item={item} />;
  if (kind === "fileChange" && item.type === "fileChange")
    return <FileChange {...props} item={item} />;
  if (kind === "subAgent" && item.type === "subAgent") return <SubAgent {...props} item={item} />;
  return <Generic {...props} />;
});

function Message({
  item,
  incoming,
  read,
  sessionId,
  hostId,
  openFile,
}: WorkItemProps & { item: Of<"userMessage"> | Of<"agentMessage"> }) {
  const { t } = usePhoneLanguage();
  const [detail, setDetail] = useState<HubFieldRead | "loading" | "failed">();
  const full = typeof detail === "object" && detail.status === "ok" ? detail.text : undefined;
  const load = async () => {
    if (detail === "loading") return;
    setDetail("loading");
    try {
      const result = read.readMessage
        ? await read.readMessage(item)
        : await readHubField(read.readRange, item, "text");
      setDetail(result);
    } catch {
      setDetail("failed");
    }
  };
  const bot = useContext(BotContext);
  const owner = item.type === "userMessage";
  const address = { sessionId, turnId: item.turnId, itemId: item.itemId };
  return (
    <View
      style={[styles.row, owner && styles.owner]}
      accessibilityLabel={owner ? undefined : t("assistantReply")}
    >
      <View
        style={
          owner ? [styles.bubble, bot && (incoming ? styles.incoming : botOutgoing)] : undefined
        }
      >
        <MarkdownBody
          text={full ?? item.text.text}
          done={item.status !== "inProgress"}
          onFile={(target: string) => openFile(address, target)}
        />
        {item.text.truncated && full === undefined && (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ busy: detail === "loading" }}
            disabled={detail === "loading"}
            onPress={load}
            style={styles.fullMessage}
          >
            <Text style={{ color: colors.link }}>
              {detail === "loading"
                ? t("loadingItemDetails")
                : detail
                  ? t("workMessageRetry")
                  : t("workMessageFull")}
            </Text>
          </Pressable>
        )}
        {item.type === "userMessage" &&
          hostId &&
          item.attachments?.map((attachment) => (
            <WorkSessionAttachment
              key={attachment.attachmentId}
              attachment={attachment}
              item={{ hostId, sessionId, turnId: item.turnId, itemId: item.itemId }}
              visible
            />
          ))}
        {item.type === "userMessage" && item.attachmentsUnavailable && (
          <Text style={ui.muted}>{t("unverifiedAttachments")}</Text>
        )}
      </View>
    </View>
  );
}

/** The item as read in full, loaded the first time it is asked for. */
function useFullItem<T extends SessionItem>(read: Read, item: T) {
  const [full, setFull] = useState<T>();
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const load = () => {
    if (full || state === "loading") return;
    setState("loading");
    return read.readItem(item.turnId, item.itemId).then(
      (value) => {
        setFull(value as T);
        setState("idle");
      },
      () => setState("failed"),
    );
  };
  return { full, state, load };
}

function status(item: SessionItem, t: PhoneTranslate) {
  const waiting =
    (item.type === "approval" && item.status === "waiting") ||
    (item.type === "question" && (item.status === "waiting" || item.status === "inProgress"));
  if (waiting) return item.type === "approval" ? t("workApprovalWaiting") : t("questionWaiting");
  if (item.type === "approval" && item.decision)
    return [
      t(`decision_${item.decision}`),
      ...(item.decidedBy?.kind === "user" ? [t(`decision_${item.decidedBy.surface}`)] : []),
    ].join(" · ");
  if (item.status === "inProgress") return t("stepRunning");
  if (item.status === "failed") return t("failed");
  return undefined;
}

/** The tappable one-line header every non-message item starts with. */
function Header({
  icon,
  title,
  item,
  open,
  onPress,
  label,
  anchor,
}: {
  icon: React.ComponentProps<typeof Feather>["name"];
  title: string;
  item: SessionItem;
  open: boolean;
  onPress: () => void;
  label?: string;
  anchor: React.Ref<React.ComponentRef<typeof View>>;
}) {
  const { t } = usePhoneLanguage();
  const failed = item.status === "failed" || item.type === "notice";
  return (
    <Pressable
      ref={anchor}
      accessibilityRole="button"
      style={styles.label}
      hitSlop={{ top: 6, bottom: 6 }}
      accessibilityLabel={label ?? t("viewItemDetails") + " " + title}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
    >
      {item.status === "inProgress" ? (
        <ActivityIndicator size="small" color={colors.muted} />
      ) : (
        <Feather name={icon} size={14} color={failed ? colors.err : colors.muted} />
      )}
      <Text numberOfLines={2} style={[ui.muted, styles.name, failed && { color: colors.err }]}>
        {[title, status(item, t)].filter(Boolean).join(" · ")}
      </Text>
      <Feather name={open ? "chevron-up" : "chevron-down"} size={14} color={colors.muted} />
    </Pressable>
  );
}

function Pending({
  state,
  children,
}: {
  state: "idle" | "loading" | "failed";
  children: ReactNode;
}) {
  const { t } = usePhoneLanguage();
  if (state === "loading")
    return <ActivityIndicator color={colors.muted} accessibilityLabel={t("loadingItemDetails")} />;
  if (state === "failed") return <Text style={ui.muted}>{t("itemDetailsFailed")}</Text>;
  return <>{children}</>;
}

function Command({ item, read }: WorkItemProps & { item: Of<"commandExecution"> }) {
  const { t } = usePhoneLanguage();
  const { ref, hold } = useHeldSection();
  const [open, setOpen] = useState(false);
  const { full, state, load } = useFullItem(read, item);
  return (
    <View style={styles.row}>
      <Header
        icon="terminal"
        title={itemTitle(item, t)}
        item={item}
        open={open}
        anchor={ref}
        onPress={() =>
          hold(() => {
            setOpen(!open);
            return open ? undefined : load();
          })
        }
      />
      {open && (
        <Pending state={state}>{full && <TerminalBlock {...commandTerminal(full)} />}</Pending>
      )}
    </View>
  );
}

type DiffSource = {
  item: Of<"fileChange">;
  readRange: Read["readRange"];
  file: ChangedFile;
};

function DeferredDiff({ item: { turnId, itemId }, readRange, file }: DiffSource) {
  const { t } = usePhoneLanguage();
  const [result, setResult] = useState<HubFieldRead | "failed">();
  useEffect(() => {
    let active = true;
    const read: Read["readRange"] = (...args) => {
      if (!active) throw Error("Diff closed");
      return readRange(...args);
    };
    void readHubField(read, { turnId, itemId }, "diff", file.path).then(
      (value) => {
        if (active) setResult(value);
      },
      () => {
        if (active) setResult("failed");
      },
    );
    return () => {
      active = false;
    };
  }, [turnId, itemId, file.path, readRange]);
  if (!result)
    return <ActivityIndicator color={colors.muted} accessibilityLabel={t("loadingItemDetails")} />;
  if (result === "failed") return <Text style={ui.muted}>{t("itemDetailsFailed")}</Text>;
  if (result.status !== "ok")
    return <Text style={ui.muted}>{t(diffUnavailable[result.status])}</Text>;
  const lines = fileDiffLines({ ...file, diff: { text: result.text } });
  return (
    <View style={blocks.diff}>
      <DiffLines lines={lines ?? []} />
    </View>
  );
}

const diffUnavailable = {
  archived: "diffArchived",
  withheld: "diffWithheld",
  missing: "diffMissing",
} as const;

function FileDiffRow({
  item,
  readRange,
  file,
  open,
  toggle,
  state,
}: DiffSource & {
  open: boolean;
  toggle: () => unknown;
  state: "idle" | "loading" | "failed";
}) {
  const { t } = usePhoneLanguage();
  const { ref, hold } = useHeldSection();
  const lines = fileDiffLines(file);
  const counts =
    file.added !== undefined || file.removed !== undefined
      ? ` +${file.added ?? 0} -${file.removed ?? 0}`
      : "";
  return (
    <View style={styles.file}>
      <Pressable
        ref={ref}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={changedFileTitle(file, t) + counts}
        style={[ui.row, styles.fileHeader]}
        onPress={() => hold(toggle)}
      >
        <Feather name={open ? "chevron-down" : "chevron-right"} size={14} color={colors.muted} />
        <Text numberOfLines={2} style={styles.filePath}>
          {changedFileTitle(file, t)}
        </Text>
        {file.added !== undefined && (
          <Text style={[styles.count, { color: colors.ok }]}>+{file.added}</Text>
        )}
        {file.removed !== undefined && (
          <Text style={[styles.count, { color: colors.err }]}>−{file.removed}</Text>
        )}
      </Pressable>
      {open &&
        (lines ? (
          <View style={blocks.diff}>
            <DiffLines lines={lines} />
          </View>
        ) : file.diffDeferred ? (
          <DeferredDiff item={item} file={file} readRange={readRange} />
        ) : (
          <Pending state={state}>
            <Text style={[ui.muted, blocks.diff]}>{t("metadataOnly")}</Text>
          </Pending>
        ))}
    </View>
  );
}

function FileChange({ item, read }: WorkItemProps & { item: Of<"fileChange"> }) {
  const { t } = usePhoneLanguage();
  const { ref, hold } = useHeldSection();
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<ReadonlySet<string>>(new Set());
  const { full, state, load } = useFullItem(read, item);
  const list = (full ?? item).files ?? [];
  return (
    <View style={styles.row}>
      <Header
        icon="file-text"
        title={itemTitle(item, t)}
        item={item}
        open={open}
        anchor={ref}
        onPress={() => hold(() => setOpen(!open))}
      />
      {open &&
        list.map((file, index) => (
          <FileDiffRow
            key={JSON.stringify([item.turnId, item.itemId, file.path, index])}
            item={item}
            readRange={read.readRange}
            file={file}
            state={state}
            open={files.has(file.path)}
            toggle={() => {
              const next = new Set(files);
              const opening = !next.delete(file.path);
              if (opening) next.add(file.path);
              setFiles(next);
              // The listing defers each diff; read the item once a file opens.
              return opening && !file.diff && !file.diffDeferred ? load() : undefined;
            }}
          />
        ))}
    </View>
  );
}

function SubAgent({ item, openSubagent }: WorkItemProps & { item: Of<"subAgent"> }) {
  const { t } = usePhoneLanguage();
  const title = itemTitle(item, t);
  const line = item.lastActivity ?? item.description;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("subagent") + " " + title}
      disabled={!openSubagent}
      onPress={() => openSubagent?.(item)}
      style={[styles.row, styles.agent]}
    >
      <View style={[ui.row, { gap: 6 }]}>
        {item.status === "inProgress" ? (
          <ActivityIndicator size="small" color={colors.muted} />
        ) : (
          <Feather
            name="users"
            size={14}
            color={item.status === "failed" ? colors.err : colors.muted}
          />
        )}
        <Text numberOfLines={1} style={[ui.muted, styles.name, { color: colors.text }]}>
          {[title, status(item, t)].filter(Boolean).join(" · ")}
        </Text>
        {openSubagent && <Feather name="chevron-right" size={14} color={colors.muted} />}
      </View>
      {!!line && line !== title && (
        <Text numberOfLines={2} style={ui.muted}>
          {line}
        </Text>
      )}
      {!!item.error && (
        <Text numberOfLines={3} style={{ color: colors.err }}>
          {item.error.text}
        </Text>
      )}
    </Pressable>
  );
}

function Generic({ item, read }: WorkItemProps) {
  const { t } = usePhoneLanguage();
  const { ref, hold } = useHeldSection();
  const [open, setOpen] = useState(false);
  const { full, state, load } = useFullItem(read, item);
  const text = full ? itemText(full) : undefined;
  const request = item.type === "approval" || item.type === "question";
  const handoff = browserHandoff(item);
  // Only the computer shows the page, so this is where it stands and nothing to press.
  if (handoff)
    return (
      <View style={[styles.row, styles.request]} accessibilityRole="text">
        <Text style={ui.text}>{t(`handoff_${handoff.reason}`)}</Text>
        <Text style={ui.muted}>{t(`handoff_${handoff.state}`)}</Text>
      </View>
    );
  return (
    <View style={[styles.row, request && styles.request]}>
      <Header
        icon={request ? "help-circle" : item.type === "notice" ? "alert-circle" : "tool"}
        title={itemTitle(item, t)}
        item={item}
        open={open}
        anchor={ref}
        onPress={() =>
          hold(() => {
            setOpen(!open);
            return open ? undefined : load();
          })
        }
      />
      {item.type === "notice" && <Text style={{ color: colors.err }}>{item.text.text}</Text>}
      {item.type === "approval" && item.status === "waiting" && (
        <Text style={ui.text}>{item.action.text}</Text>
      )}
      {open && (
        <Pending state={state}>
          {full && (
            <View style={styles.detail}>
              <LongText code text={text || t("noPublicTextForThisItem")} />
            </View>
          )}
        </Pending>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fullMessage: { minHeight: 44, justifyContent: "center", alignSelf: "flex-start" },
  row: { paddingHorizontal: 16, paddingVertical: 7 },
  owner: { alignItems: "flex-end" },
  incoming: { backgroundColor: colors.panelAlt, borderRadius: 12, borderBottomRightRadius: 12 },
  bubble: {
    maxWidth: "92%",
    backgroundColor: colors.userBubble,
    borderRadius: 18,
    borderBottomRightRadius: 6,
    paddingHorizontal: 14,
    paddingTop: 4,
    paddingBottom: 10,
  },
  label: { ...ui.row, gap: 5, minHeight: 32, alignSelf: "flex-start" },
  name: { flexShrink: 1, fontWeight: "500" },
  detail: { borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10 },
  request: {
    marginHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.panel,
  },
  agent: { gap: 3, minHeight: 44 },
  file: { borderLeftWidth: 2, borderLeftColor: colors.border, paddingLeft: 8, marginTop: 4 },
  fileHeader: { gap: 6, minHeight: 36 },
  filePath: { flex: 1, color: colors.text, fontFamily: "Menlo", fontSize: 12 },
  count: { fontFamily: "Menlo", fontSize: 12 },
});
