import type { UILanguage } from "../src/lib/uiLanguage.js";

export function localizedPanelTitle(
  title: { default: string; en?: string; "zh-CN"?: string },
  language: UILanguage,
): string {
  return (language === "en" ? title.en : title["zh-CN"]) || title.default;
}
