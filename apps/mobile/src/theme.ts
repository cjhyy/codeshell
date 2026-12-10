import { StyleSheet } from "react-native";

export const colors = {
  // Monochrome surfaces, close to the Codex app: the primary action is the
  // brightest thing on screen and colour is reserved for status.
  bg: "#0d0d0d",
  panel: "#171717",
  panelAlt: "#232323",
  border: "#2c2c2c",
  text: "#ececec",
  muted: "#8e8e8e",
  accent: "#ececec",
  accentText: "#0d0d0d",
  link: "#9db7ff",
  ok: "#3ecf8e",
  warn: "#f5a524",
  err: "#ff6b6b",
  chatAccent: "#9ddfc8",
  userBubble: "#213831",
};

export const ui = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  row: { flexDirection: "row", alignItems: "center" },
  text: { color: colors.text, fontSize: 15, lineHeight: 21 },
  chatText: { color: colors.text, fontSize: 16, lineHeight: 25 },
  muted: { color: colors.muted, fontSize: 13 },
  title: { color: colors.text, fontSize: 17, fontWeight: "600" },
  button: {
    backgroundColor: colors.accent,
    borderRadius: 999,
    paddingHorizontal: 18,
    paddingVertical: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: { color: colors.accentText, fontSize: 15, fontWeight: "600" },
  ghostButton: {
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  ghostText: { color: colors.text, fontSize: 14 },
  input: {
    color: colors.text,
    backgroundColor: colors.panelAlt,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: 14,
    paddingVertical: 11,
    fontSize: 15,
  },
});
