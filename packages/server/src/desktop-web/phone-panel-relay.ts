import type { IncomingMessage } from "node:http";

export const PHONE_PANEL_ENTRY_HEADER = "x-codeshell-panel-entry";
export const PHONE_PANEL_OPENED_HEADER = "x-codeshell-panel-opened";
export const PHONE_PANEL_RELAY_TTL = 10 * 60_000;
export const PANEL_ENTRY_API = "/api/v1/desktop/panel-entry";
const root = "/api/v1/panels";
const opaque = /^[A-Za-z0-9_-]{43}$/;
const entry = /^\/mobile\/\?phonePanels=(?:en|zh)$/;
const staticPath =
  /^\/mobile\/(?:manifest\.webmanifest|icon\.svg|assets\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)$/;

export function isOpaquePanelEntry(value: unknown): value is string {
  return typeof value === "string" && opaque.test(value);
}

export function isPhonePanelEntryPage(request: IncomingMessage): boolean {
  return (
    request.method === "GET" &&
    entry.test(request.url ?? "") &&
    request.headers["transfer-encoding"] === undefined &&
    (request.headers["content-length"] === undefined || request.headers["content-length"] === "0")
  );
}

export function isPanelRoute(method: string | undefined, pathname: string): boolean {
  return (method === "GET" && pathname === root) || pathname.startsWith(root + "/runtime/");
}

export function isPhonePanelRelayRoute(request: IncomingMessage): boolean {
  const raw = request.url ?? "";
  if (isPhonePanelEntryPage(request)) return true;
  if ((request.method === "GET" || request.method === "HEAD") && staticPath.test(raw)) return true;
  const pathname = raw.split("?", 1)[0]!;
  return (
    ["GET", "HEAD", "POST", "DELETE"].includes(request.method ?? "") &&
    isPanelRoute(request.method, pathname) &&
    new URL(pathname, "https://localhost").pathname === pathname
  );
}
