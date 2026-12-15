import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Feather from "@expo/vector-icons/Feather";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { setRuntimeUILanguage, type UILanguage } from "@codeshell/web/lib/uiLanguage";
import { phoneTranslate, type PhoneTranslate } from "./phone-messages";
import { colors, ui } from "./theme";

const STORAGE_KEY = "app.uiLanguage";
type Preference = "system" | UILanguage;
const options = ["system", "zh", "en"] as const;

export function resolvePhoneLanguage(locale: string): UILanguage {
  return /^en(?:[-_]|$)/i.test(locale) ? "en" : "zh";
}

function systemLanguage(): UILanguage {
  return resolvePhoneLanguage(Intl.DateTimeFormat().resolvedOptions().locale);
}

const Language = createContext<{
  preference: Preference;
  language: UILanguage;
  choose: (preference: Preference) => void;
  t: PhoneTranslate;
} | null>(null);

export function PhoneLanguageProvider({ children }: { children: React.ReactNode }) {
  const [preference, setPreference] = useState<Preference>("system");
  const [system, setSystem] = useState(systemLanguage);
  const [ready, setReady] = useState(false);
  const chosen = useRef(false);
  const pendingWrite = useRef(Promise.resolve());
  const language = preference === "system" ? system : preference;

  useEffect(() => {
    let mounted = true;
    void AsyncStorage.getItem(STORAGE_KEY)
      .then((saved) => {
        if (mounted && !chosen.current && (saved === "zh" || saved === "en")) setPreference(saved);
      })
      .catch(() => {})
      .finally(() => {
        if (mounted) setReady(true);
      });
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") setSystem(systemLanguage());
    });
    return () => {
      mounted = false;
      listener.remove();
    };
  }, []);

  useEffect(() => {
    setRuntimeUILanguage(language);
  }, [language]);
  // A language change must not briefly publish the device fallback to the shared client.
  useEffect(() => () => setRuntimeUILanguage(undefined), []);

  const choose = useCallback((next: Preference) => {
    chosen.current = true;
    setPreference(next);
    pendingWrite.current = pendingWrite.current
      .then(() =>
        next === "system"
          ? AsyncStorage.removeItem(STORAGE_KEY)
          : AsyncStorage.setItem(STORAGE_KEY, next),
      )
      .catch(() => {});
  }, []);

  const value = useMemo<NonNullable<React.ContextType<typeof Language>>>(
    () => ({ preference, language, choose, t: (key, args) => phoneTranslate(language, key, args) }),
    [preference, language, choose],
  );
  return <Language.Provider value={value}>{ready ? children : null}</Language.Provider>;
}

export function usePhoneLanguage() {
  const value = useContext(Language);
  if (!value) throw new Error("PhoneLanguageProvider is missing");
  return value;
}

export function PhoneLanguageSetting() {
  const { preference, choose, t } = usePhoneLanguage();
  const [expanded, setExpanded] = useState(false);
  const label = (option: Preference) =>
    option === "system" ? t("followSystem") : option === "zh" ? "中文" : "English";
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("language")}
        accessibilityState={{ expanded }}
        style={styles.row}
        onPress={() => setExpanded(!expanded)}
      >
        <Feather name="globe" size={17} color={colors.muted} />
        <Text style={[ui.text, { flex: 1 }]}>{t("language")}</Text>
        <Text style={ui.muted}>{label(preference)}</Text>
        <Feather name={expanded ? "chevron-up" : "chevron-down"} size={16} color={colors.muted} />
      </Pressable>
      {expanded &&
        options.map((option) => (
          <Pressable
            key={option}
            accessibilityRole="radio"
            accessibilityState={{ checked: preference === option }}
            aria-checked={preference === option}
            style={[styles.row, styles.option]}
            onPress={() => {
              choose(option);
              setExpanded(false);
            }}
          >
            <Text style={[ui.text, { flex: 1 }]}>{label(option)}</Text>
            {preference === option && <Feather name="check" size={16} color={colors.text} />}
          </Pressable>
        ))}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { ...ui.row, gap: 10, minHeight: 48, paddingHorizontal: 14 },
  option: { paddingLeft: 42, borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
});
