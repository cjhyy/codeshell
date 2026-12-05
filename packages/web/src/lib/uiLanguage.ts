export type UILanguage = "zh" | "en";

export const UI_LANGUAGE_STORAGE_KEY = "codeshell.uiLanguage";
export const UI_LANGUAGE_CHANGE_EVENT = "codeshell:language-changed";
let accountLanguage: UILanguage | undefined;

/** An old saved key is an explicit device override. A missing key inherits. */
export function deviceUILanguage(): UILanguage | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(UI_LANGUAGE_STORAGE_KEY);
    return raw === "zh" || raw === "en" ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function loadUILanguage(): UILanguage {
  return deviceUILanguage() ?? accountLanguage ?? "zh";
}

function notifyLanguage(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(UI_LANGUAGE_CHANGE_EVENT));
}

export function setAccountUILanguage(language: UILanguage | undefined): void {
  if (accountLanguage === language) return;
  accountLanguage = language;
  notifyLanguage();
}

export function saveUILanguage(lang: UILanguage): void {
  try {
    globalThis.localStorage?.setItem(UI_LANGUAGE_STORAGE_KEY, lang);
  } catch {
    return;
  }
  notifyLanguage();
}

export function followAccountUILanguage(): void {
  try {
    globalThis.localStorage?.removeItem(UI_LANGUAGE_STORAGE_KEY);
  } catch {
    return;
  }
  notifyLanguage();
}

export function languageLabel(lang: UILanguage): string {
  return lang === "zh" ? "中文" : "English";
}
