/**
 * Host-platform seam for the remote client.
 *
 * The browser build (Web SPA and Desktop's /mobile page) is served by the Host
 * it talks to, so it derives everything from the page: the WebSocket origin,
 * the one-use pairing token in the URL, tab visibility and localStorage. A
 * native shell (the React Native app) has no page origin, so it installs its
 * own implementation with `configureRemotePlatform()` before mounting
 * `useRemoteApp`. The browser default keeps existing callers unchanged.
 */

import type {
  AccountRelayBootstrapCredential,
  AccountRelayBootstrapResult,
} from "./accountRelayBootstrap.js";

/** Synchronous key/value storage. Native shells hydrate it before mounting. */
export interface RemoteKeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  persistItem?(key: string, value: string): Promise<void>;
  removeItem(key: string): void;
}

/** Signals that should trigger a resync or reconnect. */
export interface RemoteLifecycleHandlers {
  online(): void;
  focus(): void;
  pageshow(): void;
  /** The client became visible / foreground again. */
  visible(): void;
  /** The client went to background; pause liveness checks and retries. */
  hidden(): void;
}

/** The result of one silent account relay re-authorization attempt. */
export type AccountRelayRecovery =
  | { outcome: "recovered" }
  | { outcome: "rejected" | "transient"; reason: string };

export interface RemotePlatform {
  /** `http(s)://host[:port]` of the Host serving `/ws` and `/api/mobile/*`. */
  hostOrigin(): string;
  /** Whether to bootstrap an account relay session before connecting. */
  accountRelay(): boolean;
  /** This channel is already authenticated by the computer on open. */
  gateway?: boolean;
  nativeGatewayVersion?: 1;
  nativeAccountRelay?: {
    load(signal: AbortSignal, renew: boolean): Promise<AccountRelayBootstrapResult>;
    logout(): Promise<void>;
  };
  /**
   * Native shells only: obtain a fresh account relay grant without user
   * interaction (for example with a computer passcode the user chose to keep in
   * the OS keychain) after the current one ended. Resolve `recovered` (or true)
   * once the grant is in place. `transient` (the computer is restarting, the
   * relay has not seen its passcode yet, the network dropped) keeps the
   * connection reconnecting with backoff; `rejected` (or false) shows the
   * re-verification screen. A rejection of the promise counts as transient.
   * `removed`: the person deleted this device on the computer. Forget the saved
   * passcode instead of using it, and resolve `rejected`.
   * The browser build leaves this unset.
   */
  recoverAccountRelay?: (
    signal: AbortSignal,
    removed: boolean,
  ) => Promise<boolean | AccountRelayRecovery>;
  /** Optional diagnostics sink for connection lifecycle transitions. */
  logConnection?: (event: string, detail?: Record<string, unknown>) => void;
  openWebSocket?: (url: string) => WebSocket;
  /** A selected account computer must never enter durable pairing. */
  requireAccountRelay?: boolean;
  /** One-use socket identity from the phone's just-completed cookie handoff. */
  takeInitialRelayCredential?: () => AccountRelayBootstrapCredential | undefined;
  storage(): RemoteKeyValueStore | undefined;
  isHidden(): boolean;
  subscribeLifecycle(handlers: RemoteLifecycleHandlers): () => void;
  /** One-use pairing token, if the user just scanned or opened a pairing link. */
  readPairingToken(): string | null;
  /** Drop the pairing token once consumed (or on logout). */
  clearPairingToken(): void;
  /** Fetch against the Host. Receives Host-relative paths (`/api/mobile/…`);
   *  shells without a page origin resolve them with `hostUrl()`. */
  fetch: typeof fetch;
  /** Human label for a newly paired device, e.g. "iPhone · Safari".
   *  Omitted in the browser, which derives it from the user agent. */
  describeDevice?(): string;
  /** Raw platform string, used only to recognise legacy generated names. */
  legacyPlatform(): string;
  randomBytes(n: number): Uint8Array;
}

function browserStorage(): RemoteKeyValueStore | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/** The page-derived behaviour every browser build has always had. */
export const browserRemotePlatform: RemotePlatform = {
  hostOrigin: () => window.location.origin,
  accountRelay: () => window.location.origin.startsWith("https://"),
  storage: browserStorage,
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  subscribeLifecycle(handlers) {
    const onVisible = () => {
      if (document.visibilityState === "visible") handlers.visible();
      else handlers.hidden();
    };
    const { online, focus, pageshow } = handlers;
    window.addEventListener("online", online);
    window.addEventListener("focus", focus);
    window.addEventListener("pageshow", pageshow);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("focus", focus);
      window.removeEventListener("pageshow", pageshow);
      document.removeEventListener("visibilitychange", onVisible);
    };
  },
  readPairingToken: () => new URLSearchParams(window.location.search).get("pairing"),
  clearPairingToken() {
    const query = new URLSearchParams(window.location.search);
    if (!query.has("pairing")) return;
    query.delete("pairing");
    const search = query.toString();
    window.history.replaceState(
      null,
      "",
      window.location.pathname + (search ? `?${search}` : "") + (window.location.hash ?? ""),
    );
  },
  // Resolved per call: `window` need not exist when this module is imported.
  fetch: ((input, init) => window.fetch(input, init)) as typeof fetch,
  legacyPlatform: () => (typeof navigator !== "undefined" ? navigator.platform : ""),
  randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
};

let current: RemotePlatform = browserRemotePlatform;

/** Install a non-browser platform. Call once, before mounting `useRemoteApp`. */
export function configureRemotePlatform(platform: RemotePlatform): void {
  current = platform;
}

export function remotePlatform(): RemotePlatform {
  return current;
}

/** Resolve a Host-relative path (`/ws`, `/api/mobile/uploads/…`) to an absolute URL. */
export function hostUrl(path: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return path;
  return current.hostOrigin().replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
}

/** WebSocket URL of the Host's remote channel. */
export function hostWebSocketUrl(): string {
  return hostUrl("/ws").replace(/^http/, "ws");
}

/** An id for one request or message, also where `randomUUID` is missing (plain HTTP, the phone app). */
export function newRequestId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    Array.from(remotePlatform().randomBytes(16), (byte) => byte.toString(16).padStart(2, "0")).join(
      "",
    )
  );
}
