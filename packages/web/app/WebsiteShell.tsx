import { watchWorkspaceViewport } from "./workspace-viewport.js";
import { useWebsiteLanguage } from "./website-language.js";
import { WebsiteWordmark } from "./WebsiteWordmark.js";
import { SiteLandscape } from "./SiteLandscape.js";
import React from "react";
import {
  AccountSettings,
  AdminConsole,
  App,
  CloudChat,
  loadProjectView,
} from "./deferred-pages.js";
import type { CloudChatDrafts } from "./CloudChat.js";
import { SessionDrafts } from "./drafts.js";
import { AuthGate } from "./AuthGate.js";
import type { AccountProject } from "./CloudProjectAccount.js";
import type { CloudProjectTool } from "./CloudWorkbenchPage.js";
import { ProjectsGate, type RuntimeProject } from "./ProjectsGate.js";
import { EnvironmentApiContext } from "./EnvironmentMenu.js";
import { AccountSessionProvider, useAccountSession } from "./AccountSessionProvider.js";
import { WebsiteLogin, WebsiteRegistration } from "./WebsiteLogin.js";
import { accountFeatureMessage, useAccountFeature } from "./useAccountFeature.js";
import {
  detectWebsiteCloud,
  logoutWebsiteCloudSession,
  matchesWebsiteTarget,
  parseWebsiteCloudSession,
  type WebsiteCloudCapability,
} from "./website-cloud.js";
import {
  isRegistrationRoute,
  isPublicWebsiteOrigin,
  parseWebsiteRoute,
  safeWebsiteReturn,
  websiteAuthUrl,
  websiteRouteUrl,
  websiteCloudSelected,
  websitePlainChatSelected,
  websiteComputerTarget,
  type WebsiteRoute,
} from "./website-routes.js";
import { browserId, type CloudManagementSession } from "./auth.js";
import "./website.css";
import { ThemeToggle } from "./ThemeToggle.js";
import { withAccountCookieLock } from "./account-cookie-lock.js";
import { AccountWebError, parseAccountSession } from "./account-api.js";
import { DesktopLoginPage, desktopLoginRequest } from "./DesktopLogin.js";
import { DesktopRemoteAccessPage, desktopRemoteAccessRequest } from "./DesktopRemoteAccess.js";
import { WebsiteHome } from "./WebsiteHome.js";
import { WebsiteDialog } from "./WebsiteDialog.js";
import { WebsiteDestinations } from "./WebsiteDestinations.js";
import { validProjectId } from "./api-context.js";
import type { WorkbenchNavigation } from "./workbench-types.js";
import type { AccountChatFeatureParams } from "../src/account/features.js";

function WebsiteRedirect({ to }: { to: string }) {
  React.useEffect(() => {
    window.location.replace(to);
  }, [to]);
  return (
    <main className="auth-page">
      <p role="status">正在打开页面…</p>
      <a href={to}>继续</a>
    </main>
  );
}

function WebsiteSignIn({ url }: { url: URL }) {
  const account = useAccountSession();
  const destination = safeWebsiteReturn(url.searchParams.get("returnTo"), url.origin);
  if (account.session?.authenticated) return <WebsiteRedirect to={destination} />;
  return (
    <WebsiteLogin
      websiteAuth={url.pathname.replace(/\/$/, "") === "/signup" ? "signup" : "login"}
      destination={destination}
    />
  );
}

function WebsiteRequireSignIn() {
  const account = useAccountSession();
  if (!account.ready || account.busy)
    return (
      <main className="auth-page">
        <p role="status">正在读取登录状态…</p>
        {account.error ? (
          <>
            <p role="alert">{account.error}</p>
            <button className="website-button" onClick={() => void account.restore()}>
              重试连接
            </button>
          </>
        ) : null}
      </main>
    );
  const url = new URL(window.location.href);
  return (
    <WebsiteRedirect
      to={websiteAuthUrl("login", safeWebsiteReturn(url.pathname + url.search, url.origin))}
    />
  );
}

