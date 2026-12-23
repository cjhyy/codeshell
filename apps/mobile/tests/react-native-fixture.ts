// Bun shares the first module's exports across the mobile suite. Register the same
// native primitives for picker, remembered computers and terminal in any test order.
import { mock } from "bun:test";
import React from "react";

type Props = Record<string, any>;
const host =
  (tag: string) =>
  ({ children, onPress, disabled, accessibilityLabel, accessibilityRole, style }: Props) =>
    React.createElement(
      tag,
      {
        onClick: disabled ? undefined : onPress,
        disabled,
        "aria-label": accessibilityLabel,
        role: accessibilityRole,
        "data-flex": style?.flex === undefined ? undefined : String(style.flex),
      },
      children,
    );
export const alerts: Array<{ title: string; body: string; buttons: Props[] }> = [];
const listeners = new Set<(state: string) => void>();
export const appState = {
  currentState: "active",
  emit(state: string) {
    this.currentState = state;
    listeners.forEach((listener) => listener(state));
  },
  addEventListener(_event: string, listener: (state: string) => void) {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  },
};
mock.module("react-native", () => ({
  AppState: appState,
  ActivityIndicator: host("div"),
  FlatList: ({ data, ListEmptyComponent, ListFooterComponent }: Props) =>
    React.createElement("div", null, !data?.length && ListEmptyComponent, ListFooterComponent),
  TextInput: host("input"),
  Keyboard: { dismiss: () => {} },
  Platform: { OS: "ios" },
  View: host("div"),
  Text: host("span"),
  Pressable: host("button"),
  ScrollView: host("div"),
  Modal: host("div"),
  KeyboardAvoidingView: host("div"),
  RefreshControl: () => null,
  Switch: host("input"),
  Image: ({ source }: Props) => React.createElement("img", { src: JSON.stringify(source) }),
  Alert: {
    alert: (title: string, body: string, buttons: Props[]) => alerts.push({ title, body, buttons }),
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Appearance: { getColorScheme: () => "dark" },
}));
