import { StyleSheet } from "react-native";

export const colors = {
  bg: "#0f1115",
  panel: "#171a21",
  panelAlt: "#1e222b",
  border: "#2a2f3a",
  text: "#e6e8ee",
  muted: "#8b93a5",
  accent: "#5b8cff",
  accentText: "#ffffff",
  ok: "#3ecf8e",
  warn: "#f5a524",
  err: "#ff5d5d",
  userBubble: "#2b3a5c",
};

export const ui = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  row: { flexDirection: "row", alignItems: "center" },
  text: { color: colors.text, fontSize: 15, lineHeight: 21 },
  muted: { color: colors.muted, fontSize: 13 },
  title: { color: colors.text, fontSize: 17, fontWeight: "600" },
  button: {
    backgroundColor: colors.accent,
    borderRadius: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonText: { color: colors.accentText, fontSize: 15, fontWeight: "600" },
  ghostButton: {
    borderRadius: 10,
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
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
});
