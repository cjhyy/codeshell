import { timedRequestSignal } from "../src/connection/request-signal.js";
import { useAccountPreferences } from "./useAccountPreferences.js";
import { browserDevice } from "./account-devices.js";
import React from "react";
import { readAccountFeatures, resolveAccountFeatures } from "../src/account/features.js";
import { AccountFeaturesContext } from "./useAccountFeature.js";
import { requirePasskey } from "./passkey-browser.js";
import {
  AccountWebClient,
  AccountWebError,
  parseAccountSession,
  type AccountWebSession,
} from "./account-api.js";

interface OAuthFlow {
  mode: "login" | "link";
  verifier: string;
  popup: Window;
  receipt?: string;
  cancelled: boolean;
  accountId?: string;
  rootId?: string;
  cleanup?: Promise<void>;
  controller: AbortController;
}
interface AccountSessionContext {
  preferences: ReturnType<typeof useAccountPreferences>;
  session: AccountWebSession | null;
  ready: boolean;
  busy: boolean;
  error: string;
  status: string;
  registrationAllowed: boolean;
  invitationRequired: boolean;
  githubEnabled: boolean;
  loginCapabilitiesLoading: boolean;
  loginCapabilitiesError: string;
  refreshLoginCapabilities: () => Promise<void>;
  oauthPending: boolean;
  restore: () => Promise<void>;
  signIn: (
    mode: "login" | "register",
    values: { username: string; password: string; displayName?: string; inviteCode?: string },
  ) => Promise<boolean>;
  logout: () => Promise<boolean>;
  github: (mode: "login" | "link", inviteCode?: string) => Promise<void>;
  cancelGithub: () => void;
  clearError: () => void;
  workspaceActive: (identity: string) => boolean;
  request: <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
  /** Server-sent events for account chat turns. */
  requestStream?: <T>(
    path: string,
    body: unknown,
    onEvent: (event: string, data: unknown) => void,
    signal?: AbortSignal,
  ) => Promise<T>;
}
const AccountContext = React.createContext<AccountSessionContext | null>(null);

export function useAccountSession(): AccountSessionContext {
  const value = React.useContext(AccountContext);
  if (!value) throw new Error("Account session provider is missing");
  return value;
}

