import Feather from "@expo/vector-icons/Feather";
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { groupModelOptions } from "@codeshell/web/lib/modelGroups";
import type { ModelOption } from "./model-options";
import { colors, ui } from "./theme";

export function Choice({
  title,
  detail,
  selected,
  danger,
  disabled,
  onPress,
}: {
  title: string;
  detail?: string;
  selected: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.choice,
        pressed && { backgroundColor: colors.panelAlt },
        disabled && { opacity: 0.45 },
      ]}
    >
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={[ui.text, danger && selected && { color: colors.err }]} numberOfLines={1}>
          {title}
        </Text>
        {detail ? (
          <Text style={ui.muted} numberOfLines={2}>
            {detail}
          </Text>
        ) : null}
      </View>
      {selected ? <Feather name="check" size={18} color={colors.text} /> : null}
    </Pressable>
  );
}

function GroupList<T>({
  groups,
  currentGroup,
  currentLabel,
  children,
}: {
  groups: { provider: string; options: T[] }[];
  currentGroup?: string;
  currentLabel?: string;
  children: (items: T[]) => ReactNode;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  return groups.map((group) => {
    const open = expanded === group.provider;
    return (
      <View key={group.provider}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setExpanded(open ? null : group.provider)}
          style={({ pressed }) => [
            styles.provider,
            pressed && { backgroundColor: colors.panelAlt },
          ]}
        >
          <View style={{ flex: 1, gap: 3 }}>
            <Text style={[ui.text, { fontWeight: "600" }]}>{group.provider}</Text>
            {currentGroup === group.provider && (
              <Text numberOfLines={1} style={ui.muted}>
                已选 · {currentLabel}
              </Text>
            )}
          </View>
          <Text style={ui.muted}>{group.options.length}</Text>
          <Feather name={open ? "chevron-up" : "chevron-down"} color={colors.muted} size={16} />
        </Pressable>
        {open && <View style={styles.options}>{children(group.options)}</View>}
      </View>
    );
  });
}

export function ModelGroups<T extends { provider: string; publisher?: string }>({
  options,
  selected,
  children,
}: {
  options: T[];
  selected?: ModelOption;
  children: (option: T) => ReactNode;
}) {
  return (
    <GroupList
      groups={groupModelOptions(options)}
      currentGroup={selected?.provider}
      currentLabel={selected?.label}
    >
      {(items) => {
        if (!items.some((item) => item.publisher)) return items.map(children);
        const publishers = groupModelOptions(items, (item) => item.publisher ?? "其他模型");
        if (publishers.length === 1) return items.map(children);
        return (
          <GroupList
            groups={publishers}
            currentGroup={
              items[0].provider === selected?.provider
                ? (selected.publisher ?? "其他模型")
                : undefined
            }
            currentLabel={selected?.label}
          >
            {(models) => models.map(children)}
          </GroupList>
        );
      }}
    </GroupList>
  );
}

export function ModelChoices({
  options,
  value,
  disabled,
  onSelect,
}: {
  options: ModelOption[];
  value?: string;
  disabled: boolean;
  onSelect: (option: ModelOption) => void;
}) {
  return (
    <ModelGroups options={options} selected={options.find((o) => o.value === value)}>
      {(o) => (
        <Choice
          key={o.value}
          title={o.label}
          detail={o.detail}
          selected={o.value === value}
          disabled={disabled}
          onPress={() => onSelect(o)}
        />
      )}
    </ModelGroups>
  );
}

const styles = StyleSheet.create({
  choice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 48,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  provider: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  options: { borderLeftWidth: 2, borderLeftColor: colors.border, marginLeft: 14 },
});
