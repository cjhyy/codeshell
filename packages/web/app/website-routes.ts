import { validProjectId } from "./api-context.js";

export type AccountSection = "profile" | "security" | "sessions" | "connections";
export type AdminSection = "users" | "summary" | "audit" | "invitations";
export type WorkbenchView =
  | "chat"
  | "activity"
  | "history"
  | "files"
  | "links"
  | "panels"
  | "terminal"
  | "settings";
export type WorkspaceSettingsSection =
  | "overview"
  | "models"
  | "skills"
  | "mcp"
  | "appearance"
  | "shortcuts";
export type WebsiteRoute =
  | { kind: "workbench" }
  | { kind: "account"; section: AccountSection }
  | { kind: "admin"; section: AdminSection };

const accounts: AccountSection[] = ["profile", "security", "sessions", "connections"];
const administrators: AdminSection[] = ["users", "summary", "audit", "invitations"];

/** This bundle also serves local/private Hosts. Only the official public
 * deployment replaces the root with a product website. No network discovery. */
export function isPublicWebsiteOrigin(url: URL): boolean {
  return ["https://codeshell.site", "https://www.codeshell.site"].includes(url.origin);
}

/** Presentation only. Session authorization stays with Relay and the Desktop Host. */
export function isWebsiteComputer(url: URL): boolean {
  return (
    /^https:\/\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.devices\.codeshell\.site$/.test(
      url.origin,
    ) && /^\/mobile\/?$/.test(url.pathname)
  );
}

/** A public target hint never grants access; the signed-in directory must contain it.
 * null preserves an invalid hint as an error instead of falling back to another computer. */
export function websiteComputerTarget(url: URL): string | null | undefined {
  const values = url.searchParams.getAll("computer");
  if (!values.length) return undefined;
  return values.length === 1 && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(values[0])
    ? values[0]
    : null;
}

export function websiteCloudSelected(url: URL): boolean {
  if (websiteComputerTarget(url) !== undefined) return false;
  if (url.searchParams.get("target") === "choose") return false;
  const target = url.searchParams.get("target");
  if (
    target === "projects" ||
    (target === "cloud" && !isPublicWebsiteOrigin(url)) ||
    validProjectId(url.searchParams.get("project"))
  )
    return true;
  return !isPublicWebsiteOrigin(url) && !["/app", "/app/"].includes(url.pathname);
}

export function websitePlainChatSelected(url: URL): boolean {
  return (
    isPublicWebsiteOrigin(url) &&
    url.searchParams.get("target") !== "choose" &&
    websiteComputerTarget(url) === undefined &&
    !websiteCloudSelected(url)
  );
}

/** Registration accepts no callback, redirect, token or mode from the URL. */
export function isRegistrationRoute(url: URL): boolean {
  return url.pathname === "/register" || url.pathname === "/register/";
}

export function parseWebsiteRoute(url: URL): WebsiteRoute {
  if (url.pathname === "/admin" || url.pathname === "/admin/")
    return { kind: "admin", section: "summary" };
  if (url.pathname === "/api/v1/account/manage" || url.pathname === "/settings/account")
    return { kind: "account", section: "profile" };
  const account = /^\/settings\/account\/([^/]+)\/?$/.exec(url.pathname);
  if (account && accounts.includes(account[1] as AccountSection))
    return { kind: "account", section: account[1] as AccountSection };
  const admin = /^\/admin\/([^/]+)\/?$/.exec(url.pathname);
  if (admin && administrators.includes(admin[1] as AdminSection))
    return { kind: "admin", section: admin[1] as AdminSection };
  return { kind: "workbench" };
}

/** Only public computer/project/session selections survive a settings round trip. */
export function websiteRouteUrl(route: WebsiteRoute, current: URL): string {
  const query = new URLSearchParams();
  const computer = websiteComputerTarget(current);
  const target = current.searchParams.get("target");
  if (
    target === "tasks" ||
    target === "projects" ||
    target === "choose" ||
    (target === "cloud" && websiteCloudSelected(current))
  )
    query.set("target", target);
  if (computer !== undefined) {
    query.set("target", "choose");
    // Keep invalid selections visibly invalid, without copying untrusted input.
    query.set("computer", computer ?? "");
  }
  const chat = current.searchParams.get("chat");
  if (websitePlainChatSelected(current) && target !== "tasks" && validProjectId(chat))
    query.set("chat", chat);
  if (
    isPublicWebsiteOrigin(current) &&
    computer === undefined &&
    target !== "choose" &&
    current.searchParams.get("overlay") === "computers"
  )
    query.set("overlay", "computers");
  const task = current.searchParams.get("task");
  if (
    computer === undefined &&
    target === "tasks" &&
    validProjectId(task) &&
    !validProjectId(current.searchParams.get("project"))
  )
    query.set("task", task);
  const project = current.searchParams.get("project");
  const session = current.searchParams.get("session");
  if (computer === undefined && validProjectId(project)) {
    query.set("project", project);
    if (session && /^[A-Za-z0-9_-]{1,128}$/.test(session)) query.set("session", session);
  }
  const workbench = parseWorkbenchLocation(current);
  if (computer === undefined && workbench.view !== "chat") query.set("view", workbench.view);
  if (computer === undefined && workbench.view === "settings" && workbench.section !== "overview")
    query.set("section", workbench.section);
  const path =
    route.kind === "workbench"
      ? isPublicWebsiteOrigin(current)
        ? "/app"
        : "/"
      : route.kind === "account"
        ? `/settings/account/${route.section}`
        : `/admin/${route.section}`;
  return path + (query.size ? `?${query}` : "");
}

/** Only known same-origin workspace/settings routes may follow website login.
 * Rebuild their query so tokens, redirect chains and unknown parameters never survive. */
export function safeWebsiteReturn(value: string | null, origin: string): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020]/.test(value))
    return "/app";
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.hash) return "/app";
    const route = parseWebsiteRoute(url);
    if (route.kind === "workbench" && !["/app", "/app/"].includes(url.pathname)) return "/app";
    return websiteRouteUrl(route, url);
  } catch {
    return "/app";
  }
}

export function websiteAuthUrl(mode: "login" | "signup", destination = "/app"): string {
  return `/${mode}${destination === "/app" ? "" : `?returnTo=${encodeURIComponent(destination)}`}`;
}

export function parseWorkbenchLocation(url: URL): {
  view: WorkbenchView;
  section: WorkspaceSettingsSection;
} {
  const view = url.searchParams.get("view"),
    section = url.searchParams.get("section");
  return {
    view: ["activity", "history", "files", "links", "panels", "terminal", "settings"].includes(
      view ?? "",
    )
      ? (view as WorkbenchView)
      : "chat",
    section: ["models", "skills", "mcp", "appearance", "shortcuts"].includes(section ?? "")
      ? (section as WorkspaceSettingsSection)
      : "overview",
  };
}

export function sameWebsiteRoute(a: WebsiteRoute, b: WebsiteRoute): boolean {
  return (
    a.kind === b.kind && (a.kind === "workbench" || ("section" in b && a.section === b.section))
  );
}
