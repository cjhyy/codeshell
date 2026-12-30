import { initThemePreference } from "./theme.js";
import { isPublicWebsiteOrigin } from "./website-routes.js";

// Match the top edge of each public page. Private Hosts keep their own defaults.
export function initWebsiteTheme(url: URL) {
  if (!isPublicWebsiteOrigin(url)) return initThemePreference();
  const path = url.pathname.replace(/\/$/, "");
  if (path === "" || path === "/signup" || path === "/login")
    return initThemePreference({ light: "#fcf2dc", dark: "#062029" });
  if (path === "/app") return initThemePreference({ light: "#fcfcf9", dark: "#102025" });
  return initThemePreference();
}