export function WebsiteEntry({ setupToken }: { setupToken: string }) {
  const url = new URL(window.location.href);
  const registration = isRegistrationRoute(url);
  const desktopLogin = url.pathname === "/desktop-login" || url.pathname === "/desktop-login/";
  const desktopRemote = url.pathname === "/remote-access" || url.pathname === "/remote-access/";
  const publicWebsite = isPublicWebsiteOrigin(url) && !setupToken;
  const publicHome = publicWebsite && url.pathname === "/";
  const publicAuth =
    publicWebsite && ["/login", "/login/", "/signup", "/signup/"].includes(url.pathname);
  const [capability, setCapability] = React.useState<WebsiteCloudCapability | null>();
  const [error, setError] = React.useState("");
  const [retry, setRetry] = React.useState(0);
  React.useEffect(() => {
    if (publicWebsite || registration || desktopLogin || desktopRemote) return;
    const controller = new AbortController();
    setError("");
    void detectWebsiteCloud(globalThis.fetch, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setCapability(value);
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : "无法连接工作台，请重试。");
      });
    return () => controller.abort();
  }, [retry, registration, desktopLogin, desktopRemote, publicWebsite]);
  if (publicHome) {
    // Older desktop/project links explicitly selected a project at /. Keep
    // those selections usable without turning an ordinary homepage visit into login.
    if (validProjectId(url.searchParams.get("project")))
      return <WebsiteRedirect to={websiteRouteUrl({ kind: "workbench" }, url)} />;
    return <WebsiteHome />;
  }
  if (publicAuth)
    return (
      <AccountSessionProvider>
        <WebsiteSignIn url={url} />
      </AccountSessionProvider>
    );
  if (desktopLogin)
    return (
      <AccountSessionProvider>
        <DesktopLoginPage request={desktopLoginRequest(url)} />
      </AccountSessionProvider>
    );
  if (desktopRemote)
    return (
      <AccountSessionProvider>
        <DesktopRemoteAccessPage request={desktopRemoteAccessRequest(url)} />
      </AccountSessionProvider>
    );
  if (registration)
    return (
      <AccountSessionProvider>
        <WebsiteRegistration />
      </AccountSessionProvider>
    );
  if (publicWebsite)
    return (
      <AccountSessionProvider>
        <WebsiteShell />
      </AccountSessionProvider>
    );
  if (capability === null) return <AuthGate setupToken={setupToken} />;
  if (capability)
    return (
      <AccountSessionProvider>
        <WebsiteShell capability={capability} />
      </AccountSessionProvider>
    );
  return (
    <main className="auth-page">
      <section className="auth-card">
        <h1>CodeShell</h1>
        {error ? (
          <>
            <p role="alert" className="form-error">
              {error}
            </p>
            <button className="send" onClick={() => setRetry((previous) => previous + 1)}>
              重试连接
            </button>
          </>
        ) : (
          <p role="status">正在连接工作台…</p>
        )}
      </section>
    </main>
  );
}

function WebsiteAccountMenu({
  go,
  logout,
  expanded = false,
}: {
  go: (route: WebsiteRoute) => void;
  logout: () => void;
  expanded?: boolean;
}) {
  const account = useAccountSession();
  const en = useWebsiteLanguage() === "en";
  const user = account.session?.account;
  const details = React.useRef<HTMLDetailsElement>(null);
  const openLabel = en ? "Open account menu" : "打开账号菜单";
  React.useEffect(() => {
    const menu = details.current;
    if (!menu) return;
    const dismiss = (event: Event) => {
      if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, []);
  return (
    <details
      ref={details}
      className={
        expanded ? "website-account-menu website-account-menu-expanded" : "website-account-menu"
      }
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !details.current?.open) return;
        event.stopPropagation();
        details.current.open = false;
        details.current.querySelector("summary")?.focus();
      }}
    >
      <summary
        aria-label={
          expanded && user?.displayName ? `${openLabel} · ${user.displayName}` : openLabel
        }
      >
        <span
          className="website-account-initial"
          aria-hidden="true"
          data-initial={Array.from(user?.displayName || "C")[0]}
        />
        {expanded ? <span className="website-account-name">{user?.displayName}</span> : null}
      </summary>
      <div className="website-account-popover">
        <strong>{user?.displayName}</strong>
        <small>@{user?.username}</small>
        <div className="website-account-theme">
          <span>{en ? "Appearance" : "外观"}</span>
          <ThemeToggle />
        </div>
        <button
          onClick={(event) => {
            event.currentTarget.closest("details")?.removeAttribute("open");
            go({ kind: "account", section: "profile" });
          }}
        >
          {en ? "Account settings" : "账号设置"}
        </button>
        {user?.role === "admin" ? (
          <button
            onClick={(event) => {
              event.currentTarget.closest("details")?.removeAttribute("open");
              go({ kind: "admin", section: "summary" });
            }}
          >
            {en ? "Admin console" : "管理后台"}
          </button>
        ) : null}
        {isPublicWebsiteOrigin(new URL(window.location.href)) ? (
          <button onClick={() => window.location.assign("/")}>
            {en ? "Return to website" : "返回官网"}
          </button>
        ) : null}
        <button disabled={account.busy} onClick={logout}>
          {en ? "Sign out" : "退出登录"}
        </button>
      </div>
    </details>
  );
}

function WebsiteRuntimeAccountMenu({
  navigation,
  register,
  go,
  logout,
}: {
  navigation: WorkbenchNavigation;
  register: (guard: WorkbenchNavigation["leaveWorkspace"] | null) => void;
  go: (route: WebsiteRoute) => void;
  logout: () => void;
}) {
  React.useLayoutEffect(() => {
    register(navigation.leaveWorkspace);
    return () => register(null);
  }, [navigation.leaveWorkspace, register]);
  return (
    <WebsiteAccountMenu
      expanded
      go={(route) => {
        navigation.closeSidebar?.();
        go(route);
      }}
      logout={() => navigation.leaveWorkspace(logout)}
    />
  );
}

