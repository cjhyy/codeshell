import React from "react";
import {
  deviceUILanguage,
  loadUILanguage,
  UI_LANGUAGE_CHANGE_EVENT,
  UI_LANGUAGE_STORAGE_KEY,
} from "../src/lib/uiLanguage.js";

export function websiteLocale() {
  return loadUILanguage() === "en" ? "en-US" : "zh-CN";
}

function subscribe(change: () => void) {
  const storage = (e: StorageEvent) => {
    if (e.key === null || e.key === UI_LANGUAGE_STORAGE_KEY) change();
  };
  window.addEventListener(UI_LANGUAGE_CHANGE_EVENT, change);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(UI_LANGUAGE_CHANGE_EVENT, change);
    window.removeEventListener("storage", storage);
  };
}

export function initWebsiteLanguage() {
  const apply = () => {
    document.documentElement.lang = websiteLocale();
  };
  apply();
  return subscribe(apply);
}

export function useWebsiteLanguage() {
  return React.useSyncExternalStore(subscribe, loadUILanguage, loadUILanguage);
}
export function useDeviceLanguage() {
  return React.useSyncExternalStore(subscribe, deviceUILanguage, deviceUILanguage);
}
