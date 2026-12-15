import { ChatImage } from "./ChatImage";
import type { PhoneTranslate } from "./phone-messages";
import { usePhoneLanguage } from "./phone-language";
import { memo, useDeferredValue, useMemo, type ReactNode } from "react";
import { Linking, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import type { PhrasingContent, RootContent } from "mdast";
import { parsePhoneMarkdown, phoneMarkdownLink } from "./markdown";
import { colors, ui } from "./theme";

const STREAM_PARSE_LIMIT = 24_000;
const TABLE_CELL_WIDTH = 156;
type Definitions = {
  urls: ReadonlyMap<string, string>;
  files: ReadonlySet<string>;
  onFile?: (target: string) => void;
  textOnly?: boolean;
};

function phrases(
  children: PhrasingContent[],
  definitions: Definitions,
  t: PhoneTranslate,
): ReactNode[] {
  return children.map((node, index) => {
    switch (node.type) {
      case "text":
      case "html":
        return node.value;
      case "break":
        return "\n";
      case "inlineCode":
        return (
          <Text key={index} style={styles.inlineCode}>
            {node.value}
          </Text>
        );
      case "strong":
      case "emphasis":
      case "delete":
        return (
          <Text key={index} style={styles[node.type]}>
            {phrases(node.children, definitions, t)}
          </Text>
        );
      case "link":
      case "linkReference": {
        const href = phoneMarkdownLink(
          node.type === "link" ? node.url : definitions.urls.get(node.identifier),
        );
        const file = node.type === "link" && definitions.files.has(node.url) ? node.url : undefined;
        return (
          <Text
            key={index}
            style={href || file ? styles.link : undefined}
            accessibilityRole={href || file ? "link" : undefined}
            onPress={
              href
                ? () => {
                    void Linking.openURL(href).catch(() => {});
                  }
                : file
                  ? () => definitions.onFile?.(file)
                  : undefined
            }
          >
            {phrases(node.children, definitions, t)}
          </Text>
        );
      }
      case "image":
      case "imageReference":
        return node.alt || t("image");
      case "footnoteReference":
        return "[" + node.identifier + "]";
    }
  });
}

function blocks(children: RootContent[], definitions: Definitions, t: PhoneTranslate): ReactNode[] {
  return children.map((node, index) => {
    switch (node.type) {
      case "paragraph": {
        // Native Text cannot contain a block image. Keep consecutive prose together.
        const runs: ReactNode[] = [];
        let words: PhrasingContent[] = [];
        const flush = () => {
          if (!words.length) return;
          runs.push(
            <Text selectable key={"text-" + runs.length} style={ui.chatText}>
              {phrases(words, definitions, t)}
            </Text>,
          );
          words = [];
        };
        for (const child of node.children) {
          const part =
            child.type === "link" && child.children.length === 1 ? child.children[0] : child;
          if (!part || (part.type !== "image" && part.type !== "imageReference")) {
            words.push(child);
            continue;
          }
          const url = part.type === "image" ? part.url : definitions.urls.get(part.identifier);
          if (!url || definitions.textOnly) {
            words.push(child);
            continue;
          }
          flush();
          const data =
            url.length <= 14_000_000 &&
            /^data:image\/(png|jpeg|gif|webp);base64,[a-zA-Z0-9+/]+=*$/i.test(url)
              ? url
              : undefined;
          const remoteUrl = phoneMarkdownLink(url);
          runs.push(
            <ChatImage
              key={"image-" + runs.length + (data ? "" : url)}
              markdown
              name={part.alt || t("image")}
              preview={data}
              remoteUrl={remoteUrl}
              path={remoteUrl || data ? undefined : url}
            />,
          );
        }
        flush();
        return (
          <View key={index} style={styles.blocks}>
            {runs}
          </View>
        );
      }
      case "heading":
        return (
          <Text
            selectable
            key={index}
            accessibilityRole="header"
            style={[styles.heading, { fontSize: node.depth <= 2 ? 19 : 16 }]}
          >
            {phrases(node.children, definitions, t)}
          </Text>
        );
      case "blockquote":
        return (
          <View key={index} style={styles.quote}>
            {blocks(node.children, definitions, t)}
          </View>
        );
      case "list":
        return (
          <View key={index} style={styles.blocks}>
            {node.children.map((item, itemIndex) => (
              <View key={itemIndex} style={styles.listRow}>
                <Text selectable style={styles.marker}>
                  {item.checked != null
                    ? item.checked
                      ? "☑"
                      : "☐"
                    : node.ordered
                      ? (node.start ?? 1) + itemIndex + "."
                      : "•"}
                </Text>
                <View style={[styles.blocks, styles.listBody]}>
                  {blocks(item.children, definitions, t)}
                </View>
              </View>
            ))}
          </View>
        );
      case "code":
        return (
          <View key={index} style={styles.codeBlock}>
            {node.lang ? <Text style={styles.language}>{node.lang}</Text> : null}
            <ScrollView
              horizontal
              nestedScrollEnabled
              accessibilityLabel={t("codeBlock")}
              contentContainerStyle={styles.codeContent}
            >
              <Text selectable style={styles.code}>
                {node.value}
              </Text>
            </ScrollView>
          </View>
        );
      case "table":
        return (
          <ScrollView
            key={index}
            horizontal
            nestedScrollEnabled
            accessibilityLabel={t("table")}
            style={styles.table}
          >
            <View>
              {node.children.map((row, rowIndex) => (
                <View key={rowIndex} style={styles.tableRow}>
                  {row.children.map((cell, columnIndex) => (
                    <Text
                      key={columnIndex}
                      selectable
                      style={[
                        ui.text,
                        styles.cell,
                        rowIndex === 0 && styles.tableHeading,
                        { textAlign: node.align?.[columnIndex] ?? "left" },
                      ]}
                    >
                      {phrases(cell.children, definitions, t)}
                    </Text>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
        );
      case "footnoteDefinition":
        return (
          <View key={index} style={styles.listRow}>
            <Text selectable style={styles.marker}>
              [{node.identifier}]
            </Text>
            <View style={[styles.blocks, styles.listBody]}>
              {blocks(node.children, definitions, t)}
            </View>
          </View>
        );
      case "thematicBreak":
        return <View key={index} style={styles.divider} />;
      case "html":
        return (
          <Text selectable key={index} style={ui.chatText}>
            {node.value}
          </Text>
        );
      case "definition":
        return null;
    }
  });
}

export const MarkdownBody = memo(function MarkdownBody({
  text,
  done,
  onFile,
  textOnly,
}: {
  onFile?: (target: string) => void;
  textOnly?: boolean;
  text: string;
  done: boolean;
}) {
  const { t } = usePhoneLanguage();
  const deferred = useDeferredValue(text);
  const source = done ? text : deferred;
  // Long live output stays readable without reparsing its entire prefix on each frame.
  const allowFiles = !!onFile;
  const document = useMemo(
    () =>
      done || source.length <= STREAM_PARSE_LIMIT ? parsePhoneMarkdown(source, allowFiles) : null,
    [done, source, allowFiles],
  );
  if (!document)
    return (
      <Text selectable style={ui.chatText}>
        {source}
      </Text>
    );
  return (
    <View style={styles.blocks}>
      {blocks(
        document.root.children,
        { urls: document.definitions, files: document.files, onFile, textOnly },
        t,
      )}
    </View>
  );
});

const mono = Platform.select({ ios: "Menlo", default: "monospace" });
const styles = StyleSheet.create({
  blocks: { gap: 11, minWidth: 0 },
  strong: { fontWeight: "700" },
  emphasis: { fontStyle: "italic" },
  delete: { textDecorationLine: "line-through" },
  heading: { color: colors.text, fontWeight: "700", marginTop: 3 },
  inlineCode: { fontFamily: mono, color: colors.text, backgroundColor: colors.panelAlt },
  link: { color: colors.chatAccent, textDecorationLine: "underline" },
  quote: { borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10, gap: 6 },
  listRow: { flexDirection: "row", gap: 8 },
  marker: { ...ui.chatText, flexShrink: 0 },
  listBody: { flex: 1 },
  codeBlock: {
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: 8,
  },
  codeContent: { padding: 10 },
  code: { fontFamily: mono, fontSize: 13, lineHeight: 20, flexShrink: 0, color: colors.text },
  language: { color: colors.muted, paddingHorizontal: 10, paddingTop: 6, fontSize: 12 },
  table: { borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: 8 },
  tableRow: {
    flexDirection: "row",
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  cell: { width: TABLE_CELL_WIDTH, padding: 8 },
  tableHeading: { fontWeight: "700", backgroundColor: colors.panelAlt },
  divider: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth, marginVertical: 3 },
});