const adminSections = [
  ["summary", "概览"],
  ["users", "账号管理"],
  ["invitations", "邀请码"],
  ["audit", "操作记录"],
] as const;
const englishSettingsSections = {
  summary: "Overview",
  users: "Accounts",
  invitations: "Invitations",
  audit: "Activity log",
  profile: "Account profile",
  security: "Security",
  sessions: "My devices",
  connections: "Connections",
};

const accountSections = [
  ["profile", "账号资料"],
  ["security", "安全"],
  ["sessions", "我的设备"],
  ["connections", "连接"],
] as const;

function WebsiteSettingsSurface({
  route,
  identity,
  go,
  publicWebsite,
  administrator,
  invitations,
  menu,
  leaveWorkspace,
}: {
  route: Exclude<WebsiteRoute, { kind: "workbench" }>;
  identity: string;
  go: (next: WebsiteRoute) => void;
  publicWebsite: boolean;
  administrator: boolean;
  invitations: boolean;
  menu: React.ReactNode;
  leaveWorkspace: (action: () => void) => void;
}) {
  const admin = route.kind === "admin";
  const en = useWebsiteLanguage() === "en";
  const title = admin ? (en ? "Admin console" : "管理后台") : en ? "Account settings" : "账号设置";
  const sections = admin
    ? adminSections
        .filter(([id]) => id !== "invitations" || invitations)
        .map(([section, label]) => ({
          route: { kind: "admin", section } as const,
          label: en ? englishSettingsSections[section] : label,
        }))
    : accountSections.map(([section, label]) => ({
        route: { kind: "account", section } as const,
        label: en ? englishSettingsSections[section] : label,
      }));
  const navigation = (
    <nav aria-label={title}>
      {sections.map(({ route: next, label }) => (
        <button
          key={next.section}
          aria-current={next.section === route.section ? "page" : undefined}
          onClick={() => go(next)}
        >
          {label}
        </button>
      ))}
      {!admin && administrator && (
        <button onClick={() => go({ kind: "admin", section: "summary" })}>
          {en ? "Admin console ↗" : "管理后台 ↗"}
        </button>
      )}
    </nav>
  );
  const content = admin ? (
    <AdminConsole key={`${identity}:${route.section}`} section={route.section} go={go} />
  ) : (
    <AccountSettings key={`${identity}:${route.section}`} route={route} go={go} />
  );
  const dismiss = () => go({ kind: "workbench" });
  if (publicWebsite)
    return (
      <WebsiteDialog title={title} navigation={navigation} onDismiss={dismiss}>
        {content}
      </WebsiteDialog>
    );
  return (
    <div
      className={admin ? "website-settings-shell website-admin-shell" : "website-settings-shell"}
    >
      <aside className="website-settings-nav">
        <a
          className="website-brand"
          href="/"
          aria-label="CodeShell 官网"
          onClick={(event) => {
            event.preventDefault();
            leaveWorkspace(() => window.location.assign("/"));
          }}
        >
          <WebsiteWordmark />
        </a>
        <button className="website-back" onClick={dismiss}>
          {en ? "← Back to workbench" : "← 返回工作台"}
        </button>
        <p className="website-eyebrow">{title}</p>
        {navigation}
        <div className="website-settings-avatar">{menu}</div>
      </aside>
      <main className={admin ? "website-admin-main" : undefined}>{content}</main>
    </div>
  );
}

