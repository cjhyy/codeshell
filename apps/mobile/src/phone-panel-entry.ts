import { remoteDeviceCredential } from "@codeshell/web/lib/accountRelaySession";
import { hostUrl, remotePlatform } from "@codeshell/web/lib/platform";
import type { UILanguage } from "@codeshell/web/lib/uiLanguage";

const ENTRY_PATH = "/mobile/";
export interface PhonePanelPage {
  uri: string;
  headers?: Record<string, string>;
}

const API_PATH = "/api/v1/desktop/panel-entry";

export async function openPhonePanelEntry(
  origin: string,
  language: UILanguage,
  workspace: string | undefined,
  signal: AbortSignal,
): Promise<PhonePanelPage> {
  if (new URL(hostUrl("/")).origin !== origin) throw new Error("The Host changed");
  const platform = remotePlatform();
  const response = await platform.fetch(API_PATH, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      ...(workspace ? { "X-CodeShell-Workspace": encodeURIComponent(workspace) } : {}),
    },
    body: JSON.stringify(platform.gateway ? {} : remoteDeviceCredential()),
    signal,
  });
  if (!response.ok) throw new Error("Panel entry request failed");
  const { ticket } = await response.json();
  if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket))
    throw new Error("Invalid Panel entry");
  const entry = new URL(ENTRY_PATH, origin);
  entry.searchParams.set("phonePanels", language);
  if (platform.accountRelay()) {
    if (response.headers.get("x-codeshell-panel-relay") !== "1")
      throw new Error("The account relay does not support phone Panels");
    return { uri: entry.href, headers: { "X-CodeShell-Panel-Entry": ticket } };
  }
  entry.hash = new URLSearchParams({ ticket }).toString();
  return { uri: entry.href };
}

/**
 * What a WebView with Panels may open: its own page, and in frames the files of
 * a Panel. Android asks only about the page itself and leaves `topFrame` out.
 */
export function allowPhonePanelNavigation(
  requested: string,
  entry: string,
  topFrame: boolean | undefined,
): boolean {
  try {
    const url = new URL(requested);
    const expected = new URL(entry);
    if (url.origin !== expected.origin || url.username || url.password) return false;
    if (url.pathname.startsWith("/api/v1/panel-assets/")) return true;
    return (
      topFrame !== false && url.pathname === expected.pathname && url.search === expected.search
    );
  } catch {
    return false;
  }
}
