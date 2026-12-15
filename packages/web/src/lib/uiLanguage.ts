export type UILanguage = "zh" | "en";

export const UI_LANGUAGE_STORAGE_KEY = "codeshell.uiLanguage";
export const UI_LANGUAGE_CHANGE_EVENT = "codeshell:language-changed";
let accountLanguage: UILanguage | undefined;

let runtimeLanguage: UILanguage | undefined;
const runtimeListeners = new Set<() => void>();

/** Set the in-memory preference for clients with their own storage, such as React Native. */
export function setRuntimeUILanguage(language: UILanguage | undefined): void {
  if (runtimeLanguage === language) return;
  runtimeLanguage = language;
  for (const change of runtimeListeners) change();
}

/** React Native has no storage events. Web also follows other tabs and account changes. */
export function subscribeUILanguage(change: () => void): () => void {
  const browser = typeof window === "undefined" ? undefined : window;
  const storage = (e: StorageEvent) => {
    if (e.key === null || e.key === UI_LANGUAGE_STORAGE_KEY) change();
  };
  runtimeListeners.add(change);
  browser?.addEventListener?.(UI_LANGUAGE_CHANGE_EVENT, change);
  browser?.addEventListener?.("storage", storage);
  return () => {
    runtimeListeners.delete(change);
    browser?.removeEventListener?.(UI_LANGUAGE_CHANGE_EVENT, change);
    browser?.removeEventListener?.("storage", storage);
  };
}

/** An old saved key is an explicit device override. A missing key inherits. */
export function deviceUILanguage(): UILanguage | undefined {
  if (runtimeLanguage) return runtimeLanguage;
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