function WebsiteShell({ capability }: { capability?: WebsiteCloudCapability }) {
  const account = useAccountSession();
  const cloudFeature = useAccountFeature("cloud.projects");
  // A deployment or account without `cloud.chat` must not land on a chat that can only fail.
  const chatFeature = useAccountFeature("cloud.chat");
  const [route, setRoute] = React.useState(() => parseWebsiteRoute(new URL(window.location.href)));
  const [cloudSelected, setCloudSelected] = React.useState(() =>
    websiteCloudSelected(new URL(window.location.href)),
  );
  const [plainChat, setPlainChat] = React.useState(() =>
    websitePlainChatSelected(new URL(window.location.href)),
  );
  const [chatMounted, setChatMounted] = React.useState(false);
  const [projectIntent, setProjectIntent] = React.useState<{ tool?: CloudProjectTool }>();
  const [projectOpen, setProjectOpen] = React.useState(false);
  const hiddenDrafts = React.useRef(new Set<boolean>());
  const rememberHiddenDraft = React.useCallback((tasks: boolean, pending: boolean) => {
    if (pending) hiddenDrafts.current.add(tasks);
    else hiddenDrafts.current.delete(tasks);
  }, []);
  const [computerTarget, setComputerTarget] = React.useState(() =>
    websiteComputerTarget(new URL(window.location.href)),
  );
  const [cloudGrant, setCloudGrant] = React.useState<{
    session: CloudManagementSession;
    identity: string;
  } | null>(null);
  const cloudGrantRef = React.useRef(cloudGrant);
  cloudGrantRef.current = cloudGrant;
  const [cloudError, setCloudError] = React.useState("");
  const [connecting, setConnecting] = React.useState(false);
  const [loggingOut, setLoggingOut] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const revision = React.useRef(0);
  const workspaceLeaveGuard = React.useRef<WorkbenchNavigation["leaveWorkspace"] | null>(null);
  const registerLeaveGuard = React.useCallback(
    (guard: WorkbenchNavigation["leaveWorkspace"] | null) => {
      workspaceLeaveGuard.current = guard;
    },
    [],
  );
  const leaveWorkspace = (action: () => void) =>
    workspaceLeaveGuard.current ? workspaceLeaveGuard.current(action) : action();
  const identity = account.session?.authenticated
    ? `${account.session.account!.id}:${account.session.session!.id}`
    : null;
  // Browser history can remount either composer. A different login must get fresh stores.
  const conversations = React.useMemo(() => {
    const create = (): CloudChatDrafts => ({
      drafts: new SessionDrafts(),
      pending: new Map(),
      files: new Map(),
      unsavedId: browserId(),
      markers: new Map(),
    });
    return { chat: create(), tasks: create() };
  }, [identity]);
  const retainCloud =
    cloudFeature.state === "ready" ||
    (cloudFeature.state === "pending" && cloudFeature.reason === "service_unreachable");
  const cloudSession = cloudGrant?.identity === identity ? cloudGrant.session : null;
  const target = account.session?.cloudTarget;
  const accountId = account.session?.account?.id;
  // Once mounted, route-only navigation must not cancel an in-flight renewal:
  // cancellation after its cookie write would revoke the still-active workspace.
  const projectAccess = cloudSelected || Boolean(projectIntent);
  const matchingGrant = !!(
    cloudSession &&
    retainCloud &&
    cloudSession.audience === target?.cloudOrigin &&
    cloudSession.accountOrigin === target?.accountOrigin &&
    cloudSession.installationId === target?.installationId
  );
  const cloudAdmissionNeeded = projectAccess && (route.kind === "workbench" || matchingGrant);
  // Cancelling an in-flight exchange revokes the cookie it just issued. A temporary
  // outage can keep renewing an existing grant, but cannot start a new admission.
  const canRenew = cloudFeature.state === "ready" || matchingGrant;
  const publicWebsite = isPublicWebsiteOrigin(new URL(window.location.href));
  // Keep the current conversation on screen while the project UI loads alongside
  // admission. A cached dynamic import alone can still show a full-page Suspense fallback.
  const [projectView, setProjectView] = React.useState<typeof App>();
  React.useEffect(() => {
    if (!publicWebsite || !cloudAdmissionNeeded || projectView) return;
    void loadProjectView().then(
      (View) => setProjectView(() => View),
      // Preserve the normal retry and reload controls on import failure.
      () => setProjectView(() => App),
    );
  }, [publicWebsite, cloudAdmissionNeeded, projectView]);
  const lastConversation = React.useMemo(
    () => ({
      mode: "chat" as "chat" | "tasks",
      chat: null as string | null,
      tasks: null as string | null,
      project: undefined as string | undefined,
      recent: new Map() as AccountProject["recent"],
    }),
    [identity],
  );
  const location = new URL(window.location.href);
  const computersOpen =
    publicWebsite &&
    (location.searchParams.get("overlay") === "computers" ||
      location.searchParams.get("target") === "choose" ||
      computerTarget !== undefined);
  const openComputers = () => {
    if (computersOpen) return;
    const next = new URL(websiteRouteUrl({ kind: "workbench" }, location), location);
    next.searchParams.set("overlay", "computers");
    window.history.pushState({ websiteComputerOpened: true }, "", next.pathname + next.search);
    setRoute({ kind: "workbench" });
  };
  const closeComputers = () => {
    if (window.history.state?.websiteComputerOpened) {
      window.history.back();
      return;
    }
    const next = new URL(websiteRouteUrl({ kind: "workbench" }, location), location);
    next.searchParams.delete("overlay");
    next.searchParams.delete("computer");
    if (next.searchParams.get("target") === "choose") next.searchParams.delete("target");
    window.history.replaceState(null, "", next.pathname + next.search);
    setComputerTarget(undefined);
    setPlainChat(websitePlainChatSelected(next));
    setCloudSelected(websiteCloudSelected(next));
    setRoute({ kind: "workbench" });
  };
  const go = (next: WebsiteRoute) => {
    const current = new URL(window.location.href);
    const address = websiteRouteUrl(next, current);
    if (address === current.pathname + current.search) return;
    const depth = window.history.state?.websiteSettingsDepth ?? 0;
    if (next.kind === "workbench" && depth > 0) {
      window.history.go(-depth);
      return;
    }
    if (next.kind === "workbench") window.history.replaceState(null, "", address);
    else
      window.history.pushState(
        { websiteSettingsDepth: route.kind === "workbench" ? 1 : depth ? depth + 1 : 0 },
        "",
        address,
      );
    setRoute(next);
    if (next.kind === "workbench") {
      const url = new URL(window.location.href);
      setCloudSelected(websiteCloudSelected(url));
      setPlainChat(websitePlainChatSelected(url));
      setComputerTarget(websiteComputerTarget(url));
    }
    account.clearError();
    if (account.oauthPending) account.cancelGithub();
  };
  const taskMode =
    plainChat && new URL(window.location.href).searchParams.get("target") === "tasks";
  const selectDestination = (
    destination: "cloud" | "choose" | "chat" | "tasks",
    projectTool?: CloudProjectTool,
    projectId?: string,
    projectSession?: string,
  ) => {
    const current = new URL(window.location.href);
    if (plainChat && route.kind === "workbench") {
      const mode = taskMode ? "tasks" : "chat";
      const id = current.searchParams.get(taskMode ? "task" : "chat");
      lastConversation.mode = mode;
      lastConversation[mode] = validProjectId(id) ? id : null;
    }
    const next = new URL(websiteRouteUrl({ kind: "workbench" }, current), current);
    for (const selection of [
      "computer",
      "project",
      "session",
      "view",
      "section",
      "task",
      "chat",
      "overlay",
    ])
      next.searchParams.delete(selection);
    if (destination === "chat") next.searchParams.delete("target");
    else
      next.searchParams.set(
        "target",
        destination === "cloud" && publicWebsite ? "projects" : destination,
      );
    if (destination === "chat" || destination === "tasks") {
      const id = lastConversation[destination];
      if (id) next.searchParams.set(destination === "tasks" ? "task" : "chat", id);
    }
    if (destination === "cloud" && projectId) {
      next.searchParams.set("project", projectId);
      if (projectSession) next.searchParams.set("session", projectSession);
    }
    if (destination === "cloud" && projectTool) {
      next.searchParams.set("view", projectTool === "skills" ? "settings" : projectTool);
      if (projectTool === "skills") next.searchParams.set("section", "skills");
    }
    if (current.href === next.href) return;
    setComputerTarget(undefined);
    window.history.pushState(null, "", next.pathname + next.search);
    if (destination !== "cloud") setProjectOpen(false);
    setProjectIntent(undefined);
    setCloudSelected(destination === "cloud");
    setPlainChat(destination === "chat" || destination === "tasks");
    setRoute({ kind: "workbench" });
    account.clearError();
  };
  React.useEffect(() => {
    const pop = () => {
      const url = new URL(window.location.href);
      const next = parseWebsiteRoute(url);
      setRoute(next);
      // Account/admin routes keep the selected workspace and its renewal alive.
      // Only returning to a workbench URL changes the execution destination.
      if (next.kind === "workbench") {
        setProjectIntent(undefined);
        if (!websiteCloudSelected(url)) setProjectOpen(false);
        setCloudSelected(websiteCloudSelected(url));
        setPlainChat(websitePlainChatSelected(url));
        setComputerTarget(websiteComputerTarget(url));
      }
      if (account.oauthPending) account.cancelGithub();
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [account.oauthPending]);
  React.useEffect(() => {
    const epoch = ++revision.current;
    const controller = new AbortController();
    // Direct account/admin visits need no Cloud admission. A mounted workspace,
    // however, stays alive behind these pages: keep renewing its authority so
    // background requests cannot expire and unmount its drafts or leave guard.
    const previous = cloudGrantRef.current;
    const retainedGrant =
      projectAccess &&
      previous?.identity === identity &&
      retainCloud &&
      previous.session.audience === target?.cloudOrigin &&
      previous.session.accountOrigin === target?.accountOrigin &&
      previous.session.installationId === target?.installationId
        ? previous
        : null;
    setCloudGrant(retainedGrant);
    if (!retainedGrant) setProjectOpen(false);
    if (!cloudAdmissionNeeded) return () => controller.abort();
    setCloudError("");
    setConnecting(false);
    if (!identity || !accountId || !projectAccess) return () => controller.abort();
    if (!canRenew) return () => controller.abort();
    if (!target) {
      setCloudError("当前账号尚未分配云端环境。你仍可管理账号设置。");
      return () => controller.abort();
    }
    if (cloudFeature.params?.cloudOrigin !== target.cloudOrigin) {
      setCloudError("云端地址与当前账号配置不一致，请刷新后重试。");
      return () => controller.abort();
    }
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      if (controller.signal.aborted || epoch !== revision.current) return;
      setConnecting(true);
      setCloudError("");
      try {
        const confirmedCapability =
          capability ?? (await detectWebsiteCloud(globalThis.fetch, controller.signal));
        if (
          !confirmedCapability ||
          !matchesWebsiteTarget(confirmedCapability, target, window.location.origin)
        )
          throw new Error("云端环境与账号服务配置不一致，请联系管理员。");
        if (controller.signal.aborted || epoch !== revision.current) return;
        const ticket = await account.request<{
          ticket: string;
          expiresAt: number;
          cloudOrigin: string;
          installationId: string;
          accountOrigin: string;
        }>("/cloud-tickets", "POST", {}, controller.signal);
        if (
          !/^[A-Za-z0-9_-]{43}$/.test(ticket.ticket) ||
          !Number.isSafeInteger(ticket.expiresAt) ||
          ticket.expiresAt <= Date.now() ||
          ticket.expiresAt > Date.now() + 61000 ||
          ticket.cloudOrigin !== target.cloudOrigin ||
          ticket.accountOrigin !== target.accountOrigin ||
          ticket.installationId !== target.installationId
        )
          throw new Error("云端授权目标无效，请联系管理员。");
        const next = await withAccountCookieLock(async () => {
          if (controller.signal.aborted || epoch !== revision.current)
            throw new Error("账号状态已改变。");
          const fresh = parseAccountSession(await account.request("/session"));
          if (!fresh.authenticated || `${fresh.account!.id}:${fresh.session!.id}` !== identity) {
            void account.restore();
            throw new Error("其他页面已切换账号，请重新连接。");
          }
          const response = await fetch("/api/v1/cloud-browser/session", {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(10000),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ticket: ticket.ticket }),
          }).catch(() => {
            throw new AccountWebError("连接云端工作区失败，将自动重试。");
          });
          if (!response.ok)
            throw new AccountWebError("云端工作区登录未完成，请重试连接。", response.status);
          const result = parseWebsiteCloudSession(await response.json(), target, accountId);
          if (controller.signal.aborted || epoch !== revision.current) {
            await fetch("/api/v1/cloud-browser/logout", {
              method: "POST",
              credentials: "include",
              cache: "no-store",
              redirect: "error",
              signal: AbortSignal.timeout(10000),
              headers: { "Content-Type": "application/json" },
              body: "{}",
            });
            throw new Error("账号状态已改变。");
          }
          return result;
        });
        if (!controller.signal.aborted && epoch === revision.current) {
          setCloudGrant({ session: next, identity: identity! });
          refreshTimer = setTimeout(
            () => void connect(),
            Math.max(1000, next.expiresAt - Date.now() - 30000),
          );
        }
      } catch (cause) {
        if (!controller.signal.aborted && epoch === revision.current) {
          const transient =
            cause instanceof TypeError ||
            (cause instanceof DOMException &&
              (cause.name === "TimeoutError" || cause.name === "AbortError")) ||
            (cause instanceof AccountWebError &&
              (cause.status === 0 ||
                cause.status === 408 ||
                cause.status === 429 ||
                cause.status >= 500));
          if (transient && cloudGrantRef.current?.identity === identity)
            refreshTimer = setTimeout(() => void connect(), 5000);
          else setCloudGrant(null);
          setCloudError(cause instanceof Error ? cause.message : "无法连接云端工作区，请重试。");
        }
      } finally {
        if (!controller.signal.aborted && epoch === revision.current) setConnecting(false);
      }
    };
    void connect();
    return () => {
      controller.abort();
      clearTimeout(refreshTimer);
    };
  }, [
    cloudAdmissionNeeded,
    identity,
    target?.cloudOrigin,
    target?.installationId,
    target?.accountOrigin,
    capability,
    account.request,
    canRenew,
    retainCloud,
    cloudFeature.params?.cloudOrigin,
    projectAccess,
    attempt,
  ]);

  React.useEffect(() => {
    if (plainChat && route.kind === "workbench" && !computersOpen && identity) setChatMounted(true);
  }, [plainChat, route.kind, identity, computersOpen]);

  const logout = () => {
    if (
      hiddenDrafts.current.size &&
      !window.confirm("退出将丢弃其他对话中未发送的草稿，确定退出？")
    )
      return;
    const expected = cloudSession;
    setLoggingOut(true);
    revision.current++;
    setCloudGrant(null);
    void account
      .logout()
      .then((confirmed) => {
        if (confirmed && expected) return logoutWebsiteCloudSession(expected);
      })
      .catch(() => {})
      .finally(() => setLoggingOut(false));
  };
  if (loggingOut)
    return (
      <main className="auth-page">
        <p role="status">正在退出登录…</p>
      </main>
    );
  if (!account.session?.authenticated)
    return isPublicWebsiteOrigin(new URL(window.location.href)) ? (
      <WebsiteRequireSignIn />
    ) : (
      <WebsiteLogin />
    );
  const menu = <WebsiteAccountMenu go={go} logout={() => leaveWorkspace(logout)} />;
  const returnToChat = () => selectDestination(lastConversation.mode);
  const chatReachable = chatFeature.state !== "hidden" || lastConversation.mode === "tasks";
  const conversationBack =
    publicWebsite && chatReachable ? (
      <button className="website-back" onClick={returnToChat}>
        ← 返回聊天
      </button>
    ) : undefined;
  const unified = publicWebsite && (chatReachable || taskMode);
  const ProjectView = unified ? projectView : App;
  const projectVisible = cloudSelected && projectOpen && !!cloudSession && retainCloud;
  const recentProjects = (linked?: ReadonlyMap<string, (session: string) => void>) =>
    Array.from(lastConversation.recent, ([projectId, project]) => {
      const open = linked?.get(projectId);
      if (linked && !open) return [];
      return project.dialogs.map((dialog) => ({
        key: "project:" + projectId + ":" + dialog.id,
        title: dialog.title,
        source: project.name,
        updated: dialog.updated,
        open: () =>
          open ? open(dialog.id) : selectDestination("cloud", undefined, projectId, dialog.id),
      }));
    }).flat();
  const pickerTitle = projectIntent?.tool
    ? { files: "文件", panels: "面板", skills: "Skills" }[projectIntent.tool]
    : "项目";
  const closePicker = () => {
    setProjectIntent(undefined);
    if (cloudSelected && !projectVisible) returnToChat();
  };
  const enterProject = (project: RuntimeProject | null) => {
    setProjectOpen(!!project);
    if (!project) return;
    lastConversation.project = project.id;
    if (!cloudSelected) selectDestination("cloud", projectIntent?.tool, project.id);
    setProjectIntent(undefined);
  };
  const settings = route.kind !== "workbench";
  const administrator = account.session.account?.role === "admin";
  return (
    <EnvironmentApiContext.Provider value="/api/v1/cloud-browser/environment">
      {unified && (
        <div
          ref={watchWorkspaceViewport}
          hidden={projectVisible}
          inert={computersOpen || settings || projectAccess ? true : undefined}
          className="website-workbench-root"
        >
          <CloudChat
            key={identity}
            storage={conversations}
            taskMode={taskMode}
            visible={!projectVisible}
            loadChat={chatMounted || (!computersOpen && !settings && !cloudSelected)}
            onHiddenDraft={rememberHiddenDraft}
            chatEnabled={chatFeature.state !== "hidden"}
            relatedConversations={cloudFeature.state === "ready" ? recentProjects() : undefined}
            onConversation={(kind, id) => {
              lastConversation[kind] = id;
              selectDestination(kind);
            }}
            onComputers={openComputers}
            identity={identity!}
            chatFeature={
              chatFeature.params?.streaming === true
                ? (chatFeature.params as AccountChatFeatureParams)
                : undefined
            }
            onAccountSettings={() => go({ kind: "account", section: "profile" })}
            onProjects={
              cloudFeature.state === "ready" ? (tool) => setProjectIntent({ tool }) : undefined
            }
            renderAccountControl={(navigation) => (
              <WebsiteRuntimeAccountMenu
                navigation={navigation}
                register={registerLeaveGuard}
                go={go}
                logout={logout}
              />
            )}
          />
        </div>
      )}
      {!projectAccess && unified ? null : !settings && !projectAccess ? (
        // The open dialog below is this same picker; a second copy behind it would repeat its
        // controls, alerts and directory requests.
        computersOpen ? null : (
          <WebsiteDestinations
            key={identity}
            accountControl={menu}
            onCloud={() => selectDestination("cloud")}
            requestedComputer={computerTarget}
          />
        )
      ) : projectAccess && cloudSession && retainCloud && ProjectView ? (
        <div
          ref={publicWebsite ? watchWorkspaceViewport : undefined}
          data-project-layer={unified && !projectVisible ? "" : undefined}
          hidden={settings && !publicWebsite}
          inert={publicWebsite && (computersOpen || settings) ? true : undefined}
          className="website-workbench-root"
        >
          <ProjectsGate
            key={identity}
            allowLegacy={false}
            autoEnterSingle={!unified || cloudSelected || !!projectIntent?.tool}
            picker={
              unified
                ? {
                    open: !!projectIntent,
                    suspended: settings || computersOpen,
                    title: pickerTitle,
                    preferred: projectIntent?.tool ? lastConversation.project : undefined,
                    onSelect: enterProject,
                    onDismiss: closePicker,
                    leaveWorkspace,
                  }
                : undefined
            }
            onSkipSetup={
              publicWebsite && chatReachable ? () => selectDestination("chat") : undefined
            }
            startCreatedProject
            canRequest={() => account.workspaceActive(identity!)}
            onAuthLost={() => {
              setCloudGrant(null);
              setAttempt((previous) => previous + 1);
            }}
            accountControl={menu}
            destinationControl={
              publicWebsite ? (
                <nav className="website-project-destinations" aria-label="工作台导航">
                  {conversationBack}
                  <button
                    className="website-button"
                    onClick={publicWebsite ? openComputers : () => selectDestination("choose")}
                  >
                    我的电脑
                  </button>
                </nav>
              ) : undefined
            }
          >
            {(project, back, linkedProjects) => (
              <ProjectView
                hub
                onAuthLost={() => {
                  setCloudGrant(null);
                  setAttempt((previous) => previous + 1);
                }}
                projectName={project?.name}
                accountProject={
                  project && publicWebsite && chatFeature.state === "ready"
                    ? {
                        id: project.id,
                        name: project.name,
                        recent: lastConversation.recent,
                        related: linkedProjects ? recentProjects(linkedProjects) : [],
                        open: (kind, id) => {
                          lastConversation[kind] = id;
                          selectDestination(kind);
                        },
                      }
                    : undefined
                }
                onBackToProjects={unified ? () => setProjectIntent({}) : back}
                onComputers={publicWebsite ? openComputers : undefined}
                onChat={publicWebsite && chatReachable ? returnToChat : undefined}
                cloudAccount={{
                  pending: account.busy,
                  error: "",
                  onLogout: logout,
                  accountOrigin: target?.accountOrigin,
                }}
                renderAccountControl={(navigation) => (
                  <WebsiteRuntimeAccountMenu
                    navigation={navigation}
                    register={registerLeaveGuard}
                    go={go}
                    logout={logout}
                  />
                )}
              />
            )}
          </ProjectsGate>
        </div>
      ) : unified && !settings ? (
        <WebsiteDialog variant="projects" title={pickerTitle} onDismiss={closePicker}>
          {cloudError || accountFeatureMessage(cloudFeature) ? (
            <div className="cloud-picker-error" role="alert">
              {cloudError || accountFeatureMessage(cloudFeature)}
              <button onClick={() => setAttempt((current) => current + 1)}>重试</button>
            </div>
          ) : (
            <p className="cloud-picker-status" role="status">
              正在读取项目…
            </p>
          )}
        </WebsiteDialog>
      ) : !settings ? (
        <main className="website-environment-empty">
          <header className="website-brand">
            <WebsiteWordmark />
            {conversationBack}
            {menu}
          </header>
          <section>
            <p className="website-eyebrow">你的工作台</p>
            <h1>
              {cloudFeature.state === "hidden"
                ? "你的账号"
                : connecting
                  ? "正在打开工作空间…"
                  : "连接你的工作空间"}
            </h1>
            <p
              role={cloudError ? "alert" : "status"}
              className={cloudError ? "form-error" : "website-muted"}
            >
              {accountFeatureMessage(cloudFeature) ||
                cloudError ||
                (cloudFeature.state === "hidden"
                  ? "在账号设置中管理你的资料与登录状态。"
                  : "正在验证账号与云端环境。")}
            </p>
            {cloudError && cloudFeature.state === "ready" ? (
              <button
                className="website-button"
                onClick={() => setAttempt((previous) => previous + 1)}
              >
                重新连接
              </button>
            ) : null}
            {cloudFeature.state === "pending" ? (
              <button className="website-button" onClick={() => void account.restore()}>
                重试连接账号服务
              </button>
            ) : null}
            <button
              className="website-button"
              onClick={publicWebsite ? openComputers : () => selectDestination("choose")}
            >
              连接我的电脑
            </button>
          </section>
        </main>
      ) : null}
      {computersOpen && !settings && !unified && !cloudSelected && !chatMounted && (
        <div className="website-picker-landscape" aria-hidden="true">
          <SiteLandscape />
        </div>
      )}
      {computersOpen && !settings && (
        <WebsiteDialog
          variant={computerTarget === undefined ? "workspace" : undefined}
          title={computerTarget === undefined ? "切换工作区" : "我的电脑"}
          onDismiss={closeComputers}
        >
          <WebsiteDestinations
            key={identity}
            embedded
            onCloud={unified ? closeComputers : () => selectDestination("cloud")}
            accountControl={null}
            requestedComputer={computerTarget}
            onSecurity={() => go({ kind: "account", section: "security" })}
            onDirectory={() => {
              const url = new URL(window.location.href);
              url.searchParams.delete("computer");
              window.history.replaceState(window.history.state, "", url.pathname + url.search);
              setComputerTarget(undefined);
            }}
          />
        </WebsiteDialog>
      )}
      {route.kind !== "workbench" && (
        <WebsiteSettingsSurface
          route={route}
          identity={identity!}
          go={go}
          publicWebsite={publicWebsite}
          administrator={administrator}
          invitations={account.invitationRequired}
          menu={menu}
          leaveWorkspace={leaveWorkspace}
        />
      )}
    </EnvironmentApiContext.Provider>
  );
}
