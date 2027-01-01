import { botTone, type BotPerson } from "@codeshell/web/lib/botChats";
import Feather from "@expo/vector-icons/Feather";
import { StyleSheet, Text, View } from "react-native";
import { colors, ui } from "./theme";

export function Portrait({ people, size = 45 }: { people: BotPerson[]; size?: number }) {
  const multi = people.length > 1;
  const side = multi ? (size - 8) / 2 : size;
  return (
    <View style={[styles.avatar, { width: size, height: size }]}>
      {people.slice(0, 4).map(({ name, label, tone }, i) => {
        const [backgroundColor, color] = botTone(name, tone);
        return (
          <View
            key={name + i}
            style={{
              backgroundColor,
              width: side,
              height: side,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 4,
              marginHorizontal: i === 0 && people.length === 3 ? side * 0.6 : 0,
            }}
          >
            <Text
              allowFontScaling={false}
              style={{ fontSize: side * 0.49, fontWeight: "600", color }}
            >
              {Array.from(label.trim())[0]?.toUpperCase()}
            </Text>
          </View>
        );
      })}
      {!people.length && <Feather name="users" size={20} color={colors.text} />}
    </View>
  );
}

const styles = StyleSheet.create({
  avatar: {
    ...ui.row,
    flexWrap: "wrap",
    justifyContent: "center",
    alignContent: "center",
    gap: 2,
    borderRadius: 11,
    overflow: "hidden",
    backgroundColor: colors.panelAlt,
  },
});
