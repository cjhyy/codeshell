import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AppState, Modal, Pressable, Text, View } from "react-native";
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
    return () => setRuntimeUILanguage(undefined);
  }, [language]);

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

export function PhoneLanguageControl() {
  const { preference, language, choose, t } = usePhoneLanguage();
  const [visible, setVisible] = useState(false);

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("language")}
        hitSlop={8}
        onPress={() => setVisible(true)}
      >
        <Text style={ui.ghostText}>{language === "zh" ? "中" : "EN"}</Text>
      </Pressable>
      <Modal
        animationType="fade"
        transparent
        visible={visible}
        onRequestClose={() => setVisible(false)}
      >
        <View style={[ui.screen, { justifyContent: "center", padding: 28 }]}>
          <View style={[{ backgroundColor: colors.panel, borderRadius: 14, padding: 20, gap: 14 }]}>
            <Text style={ui.title}>{t("language")}</Text>
            {options.map((option) => (
              <Pressable
                key={option}
                accessibilityRole="radio"
                accessibilityState={{ checked: preference === option }}
                style={ui.ghostButton}
                onPress={() => {
                  choose(option);
                  setVisible(false);
                }}
              >
                <Text style={ui.ghostText}>
                  {option === "system" ? t("followSystem") : option === "zh" ? "中文" : "English"}
                </Text>
              </Pressable>
            ))}
            <Pressable
              accessibilityRole="button"
              style={ui.ghostButton}
              onPress={() => setVisible(false)}
            >
              <Text style={ui.ghostText}>{t("cancel")}</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </>
  );
}
