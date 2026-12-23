import { usePhoneLanguage } from "./phone-language";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { workspaceFileLink } from "@cjhyy/code-shell-core/session-v2";
import { MarkdownBody } from "./MarkdownBody";
import { useChatWorkbenchApi } from "./ChatImage";
import { colors, ui } from "./theme";

type Read = Pick<RemoteApp["workSessionRead"], "readFile" | "selection" | "draftAuthority">;
type Result = Awaited<ReturnType<Read["readFile"]>> | { status: "disconnected" | "denied" };
export type OpenFile = (detail: Parameters<Read["readFile"]>[0], target: string) => void;
export type FileRequest = {
  detail: Parameters<OpenFile>[0];
  target: string;
  workspace?: string;
  authority?: string;
};

const errors = {
  disconnected: "fileOffline",
  denied: "fileAccessDenied",
  unsupported: "fileOutsidePreview",
  missing: "fileDeletedOrMoved",
  binary: "thisFileIsNotUtf8Text",
  "too-large": "fileTooLarge",
  unavailable: "fileUnavailable",
  upgrade: "filePreviewUnsupported",
} as const;

export function WorkspaceFilePreview({
  request,
  read,
  close,
}: {
  request: FileRequest;
  read: Read;
  close: () => void;
}) {
  const { t } = usePhoneLanguage();
  const { detail, target, workspace, authority } = request;
  const { readFile, selection } = read;
  const insets = useSafeAreaInsets();
  const [reply, setReply] = useState<Result>();
  const api = useChatWorkbenchApi();
  const [revoked, setRevoked] = useState(false);
  useEffect(() => api?.onAccessLost(() => setRevoked(true)), [api]);
  const link = workspaceFileLink(target);
  const blocked =
    selection?.phase === "disconnected"
      ? "disconnected"
      : revoked ||
          selection?.phase === "denied" ||
          selection?.sessionId !== detail.sessionId ||
          authority !== read.draftAuthority ||
          workspace !== selection.cwd ||
          selection.phase !== "ready"
        ? "denied"
        : !workspace || !readFile
          ? "upgrade"
          : undefined;
  // Any interruption ends this preview. Reconnecting requires another explicit tap.
  useEffect(() => {
    if (blocked || !workspace) {
      setReply({ status: blocked ?? "upgrade" });
      return;
    }
    if (reply) return;
    let active = true;
    void readFile(detail, workspace, target).then((result) => {
      if (active) setReply(result);
    });
    return () => {
      active = false;
    };
  }, [blocked, detail, workspace, readFile, target, reply]);
  const error = blocked ?? (reply?.status === "ok" ? undefined : reply?.status);
  if (!link) return null;
  return (
    <Modal visible onRequestClose={close} presentationStyle="fullScreen">
      <View style={[ui.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View
          style={[
            ui.row,
            { gap: 8, padding: 12, borderBottomWidth: 1, borderColor: colors.border },
          ]}
        >
          <Pressable accessibilityRole="button" onPress={close} style={ui.ghostButton}>
            <Text style={ui.ghostText}>{t("fileBack")}</Text>
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text numberOfLines={1} style={ui.title}>
              {link.path.split("/").at(-1)}
            </Text>
            <Text style={ui.muted}>
              {link.line ? t("fileLine", { line: link.line }) : t("workspaceFile")}
            </Text>
          </View>
        </View>
        {error ? (
          <Text accessibilityRole="alert" style={[ui.text, { margin: 18 }]}>
            {t(errors[error])}
          </Text>
        ) : reply?.status === "ok" ? (
          !link.line && /\.(md|markdown|mdx)$/i.test(link.path) ? (
            <ScrollView contentContainerStyle={{ padding: 16 }}>
              <MarkdownBody text={reply.text} done textOnly />
            </ScrollView>
          ) : (
            <Source text={reply.text} line={link.line} />
          )
        ) : (
          <ActivityIndicator
            style={{ margin: 24 }}
            accessibilityLabel={t("loadingFile")}
            color={colors.muted}
          />
        )}
      </View>
    </Modal>
  );
}

const height = 28;
function Source({ text, line }: { text: string; line?: number }) {
  const { t } = usePhoneLanguage();
  const lines = useMemo(() => {
    const rows = text.split(/\r\n?|\n/);
    if (rows.length > 1 && !rows.at(-1)) rows.pop();
    return rows;
  }, [text]);
  const overflow = !!line && line > lines.length;
  return (
    <>
      {overflow && (
        <Text accessibilityRole="alert" style={[ui.text, { color: colors.warn, padding: 12 }]}>
          {t("invalidFileLine", { line, count: lines.length })}
        </Text>
      )}
      <FlatList
        data={lines}
        initialNumToRender={36}
        initialScrollIndex={overflow || !line ? 0 : Math.max(0, line - 5)}
        getItemLayout={(_, index) => ({ length: height, offset: height * index, index })}
        keyExtractor={(_, index) => String(index)}
        renderItem={({ item, index }) => {
          const selected = index + 1 === line;
          return (
            <View
              testID={"source-line-" + (index + 1)}
              style={[
                ui.row,
                {
                  height,
                  borderLeftWidth: 3,
                  borderColor: selected ? colors.accent : "transparent",
                  backgroundColor: selected ? colors.userBubble : colors.bg,
                },
              ]}
            >
              <Text
                style={[
                  ui.muted,
                  {
                    width: 54,
                    textAlign: "right",
                    paddingRight: 10,
                    color: selected ? colors.accent : colors.muted,
                  },
                ]}
              >
                {index + 1}
              </Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text
                  selectable
                  style={[
                    ui.text,
                    {
                      fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
                      fontSize: 14,
                      lineHeight: height,
                    },
                  ]}
                >
                  {item}
                </Text>
              </ScrollView>
            </View>
          );
        }}
      />
    </>
  );
}
