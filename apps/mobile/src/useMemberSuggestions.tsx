import type { BotMentionChoice } from "@codeshell/web/lib/botChats";
import { useLayoutEffect, useState } from "react";
import { Portrait } from "./BotPortrait";
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  type TextInputProps,
  View,
} from "react-native";
import { colors } from "./theme";

type Range = { start: number; end: number };

/** Never control the keyboard's selection during typing or composition.
 * Only restore a caret for the render immediately following an explicit tap. */
export function useMemberSuggestions(
  members: BotMentionChoice | undefined,
  text: string,
  onEdit: (text: string) => void,
) {
  const [cursor, setCursor] = useState<Range>();
  const [edit, setEdit] = useState<{ text: string; at: number }>();
  useLayoutEffect(() => {
    if (edit) setEdit(undefined);
  }, [edit]);
  const completion =
    !edit && cursor && cursor.start === cursor.end ? members?.suggest(cursor.start) : undefined;
  // RN Web maps onSelectionChange to React's onSelect. An input event
  // without a keyup (IME, paste, dictation) can advance the caret silently.
  const onChange: TextInputProps["onChange"] =
    members && Platform.OS === "web"
      ? (event) => {
          const field = event.target as unknown as HTMLTextAreaElement;
          setCursor({ start: field.selectionStart, end: field.selectionEnd });
        }
      : undefined;
  return {
    onChange,
    selection: edit && edit.text === text ? { start: edit.at, end: edit.at } : undefined,
    onSelectionChange: members
      ? ({ nativeEvent }: { nativeEvent: { selection: Range } }) => setCursor(nativeEvent.selection)
      : undefined,
    suggestions: completion ? (
      <View style={styles.container}>
        <ScrollView
          horizontal
          keyboardShouldPersistTaps="always"
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.items}
        >
          {completion.matches.map(({ profile, name }) => (
            <Pressable
              key={profile}
              accessibilityRole="button"
              accessibilityLabel={"@" + name + " · @" + profile}
              onPointerDown={Platform.OS === "web" ? (e) => e.preventDefault() : undefined}
              onPress={() => {
                const next = completion.pick(profile);
                if (!next) return;
                setEdit(next);
                setCursor({ start: next.at, end: next.at });
                onEdit(next.text);
              }}
              style={({ pressed }) => [styles.item, pressed && styles.pressed]}
            >
              <Portrait people={members!.peers.filter((p) => p.name === profile)} size={29} />
              <View style={styles.copy}>
                <Text numberOfLines={1} style={styles.name}>
                  @{name}
                </Text>
                <Text numberOfLines={1} style={styles.handle}>
                  @{profile}
                </Text>
              </View>
            </Pressable>
          ))}
        </ScrollView>
      </View>
    ) : null,
  };
}

const styles = StyleSheet.create({
  container: {
    height: 54,
    marginTop: 2,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  items: { gap: 6, paddingHorizontal: 6, alignItems: "center" },
  item: {
    maxWidth: 180,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: colors.panelAlt,
    borderRadius: 10,
    paddingHorizontal: 9,
  },
  copy: { flexShrink: 1 },
  name: { fontSize: 14, color: colors.text, fontWeight: "600" },
  handle: { fontSize: 12, color: colors.muted },
  pressed: { opacity: 0.65 },
});
