import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { RoomDiffLine } from "@codeshell/web/lib/itemDiff";
import { usePhoneLanguage } from "./phone-language";
import { MarkdownBody } from "./MarkdownBody";
import { useHeldSection } from "./transcript-anchor";
import { colors, ui } from "./theme";

/**
 * Drawing blocks shared by every transcript: work Sessions, CLI rooms, Mimi
 * and subagent screens draw commands, diffs and long bodies the same way.
 */

const STEP = 4800;

/** A long body shown a page at a time. */
export function LongText({
  text,
  code = false,
  markdown,
}: {
  text: string;
  code?: boolean;
  markdown?: boolean;
}) {
  const { t } = usePhoneLanguage();
  const [length, setLength] = useState(STEP);
  const { ref, hold } = useHeldSection();
  return (
    <>
      {markdown !== undefined ? (
        <MarkdownBody text={text.slice(0, length)} done={markdown} />
      ) : (
        <Text ref={ref} selectable style={code ? blocks.toolResult : ui.chatText}>
          {text.slice(0, length)}
        </Text>
      )}
      {text.length > length && (
        <Pressable
          accessibilityRole="button"
          onPress={() => hold(() => setLength((n) => n + STEP))}
        >
          <Text style={blocks.action}>{t("showMore")}</Text>
        </Pressable>
      )}
    </>
  );
}

const LINE_STYLE = {
  add: { color: colors.ok, backgroundColor: colors.ok + "1f" },
  del: { color: colors.err, backgroundColor: colors.err + "1f" },
  hunk: { color: colors.link },
  meta: { color: colors.muted },
  ctx: { color: colors.text },
} as const;

/** Diff lines coloured by kind; the caller classifies them. */
export function DiffLines({ lines }: { lines: readonly RoomDiffLine[] }) {
  return (
    <>
      {lines.map((line, n) => (
        <Text key={n} selectable style={[blocks.diffLine, LINE_STYLE[line.kind]]}>
          {line.text || " "}
        </Text>
      ))}
    </>
  );
}

/** A command and its output drawn as a terminal. */
export function TerminalBlock({
  command,
  output,
  footer,
}: {
  command?: string;
  output?: string;
  footer?: string;
}) {
  const [length, setLength] = useState(STEP);
  const { t } = usePhoneLanguage();
  const { ref, hold } = useHeldSection();
  return (
    <View ref={ref} testID="terminal-block" style={blocks.terminal}>
      {!!command && (
        <Text selectable style={[blocks.terminalText, blocks.prompt]}>
          {"$ " + command}
        </Text>
      )}
      {!!output && (
        <Text selectable style={blocks.terminalText}>
          {output.slice(0, length)}
        </Text>
      )}
      {!!output && output.length > length && (
        <Pressable
          accessibilityRole="button"
          onPress={() => hold(() => setLength((n) => n + STEP))}
        >
          <Text style={blocks.terminalMore}>{t("showMore")}</Text>
        </Pressable>
      )}
      {!!footer && <Text style={blocks.terminalFooter}>{footer}</Text>}
    </View>
  );
}

export const blocks = StyleSheet.create({
  action: { color: colors.link, fontSize: 13, paddingVertical: 8 },
  code: {
    color: colors.text,
    backgroundColor: colors.panel,
    borderRadius: 10,
    padding: 10,
    fontFamily: "Menlo",
    fontSize: 12,
    lineHeight: 17,
  },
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
  diff: { backgroundColor: colors.panel, borderRadius: 8, paddingVertical: 4, marginBottom: 4 },
  diffLine: { fontFamily: "Menlo", fontSize: 12, lineHeight: 17, paddingHorizontal: 8 },
  terminal: {
    backgroundColor: "#15161f",
    borderRadius: 10,
    padding: 10,
    gap: 4,
    marginTop: 6,
  },
  terminalText: { color: "#e6e6f0", fontFamily: "Menlo", fontSize: 12, lineHeight: 17 },
  prompt: { color: "#9fe3c0" },
  terminalMore: { color: "#b4afff", fontSize: 12, paddingVertical: 4 },
  terminalFooter: { color: "#9a9db3", fontFamily: "Menlo", fontSize: 11 },
});
