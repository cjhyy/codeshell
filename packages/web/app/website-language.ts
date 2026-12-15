import React from "react";
import {
  deviceUILanguage,
  loadUILanguage,
  subscribeUILanguage as subscribe,
} from "../src/lib/uiLanguage.js";

export function websiteLocale() {
  return loadUILanguage() === "en" ? "en-US" : "zh-CN";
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