export function AccountSessionProvider({ children }: { children: React.ReactNode }) {
  const origin = React.useRef(window.location.origin).current;
  const client = React.useRef<AccountWebClient | null>(null);
  client.current ??= new AccountWebClient();
  const api = client.current;
  const [session, setSession] = React.useState<AccountWebSession | null>(null);
  const sessionRef = React.useRef(session);
  sessionRef.current = session;
  const [ready, setReady] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const [error, setError] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [deployment, setDeployment] = React.useState<Record<string, unknown>>();
  const [deploymentReachable, setDeploymentReachable] = React.useState(true);
  const [accountReachable, setAccountReachable] = React.useState(true);
  const [capabilities, setCapabilities] = React.useState({
    registrationAllowed: false,
    invitationRequired: false,
    githubEnabled: false,
  });
  const [loginCapabilitiesLoading, setLoginCapabilitiesLoading] = React.useState(false);
  const [loginCapabilitiesError, setLoginCapabilitiesError] = React.useState("");
  const capabilityRequest = React.useRef<AbortController | null>(null);
  const [oauthPending, setOAuthPending] = React.useState(false);
  const pending = React.useRef<OAuthFlow | null>(null);
  const revision = React.useRef(0);
  const mounted = React.useRef(false);
  const identified = React.useRef<string | undefined>(undefined);
  const refreshLoginCapabilities = React.useCallback(async () => {
    capabilityRequest.current?.abort();
    const controller = new AbortController();
    capabilityRequest.current = controller;
    const request = timedRequestSignal(10000, controller.signal);
    const live = () =>
      mounted.current &&
      window.location.origin === origin &&
      capabilityRequest.current === controller &&
      !controller.signal.aborted;
    setLoginCapabilitiesLoading(true);
    setLoginCapabilitiesError("");
    try {
      const response = await fetch("/api/v1/account/status", {
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: request.signal,
      });
      if (!response.ok) throw new Error("登录方式暂时无法读取，请重试。用户名密码登录仍可使用。");
      const value = await response.json();
      if (
        typeof value?.registrationAllowed !== "boolean" ||
        typeof value?.githubEnabled !== "boolean"
      )
        throw new Error("登录方式数据无效，请重试读取。");
      if (live()) {
        setDeployment(value);
        setDeploymentReachable(true);
        setCapabilities({
          registrationAllowed: value.registrationAllowed,
          invitationRequired: value.invitationRequired === true,
          githubEnabled: value.githubEnabled,
        });
      }
    } catch (cause) {
      if (live()) {
        setDeploymentReachable(false);
        setCapabilities({
          registrationAllowed: false,
          invitationRequired: false,
          githubEnabled: false,
        });
        setLoginCapabilitiesError(
          cause instanceof Error && cause.name !== "TimeoutError"
            ? cause.message
            : "读取登录方式超时，请重试。",
        );
      }
    } finally {
      request.dispose();
      if (live()) {
        capabilityRequest.current = null;
        setLoginCapabilitiesLoading(false);
      }
    }
  }, [origin]);
  const active = (epoch: number) =>
    mounted.current && window.location.origin === origin && epoch === revision.current;
  const setWorking = (value: boolean) => {
    busyRef.current = value;
    setBusy(value);
  };
  const report = (cause: unknown) =>
    setError(cause instanceof Error ? cause.message : "请求失败，请稍后重试。");
  /** Best effort: a browser that could not say its name is listed as an older sign-in. */
  const identify = async (root: string) => {
    identified.current = root;
    try {
      await api.request("/device", "POST", browserDevice());
    } catch {
      if (identified.current === root) identified.current = undefined;
    }
  };
  const accept = (value: unknown) => {
    const next = parseAccountSession(value);
    api.setSession(next);
    setSession(next);
    sessionRef.current = next;
    setAccountReachable(true);
    setReady(true);
    const root = next.session?.id;
    if (root && identified.current !== root) void identify(root);
  };
  const clearDisplayedAccount = () => {
    const cleared: AccountWebSession = {
      authenticated: false,
      refreshRequired: false,
      cloudTarget: sessionRef.current?.cloudTarget ?? null,
    };
    setSession(cleared);
    sessionRef.current = cleared;
  };
  const cleanup = (flow: OAuthFlow): Promise<void> => {
    flow.controller.abort();
    flow.popup.close();
    if (
      flow.mode === "link" &&
      (flow.accountId !== sessionRef.current?.account?.id ||
        flow.rootId !== sessionRef.current?.session?.id)
    )
      return Promise.resolve();
    if (flow.receipt && !flow.cleanup)
      flow.cleanup = (
        flow.mode === "login"
          ? api.nativeRequest("/github/cancel", {
              receipt: flow.receipt,
              codeVerifier: flow.verifier,
            })
          : api.request("/github/cancel", "POST", {
              receipt: flow.receipt,
              codeVerifier: flow.verifier,
            })
      ).then(
        () => {},
        () => {},
      );
    return flow.cleanup ?? Promise.resolve();
  };
  const cancelGithub = () => {
    const flow = pending.current;
    if (!flow) return;
    flow.cancelled = true;
    pending.current = null;
    if (flow.mode === "login") revision.current++;
    void cleanup(flow);
    setOAuthPending(false);
    setWorking(false);
    setError("");
    setStatus(flow.mode === "link" ? "已取消关联流程，可刷新连接状态确认。" : "已取消登录。");
  };
  const restore = React.useCallback(async () => {
    if (busyRef.current) return;
    // Public login options can recover independently of the private session.
    // A failed capability request must never sign out an authenticated account.
    void refreshLoginCapabilities();
    const epoch = ++revision.current;
    setWorking(true);
    setError("");
    try {
      const value = await api.restoreSession();
      if (active(epoch)) accept(value);
    } catch (cause) {
      if (active(epoch)) {
        if (cause instanceof AccountWebError && cause.status === 401) {
          accept({ authenticated: false, refreshRequired: false, cloudTarget: null });
        } else {
          setReady(false);
          setAccountReachable(false);
        }
        report(cause);
      }
    } finally {
      if (active(epoch)) setWorking(false);
    }
  }, [api, refreshLoginCapabilities]);
  React.useEffect(() => {
    mounted.current = true;
    api.onSessionLost = () => {
      revision.current++;
      api.invalidate();
      const previous = sessionRef.current;
      if (previous) {
        const cleared: AccountWebSession = {
          authenticated: false,
          refreshRequired: false,
          cloudTarget: previous.cloudTarget,
        };
        setSession(cleared);
        sessionRef.current = cleared;
        api.setSession(cleared);
      }
      setStatus("");
      setError("登录已过期，请重新登录。");
      setWorking(false);
      void refreshLoginCapabilities();
    };
    void restore();
    const focus = () => {
      if (!pending.current) void restore();
    };
    const endElsewhere = (event: StorageEvent) => {
      if (
        event.key !== "codeshell.account.session-ended" ||
        !event.newValue ||
        event.newValue !== sessionRef.current?.session?.id
      )
        return;
      // A late logout from another tab cannot retire a newer root.
      revision.current++;
      api.invalidate();
      identified.current = undefined;
      clearDisplayedAccount();
      setWorking(false);
      setStatus("");
      setError("此登录已在其他网页退出，请重新登录。");
    };
    window.addEventListener("storage", endElsewhere);
    window.addEventListener("focus", focus);
    const poll = setInterval(focus, 10 * 60 * 1000);
    return () => {
      mounted.current = false;
      revision.current++;
      busyRef.current = false;
      if (pending.current) {
        pending.current.cancelled = true;
        void cleanup(pending.current);
        pending.current = null;
      }
      api.invalidate();
      capabilityRequest.current?.abort();
      capabilityRequest.current = null;
      window.removeEventListener("storage", endElsewhere);
      window.removeEventListener("focus", focus);
      clearInterval(poll);
    };
  }, [api, restore, refreshLoginCapabilities]);
  React.useEffect(() => {
    if (!session?.authenticated || !session.session) return;
    let timer: ReturnType<typeof setTimeout>;
    const renew = async () => {
      if (busyRef.current) {
        timer = setTimeout(renew, 1000);
        return;
      }
      const epoch = revision.current;
      try {
        const value = await api.restoreSession(60000);
        if (active(epoch)) accept(value);
      } catch (cause) {
        if (active(epoch)) {
          if (cause instanceof AccountWebError && cause.status === 401) api.onSessionLost?.();
          else {
            setAccountReachable(false);
            report(cause);
          }
        }
      }
    };
    timer = setTimeout(renew, Math.max(1000, session.session.expiresAt - Date.now() - 60000));
    return () => clearTimeout(timer);
  }, [api, session]);

  const establishWebsiteSession = async (grant: unknown, live: () => boolean) => {
    if (!live()) {
      void api.revokeTransient(grant);
      return false;
    }
    try {
      const next = await api.exchangeGrant(grant, live);
      if (!live()) return false;
      accept(next);
      void refreshLoginCapabilities();
      return true;
    } catch (cause) {
      void api.revokeTransient(grant);
      throw cause;
    }
  };
  const signIn: AccountSessionContext["signIn"] = async (mode, values) => {
    if (busyRef.current || !ready) return false;
    if (mode === "register" && (!capabilities.registrationAllowed || loginCapabilitiesLoading)) {
      setError("当前服务未开放注册，请使用已有账号登录或重试读取登录方式。");
      return false;
    }
    const epoch = ++revision.current;
    api.invalidate();
    clearDisplayedAccount();
    setWorking(true);
    setError("");
    setStatus("");
    try {
      const grant = await api.nativeRequest<any>("/" + mode, {
        ...values,
        deviceName: "CodeShell 网站",
      });
      return await establishWebsiteSession(grant, () => active(epoch));
    } catch (cause) {
      if (active(epoch)) report(cause);
      return false;
    } finally {
      if (active(epoch)) setWorking(false);
    }
  };
  const logout = async () => {
    cancelGithub();
    void refreshLoginCapabilities();
    const epoch = ++revision.current;
    api.invalidate();
    setWorking(true);
    setError("");
    setStatus("");
    const previous = sessionRef.current;
    if (previous) {
      const cleared: AccountWebSession = {
        authenticated: false,
        refreshRequired: false,
        csrfToken: previous.csrfToken,
        cloudTarget: previous.cloudTarget,
      };
      setSession(cleared);
      sessionRef.current = cleared;
    }
    try {
      const value = await api.logoutSession();
      if (previous?.session?.id) {
        try {
          window.localStorage.setItem("codeshell.account.session-ended", previous.session.id);
          window.localStorage.removeItem("codeshell.account.session-ended");
        } catch {
          /* On a storage-restricted origin the next focus checks the cookie. */
        }
      }
      if (active(epoch)) accept(value);
      return true;
    } catch (cause) {
      if (active(epoch)) {
        setReady(false);
        report(cause);
      }
      return false;
    } finally {
      if (active(epoch)) setWorking(false);
    }
  };
  const github: AccountSessionContext["github"] = async (mode, inviteCode) => {
    if (
      busyRef.current ||
      !ready ||
      loginCapabilitiesLoading ||
      !capabilities.githubEnabled ||
      (mode === "link" && !sessionRef.current?.authenticated)
    )
      return;
    const popup = window.open("about:blank", "_blank");
    if (!popup) {
      setError("请允许此页打开 GitHub 授权窗口后重试。");
      return;
    }
    popup.opener = null;
    const encode = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
    const flow: OAuthFlow = {
      popup,
      mode,
      verifier: encode(crypto.getRandomValues(new Uint8Array(32))),
      cancelled: false,
      accountId: sessionRef.current?.account?.id,
      rootId: sessionRef.current?.session?.id,
      controller: new AbortController(),
    };
    pending.current = flow;
    const accountId = sessionRef.current?.account?.id;
    const epoch = mode === "login" ? ++revision.current : revision.current;
    if (mode === "login") {
      api.invalidate();
      clearDisplayedAccount();
    }
    const live = () =>
      active(epoch) &&
      pending.current === flow &&
      !flow.cancelled &&
      (mode !== "link" || sessionRef.current?.account?.id === accountId);
    setWorking(true);
    setOAuthPending(true);
    setError("");
    setStatus(
      mode === "link"
        ? "请在 GitHub 页面确认要关联的身份。"
        : "请在 GitHub 页面完成登录，最终结果会显示在这里。",
    );
    try {
      if (mode === "link") {
        // Reserve the popup during the user's click, then keep the originating
        // document focused for the system's Passkey prompt.
        popup.blur();
        window.focus();
      }
      const stepUp =
        mode === "link"
          ? await requirePasskey(
              (path, method, body, signal) => api.request(path, method, body, signal),
              "github-link",
              accountId!,
              flow.controller.signal,
            )
          : undefined;
      if (!live()) return;
      const codeChallenge = encode(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(flow.verifier)),
        ),
      );
      if (!live()) return;
      type Start = {
        authorizationUrl: string;
        receipt: string;
        expiresAt: number;
        pollIntervalMs: number;
      };
      const beforeFence = (value: Start) => {
        if (/^[A-Za-z0-9_-]{43}$/.test(value?.receipt)) flow.receipt = value.receipt;
        if (flow.cancelled) void cleanup(flow);
      };
      const start =
        mode === "login"
          ? await api.nativeRequest<Start>(
              "/github/start",
              { codeChallenge, ...(inviteCode ? { inviteCode } : {}) },
              beforeFence,
            )
          : await api.request<Start>(
              "/github/start",
              "POST",
              { codeChallenge, mode, stepUpToken: stepUp!.stepUpToken },
              undefined,
              beforeFence,
            );
      if (!live()) return;
      const url = new URL(start.authorizationUrl);
      if (
        url.origin !== "https://github.com" ||
        url.pathname !== "/login/oauth/authorize" ||
        url.username ||
        url.password ||
        url.hash ||
        url.searchParams.get("code_challenge") !== codeChallenge ||
        url.searchParams.get("code_challenge_method") !== "S256" ||
        url.searchParams.get("scope") !== "read:user" ||
        !flow.receipt ||
        !Number.isSafeInteger(start.expiresAt) ||
        start.expiresAt <= Date.now() ||
        start.expiresAt > Date.now() + 900000
      )
        throw new AccountWebError("GitHub 授权请求无效，请重新发起。");
      popup.location.href = url.href;
      while (Date.now() < start.expiresAt && live()) {
        const proof = {
          receipt: start.receipt,
          codeVerifier: flow.verifier,
          deviceName: "CodeShell 网站",
        };
        const result =
          mode === "login"
            ? await api.nativeRequest<any>("/github/poll", proof)
            : await api.request<any>("/github/poll", "POST", proof);
        if (!live()) {
          if (result?.accessToken) void api.revokeTransient(result);
          return;
        }
        if (result.status !== "pending") {
          if (mode === "link") {
            if (result.linked !== true || result.account?.id !== accountId)
              throw new AccountWebError("GitHub 关联结果无效，请刷新后重试。");
            setStatus("GitHub 登录身份已关联，数据授权保持独立。");
          } else {
            if (await establishWebsiteSession(result, live)) setStatus("");
          }
          return;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(10000, Math.max(1000, start.pollIntervalMs || 1000))),
        );
      }
      if (live()) throw new AccountWebError("GitHub 授权已超时，请重新发起。");
    } catch (cause) {
      if (live()) {
        setStatus("");
        report(cause);
      }
    } finally {
      void cleanup(flow);
      if (pending.current === flow) {
        pending.current = null;
        setOAuthPending(false);
        if (active(epoch)) setWorking(false);
      }
    }
  };
  const request = React.useCallback<AccountSessionContext["request"]>(
    (...args) => api.request(...args),
    [api],
  );
  const requestStream = React.useCallback<NonNullable<AccountSessionContext["requestStream"]>>(
    (...args) => api.stream(...args),
    [api],
  );
  const offered = deployment ? readAccountFeatures(deployment) : undefined;
  const entitled =
    session?.authenticated && session.overview ? readAccountFeatures(session.overview) : undefined;
  // Stay bound while a focus/timer restore is in flight: only a real account or root change
  // (or sign-out, which clears the session first) may unbind and drop the account theme/language.
  const preferencesEnabled =
    session?.authenticated && entitled?.["sync.preferences"]?.enabled === true;
  const preferences = useAccountPreferences(
    api,
    session?.cloudTarget?.accountOrigin ?? origin,
    preferencesEnabled ? session.account?.id : undefined,
    preferencesEnabled ? session.session?.id : undefined,
  );
  const features = resolveAccountFeatures({
    deployment: window.location.origin === origin ? offered : undefined,
    account: entitled,
    signedIn: session?.authenticated === true,
    supported: ["links.remote", "cloud.projects", "cloud.chat", "relay.phone", "devices.directory"],
    reachable: deploymentReachable && accountReachable,
  });
  return (
    <AccountFeaturesContext.Provider value={features}>
      <AccountContext.Provider
        value={{
          preferences,
          session,
          ready,
          busy,
          error,
          status,
          ...capabilities,
          loginCapabilitiesLoading,
          loginCapabilitiesError,
          refreshLoginCapabilities,
          oauthPending,
          restore,
          signIn,
          logout,
          github,
          cancelGithub,
          clearError: () => setError(""),
          workspaceActive: (identity) =>
            !busyRef.current &&
            sessionRef.current?.authenticated === true &&
            `${sessionRef.current.account!.id}:${sessionRef.current.session!.id}` === identity,
          request,
          requestStream,
        }}
      >
        {children}
      </AccountContext.Provider>
    </AccountFeaturesContext.Provider>
  );
}
