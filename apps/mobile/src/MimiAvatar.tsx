import { Image, StyleSheet, Text, View } from "react-native";
import { mimiAvatarFor, type MimiAvatarKey } from "./mimi-avatar";
import { colors, ui } from "./theme";

// Idle frame (row 0, column 0) of each desktop character's sprite atlas,
// cropped to the head; see packages/desktop/src/renderer/assets/*/spritesheet-v2.webp.
const SOURCES: Record<MimiAvatarKey, number> = {
  mimi: require("../assets/mimi-avatars/mimi.png"),
  shiro: require("../assets/mimi-avatars/shiro.png"),
  maki: require("../assets/mimi-avatars/maki.png"),
};

export function MimiAvatar({ appearance, size = 24 }: { appearance?: string; size?: number }) {
  return (
    <Image
      accessibilityIgnoresInvertColors
      source={SOURCES[mimiAvatarFor(appearance)]}
      style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }]}
    />
  );
}

/** Small round avatar plus her name, heading one of Mimi's replies. */
export function MimiByline({ appearance }: { appearance?: string }) {
  return (
    <View style={[ui.row, styles.byline]}>
      <MimiAvatar appearance={appearance} />
      <Text style={ui.muted}>Mimi</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: { backgroundColor: colors.panelAlt },
  byline: { gap: 6 },
});
