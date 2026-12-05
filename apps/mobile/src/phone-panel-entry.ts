import { remoteDeviceCredential } from "@codeshell/web/lib/accountRelaySession";
import { hostUrl, remotePlatform } from "@codeshell/web/lib/platform";
import type { UILanguage } from "@codeshell/web/lib/uiLanguage";

const ENTRY_PATH = "/mobile/";
const API_PATH = "/api/v1/desktop/panel-entry";

export async function openPhonePanelEntry(
  origin: string,
  language: UILanguage,
  workspace: string | undefined,
  signal: AbortSignal,
): Promise<string> {
  if (new URL(hostUrl("/")).origin !== origin) throw new Error("The Host changed");
  const response = await remotePlatform().fetch(API_PATH, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      ...(workspace ? { "X-CodeShell-Workspace": encodeURIComponent(workspace) } : {}),
    },
    body: JSON.stringify(remoteDeviceCredential()),
    signal,
  });
  if (!response.ok) throw new Error("Panel entry request failed");
  const { ticket } = await response.json();
  if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket))
    throw new Error("Invalid Panel entry");
  const entry = new URL(ENTRY_PATH, origin);
  entry.searchParams.set("phonePanels", language);
  entry.hash = new URLSearchParams({ ticket }).toString();
  return entry.href;
}

export function allowPhonePanelNavigation(
  requested: string,
  entry: string,
  topFrame: boolean,
): boolean {
  try {
    const url = new URL(requested);
    const expected = new URL(entry);
    if (url.origin !== expected.origin || url.username || url.password) return false;
    if (url.pathname.startsWith("/api/v1/panel-assets/")) return true;
    return topFrame && url.pathname === expected.pathname && url.search === expected.search;
  } catch {
    return false;
  }
}
