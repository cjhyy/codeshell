import {
  mobilePrepareInputAttachments,
  isSessionSubscriptionMethod,
  mobileReadWorkspaceFile,
  sessionAccessRevoked,
  SessionNegotiation,
  sessionUpgradeRequired,
  type MobileHostReadMethod,
  type MobileSessionReadReply,
} from "@cjhyy/code-shell-core/session-v2";
import {
  fitsSessionOpen,
  fitsSessionChanges,
  directoryMethods,
  DirectoryError,
  SessionDirectorySubscriptions,
  type DirectorySnapshot,
} from "@cjhyy/code-shell-host/session-v2";
import { MobileSessionStream, mobileOffer, type MobileLiveAdapter } from "./session-live-reader.js";
import { classifyHostRequest } from "@cjhyy/code-shell-host";
import type { MobilePushGateway, MobilePushNotice } from "./push-gateway.js";
import { stampApprovalClock } from "./approval-clock.js";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import { EventEmitter } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import { serveMobile } from "./mobile-static.js";
import { PairingTokenManager } from "./pairing.js";
import type { AccessPasscode } from "./access-passcode.js";
import type { TrustedDeviceStore } from "./trusted-device-store.js";
import type { MobileLargeUploads, MobileServerEvent } from "./types.js";
import type { MobileViewerIdentity } from "./viewer-identity.js";
import type { MobileUploadService } from "./mobile-upload-service.js";
import { parseSocketCommand, workerFrameForSocket } from "./session-socket-frames.js";
import { parseMobileClientEvent } from "./mobile-client-event-validator.js";
import type { DesktopWebHttpApi } from "../desktop-web/http-api.js";
import type { RelayLocalTarget } from "../remote-relay/connector.js";
import { isRelayOrigin } from "../remote-relay/protocol.js";
import { HTML_PREVIEW_ASSETS } from "../hub/files.js";
import {
  AccountRelayAccessGate,
  ACCOUNT_RELAY_COOKIE,
  hasAccountRelayCookie,
  readRelayHandoff,
  relayHandoffRefusal,
  type AccountRelayAccessProvider,
} from "./account-relay-access.js";

/** Outbound bytes one paired socket may leave unread before it is retired. */
const MAX_SOCKET_BACKLOG_BYTES = 4 * 1024 * 1024;

/** The query suffix ("" or "?…") when the raw request target is exactly the
 *  root entry, else undefined. The redirect path is fixed, so only the query
 *  is carried over and it can never form an off-site Location. */
function rootEntryQuery(target: string | undefined): string | undefined {
  if (target === "/") return "";
  if (target?.startsWith("/?")) return target.slice(1);
  return undefined;
}

/**
 * Pick the Mac's real LAN IPv4 so a phone on the same Wi-Fi can reach the
 * remote host. We bind to a concrete LAN address (NOT 0.0.0.0) per the design's
 * §6.5 network-safety rule. Excludes loopback (127.x), link-local (169.254.x),
 * and common VPN/tunnel ranges (198.18.x carrier-grade test net used by some
 * VPN clients) so we don't advertise an address the phone can't route to.
 * Returns undefined if no suitable interface is found.
 */
export function resolveLanHost(): string | undefined {
  const ifaces = networkInterfaces();
  const candidates: string[] = [];
  for (const addrs of Object.values(ifaces)) {
    for (const addr of addrs ?? []) {
      if (addr.family !== "IPv4" || addr.internal) continue;
      const ip = addr.address;
      if (ip.startsWith("127.") || ip.startsWith("169.254.") || ip.startsWith("198.18.")) {
        continue;
      }
      candidates.push(ip);
    }
  }
  // Prefer private LAN ranges (192.168.x, 10.x, 172.16-31.x) over anything else.
  const isPrivate = (ip: string) =>
    ip.startsWith("192.168.") || ip.startsWith("10.") || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  return candidates.find(isPrivate) ?? candidates[0];
}

export interface RemoteHostStartOptions {
  host: string;
  port: number;
  /**
   * "lan" (default) keeps the existing LAN behaviour unchanged. "tunnel" binds
   * 127.0.0.1 (cloudflared connects to loopback) and inserts a passcode gate in
   * front of ordinary HTTP routes and the WS upgrade. Host-verified Panel asset
   * capabilities use their own short-lived authorization. "relay" requires a
   * passcode or main-owned account handoff provider and a stable HTTPS origin.
   */
  mode?: "lan" | "tunnel" | "relay";
  /** Public passcode gate; account handoffs may independently authorize relay mode. */
  passcode?: AccessPasscode;
}

export interface RemoteHostStarted {
  host: string;
  port: number;
  url: string;
  mode: "lan" | "tunnel" | "relay";
}

export interface RemoteHostManagerOptions {
  sessionRead?: {
    openLive?: MobileLiveAdapter;
    workAttachmentUploads?: true;
    workFilePreview?: true;
    hostId(): Promise<string>;
    directorySnapshot?(
      input: { deviceId: string; viewerId: string; projectId?: string },
      signal: AbortSignal,
    ): Promise<DirectorySnapshot>;
    read(
      input: {
        deviceId: string;
        viewerId: string;
        /** The negotiated socket version, never supplied by the input payload. */
        sessionVersion?: 3;
        push?: boolean;
        sessionPush?: boolean;
        method: MobileHostReadMethod | typeof mobilePrepareInputAttachments;
        params: unknown;
      },
      signal: AbortSignal,
    ): Promise<MobileSessionReadReply>;
  };
  describeHost?: () => Promise<{ environmentId: string; name: string }>;
  devices: TrustedDeviceStore;
  pushGateway?: MobilePushGateway;
  /** The attached command Host resolves native text connections per authorized Session. */
  composer?: boolean;
  roomRecovery?: boolean;
  nativeModelSelection?: boolean;
  fileAttachments?: boolean;
  /** `uploads` takes resumable chunks up to these sizes. */
  largeUploads?: MobileLargeUploads;
  /** The attached Host supports guarded, catalog-validated CLI room model changes. */
  ccRoomModelSelection?: boolean;
  /** room.create echoes its requestId on room.opened / room.error. */
  roomCreate?: boolean;
  /** session.create settles the first inputs a phone got no answer for. */
  sessionReplacement?: boolean;
  /** The attached command Host owns a pending-turn FIFO (queue.* events, chat.queued). */
  turnQueue?: boolean;
  onClientEvent: (event: unknown, ws: WebSocket) => void | Promise<void>;
  /**
   * Absolute path to the built mobile app (out/mobile). Defaults to the
   * sibling of the bundled main (out/main → ../mobile). Overridable for tests.
   */
  mobileRootDir?: string;
  /**
   * Dev only: when set (from scripts/dev.ts via MOBILE_DEV_URL), /mobile/* is
   * proxied to the mobile vite dev server for HMR instead of read from disk.
   */
  mobileDevUrl?: string;
  /** One-time upload tickets. The route remains behind the tunnel passcode gate. */
  uploads?: Pick<MobileUploadService, "acceptPut" | "cancelActiveTransfers" | "revokeDevice" | "restoreDevice">;
  /** Optional shared Web HTTP facade. Pairing, uploads, and /mobile retain their routes. */
  webApi?: DesktopWebHttpApi;
  /**
   * Composed by the app (Web owns the browser bootstrap): a self-recovering page
   * for an ended account relay grant. Without it the static revalidation page is used.
   */
  accountRelayRecoveryPage?: (accountEntryUrl: string) => { policy: string; html: string };
}

export class RemoteHostManager extends EventEmitter {
  private server?: Server;
  private pairedServer?: Server;
  private pairingProvider?: AccountRelayAccessProvider;
  private direct = new WeakSet<WebSocket>();
  private sessionReadHostId?: string;
  private readonly sessionReaders = new WeakMap<
    WebSocket,
    {
      lifetime: AbortController;
      pending: Set<string>;
      stream?: MobileSessionStream;
      session: SessionNegotiation;
      modernRooms: boolean;
      directory?: SessionDirectorySubscriptions;
      writes?: AbortController;
    }
  >();
  private hostIdentity?: { environmentId: string; name: string };
  private wss?: WebSocketServer;
  private started?: RemoteHostStarted;
  private starting?: Promise<RemoteHostStarted>;
  private stopping?: Promise<void>;
  private relayLifetime?: AbortController;
  private pairing = new PairingTokenManager();
  /** ws → authenticated device id. A socket absent here is unauthenticated. */
  private authed = new WeakMap<WebSocket, string>();
  /** Stable identity for each individual tab/socket, independent of device id. */
  private viewers = new WeakMap<WebSocket, string>();
  private nextViewerId = 1;
  /** deviceId → number of live authenticated sockets (a phone may open more
   *  than one). A device is "online" while its count is > 0. */
  private onlineCounts = new Map<string, number>();
  /** Public base URL (tunnel domain) used by createPairingUrl when set. */
  private publicBaseUrl?: string;
  /** Passcode gate, present only in tunnel mode. */
  private passcode?: AccessPasscode;
  private socketAccessValidity = new WeakMap<WebSocket, () => boolean>();
  private accessSweep?: ReturnType<typeof setInterval>;
  private readonly push?: MobilePushGateway;
  private readonly accountAccess: AccountRelayAccessGate;
  private accountSocketDevices = new WeakMap<WebSocket, string>();
  /** Where the built mobile app lives (out/mobile). */
  private readonly mobileRootDir: string;
  /** Dev proxy target for /mobile (HMR); undefined in prod. */
  private readonly mobileDevUrl?: string;
  private turnQueueEnabled = false;
  private goalControlsEnabled = false;
  private externalGoalConsentEnabled = false;

  constructor(private readonly opts: RemoteHostManagerOptions) {
    super();
    this.push = opts.pushGateway;
    this.accountAccess = new AccountRelayAccessGate(
      opts.devices,
      (id) => this.revokeDevice(id, !opts.devices.hasEndedEphemeralDevice(id)),
      (id) => this.opts.uploads?.restoreDevice(id),
    );
    // Bundled main is out/main/index.mjs → mobile app is the sibling out/mobile.
    const here = dirname(fileURLToPath(import.meta.url));
    this.mobileRootDir = opts.mobileRootDir ?? resolve(here, "../mobile");
    this.mobileDevUrl = opts.mobileDevUrl ?? process.env.MOBILE_DEV_URL;
  }

  /** Install main-owned directory redemption; replacing it synchronously revokes old sessions. */
  setAccountRelayAccess(provider?: AccountRelayAccessProvider): void {
    this.accountAccess.setProvider(provider);
    this.pairingProvider = provider;
    this.opts.devices.setGatewayCheck(provider?.gatewayActive);
  }

  /** The attached Host supports actionable external Goal consent. */
  advertiseExternalGoalConsent(): void {
    this.externalGoalConsentEnabled = true;
  }

  /** The attached Host supports versioned Goal snapshots and controls. */
  advertiseGoalControls(): void {
    this.goalControlsEnabled = true;
  }

  /** The attached command Host installed a pending-turn FIFO; advertise it on (re)auth. */
  advertiseTurnQueue(): void {
    this.turnQueueEnabled = true;
  }

  /** A paired (or live account) device that has not been revoked or removed. */
  isTrustedDevice(deviceId: string): boolean {
    try {
      return this.trusts(deviceId);
    } catch {
      // An unreadable store proves nothing; fail closed.
      return false;
    }
  }

  private trusts(deviceId: string): boolean {
    return this.opts.devices
      .listDevices()
      .some((device) => device.id === deviceId && !device.revokedAt);
  }

  private get turnQueueAdvertised(): boolean {
    return this.turnQueueEnabled || this.opts.turnQueue === true;
  }

  private relayRequestOrigin(request: IncomingMessage, requireOrigin = false): boolean {
    return !!(
      this.publicBaseUrl &&
      request.headers.host === new URL(this.publicBaseUrl).host &&
      (request.headers.origin === this.publicBaseUrl ||
        (!requireOrigin && request.headers.origin === undefined)) &&
      request.headers["sec-fetch-site"] !== "cross-site"
    );
  }

  private nativeRelayRequest(request: IncomingMessage): boolean {
    return (
      this.relayRequestOrigin(request) &&
      request.headers.cookie === undefined &&
      request.headers["sec-fetch-mode"] === undefined &&
      request.headers["sec-fetch-site"] === undefined
    );
  }

  private captureRelayRequest(request: IncomingMessage, requireOrigin = false) {
    if (this.nativeRelayRequest(request)) {
      const native = this.accountAccess.capture(request, "native-app");
      if (native) return native;
    }
    if (this.relayRequestOrigin(request, requireOrigin)) return this.accountAccess.capture(request);
  }

  private relayJson(response: ServerResponse, status: number, body: unknown): void {
    if (response.writableEnded || response.destroyed) return;
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(JSON.stringify(body));
  }

  private accountAccessPage(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
  ): boolean {
    const entry = this.accountAccess.accountEntryUrl;
    if (
      !entry ||
      !["GET", "HEAD"].includes(request.method ?? "") ||
      !["/", "/mobile", "/mobile/"].includes(pathname) ||
      !request.headers.accept?.includes("text/html")
    )
      return false;
    const escape = (value: string) =>
      value.replace(
        /[&<>"']/g,
        (character) =>
          ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
      );
    const recovery = this.opts.accountRelayRecoveryPage?.(entry) ?? {
      policy:
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      html: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>远程连接授权已结束 · CodeShell</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:24px}h1{font-size:24px}a{display:inline-block;padding:10px 16px;border-radius:8px;background:#2563eb;color:white;text-decoration:none}</style><main><h1>远程连接授权已结束</h1><p>返回电脑列表，用 Passkey 确认后重新连接这台电脑。</p><a href="${escape(entry)}" rel="noreferrer">返回电脑列表</a></main></html>`,
    };
    response.writeHead(401, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": recovery.policy,
    });
    response.end(request.method === "HEAD" ? undefined : recovery.html);
    return true;
  }

  onlineViewerIds(): string[] {
    const ids: string[] = [];
    for (const client of this.wss?.clients ?? []) {
      const viewer = this.viewers.get(client);
      if (viewer && this.authed.has(client) && this.hasSocketAccess(client)) ids.push(viewer);
    }
    return ids;
  }

  /** Device ids with at least one live socket right now. */
  onlineDeviceIds(): string[] {
    return [...this.onlineCounts.keys()];
  }

  /** Register a live socket for a device; emits `online-change` only when the
   *  device transitions offline→online (first socket). */
  markOnline(deviceId: string): void {
    const prev = this.onlineCounts.get(deviceId) ?? 0;
    this.onlineCounts.set(deviceId, prev + 1);
    if (prev === 0) this.emit("online-change", this.onlineDeviceIds());
  }

  /** Drop a socket for a device; emits `online-change` only when its last
   *  socket goes away (online→offline). */
  markOffline(deviceId: string): void {
    const prev = this.onlineCounts.get(deviceId) ?? 0;
    if (prev <= 1) {
      if (this.onlineCounts.delete(deviceId)) {
        this.emit("online-change", this.onlineDeviceIds());
        this.emit("device-offline", deviceId);
      }
    } else {
      this.onlineCounts.set(deviceId, prev - 1);
    }
  }

  async start(options: RemoteHostStartOptions): Promise<RemoteHostStarted> {
    // A prior close owns the shared HTTP facade/upload services until every
    // cleanup step settles. A restart must not reopen them underneath it.
    if (this.stopping) await this.stopping;
    if (this.started) return this.started;
    if (this.starting) return this.starting;
    const attempt = this.startOnce(options);
    this.starting = attempt;
    try {
      return await attempt;
    } finally {
      if (this.starting === attempt) this.starting = undefined;
    }
  }

  private async startOnce(options: RemoteHostStartOptions): Promise<RemoteHostStarted> {
    [this.hostIdentity, this.sessionReadHostId] = await Promise.all([
      this.opts.describeHost?.().catch(() => undefined),
      this.opts.sessionRead?.hostId().catch(() => undefined),
    ]);
    const relay = options.mode === "relay";
    const publicAccess = relay || options.mode === "tunnel";
    if (publicAccess && !options.passcode?.isSet() && !(relay && this.accountAccess.available)) {
      throw new Error(`${relay ? "Relay" : "Tunnel"} mode requires an initialized access passcode`);
    }
    if (relay) this.publicBaseUrl = undefined;
    // Keep the gate object even when account auto-start precedes passcode setup.
    // Its current configuration is consulted for each HTTP/WS admission.
    this.passcode = publicAccess ? options.passcode : undefined;
    const gate = this.passcode;
    this.opts.webApi?.start();
    const server = createServer((req, res) => {
      let pathname: string;
      try {
        pathname = new URL(req.url ?? "/", "http://localhost").pathname;
      } catch {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end("invalid request target");
        req.resume();
        return;
      }
      const nativeSession = pathname === "/api/v1/relay/session/native";
      if (relay && (nativeSession || pathname === "/api/v1/relay/session")) {
        if (!nativeSession && req.method === "GET" && this.relayRequestOrigin(req)) {
          const credential = this.accountAccess.browserCredential(req);
          this.relayJson(
            res,
            credential || !hasAccountRelayCookie(req) ? 200 : 401,
            credential
              ? { active: true, ...credential }
              : {
                  active: false,
                  accountRelay: this.accountAccess.available,
                  accountEntryUrl: this.accountAccess.accountEntryUrl,
                },
          );
          return;
        }
        if (
          req.method !== "POST" ||
          !this.accountAccess.available ||
          !(nativeSession ? this.nativeRelayRequest(req) : this.relayRequestOrigin(req, true))
        ) {
          this.relayJson(res, 403, { error: "Account relay session is unavailable" });
          req.resume();
          return;
        }
        const lifetime = this.relayLifetime;
        void readRelayHandoff(req)
          .then((handoff) => {
            if (!lifetime || lifetime.signal.aborted || lifetime !== this.relayLifetime)
              throw new Error("Relay Host stopped");
            return this.accountAccess.exchange(handoff, nativeSession ? "native-app" : undefined);
          })
          .then((session) => {
            if (!nativeSession)
              res.setHeader(
                "set-cookie",
                `${ACCOUNT_RELAY_COOKIE}=${session.hostAccessToken}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000))}`,
              );
            this.relayJson(res, 200, session);
          })
          .catch((error) => {
            const { status, body } = relayHandoffRefusal(error);
            this.relayJson(res, status, body);
          });
        return;
      }
      if (relay && pathname === "/api/v1/relay/session/native/logout") {
        if (
          req.method !== "POST" ||
          !this.nativeRelayRequest(req) ||
          !this.accountAccess.capture(req, "native-app")
        ) {
          this.relayJson(res, 403, { error: "Account relay session is unavailable" });
        } else {
          this.accountAccess.revokeRequest(req, "native-app");
          this.relayJson(res, 200, { ok: true });
        }
        req.resume();
        return;
      }
      if (relay && pathname === "/api/v1/relay/session/logout") {
        if (req.method !== "POST" || !this.relayRequestOrigin(req, true)) {
          this.relayJson(res, 403, { error: "Account relay session is unavailable" });
        } else {
          this.accountAccess.revokeRequest(req);
          res.setHeader(
            "set-cookie",
            `${ACCOUNT_RELAY_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
          );
          this.relayJson(res, 200, { ok: true });
        }
        req.resume();
        return;
      }
      const serve = () => {
        // The isolated phone Panel has a separate, route-scoped Host session.
        const baseUrl = this.publicBaseUrl ?? this.started?.url;
        const panel =
          relay && baseUrl ? this.opts.webApi?.captureRelayPanel?.(req, res, baseUrl) : undefined;
        const account = relay && !panel ? this.captureRelayRequest(req) : undefined;
        if (!account && !panel) {
          if (
            relay &&
            (req.headers["x-codeshell-host-access"] !== undefined ||
              hasAccountRelayCookie(req) ||
              !gate?.isSet())
          ) {
            if (this.accountAccessPage(req, res, pathname)) return;
            this.relayJson(res, 401, { error: "Account relay authorization is required" });
            req.resume();
            return;
          }
          if (gate && !gate.gate(req, res)) return;
        }
        if (relay && pathname === "/api/v1/relay/projects") {
          if (req.method !== "GET" || !account) {
            this.relayJson(res, 401, { error: "Account relay authorization is required" });
            req.resume();
            return;
          }
          void this.accountAccess.projects(account).then(
            (projects) => this.relayJson(res, 200, projects),
            () => this.relayJson(res, 401, { error: "Account relay authorization expired" }),
          );
          return;
        }
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url?.startsWith("/api/v1/") && this.opts.webApi) {
          if (!baseUrl) {
            res.writeHead(503);
            res.end("remote host is starting");
            return;
          }
          void this.opts.webApi
            .handle(req, res, {
              baseUrl,
              isAccessAuthorized:
                panel?.isAuthorized ?? account?.isAuthorized ?? gate?.captureValidity(),
              ...(panel ? { accessDeviceId: panel.deviceId } : {}),
              ...(account
                ? {
                    accessDeviceId: account.deviceId,
                    nativeAccountRelay: account.clientKind === "native-app",
                    gatewayIdentity: account.gatewayIdentity,
                    isCapabilityAuthorized: account.isCapabilityAuthorized,
                  }
                : {}),
            })
            .then((handled) => {
              if (!handled && !res.writableEnded) {
                res.writeHead(404);
                res.end("not found");
              }
            })
            .catch(() => {
              if (!res.headersSent) res.writeHead(500);
              if (!res.writableEnded) res.end("remote request failed");
            });
          return;
        }
        const uploadPath = pathname.match(/^\/api\/mobile\/uploads\/([A-Za-z0-9_-]+)$/);
        if (uploadPath && this.opts.uploads) {
          void this.opts.uploads.acceptPut(uploadPath[1]!, req, res, account?.deviceId);
          return;
        }
        // The mobile app is built/served with vite base "/mobile/", so ALL of its
        // assets — and in dev, vite's HMR/module URLs — live under the /mobile
        // prefix. A single prefix route serves prod (static out/mobile) and dev
        // (proxy to the mobile vite server) symmetrically. Tunnel mode never
        // proxies dev: Vite's HMR socket and @fs module URLs don't survive a
        // public trycloudflare hop, so a public tunnel always serves the build.
        // Match the route family exactly ("/mobile", "/mobile/…", "/mobile?…",
        // "/mobile#…") — NOT a sibling like "/mobilexyz", which falls to 404.
        if (req.url && /^\/mobile(?:[/?#]|$)/.test(req.url)) {
          if (
            pathname === "/mobile/" &&
            new URL(req.url, "http://localhost").searchParams.has("phonePanels")
          ) {
            res.setHeader(
              "permissions-policy",
              "camera=(), microphone=(), geolocation=(), display-capture=(), usb=(), serial=(), payment=()",
            );
            res.setHeader("referrer-policy", "no-referrer");
          }
          serveMobile(req, res, {
            rootDir: this.mobileRootDir,
            devUrl: publicAccess ? undefined : this.mobileDevUrl,
          });
          return;
        }
        // The bare origin is what people type or share; send it to the app with
        // the query (e.g. ?pairing=) intact. Match the raw target, not the
        // parsed pathname: "//other.host/" parses to "/" but must stay a 404.
        const rootQuery = rootEntryQuery(req.url);
        if (rootQuery !== undefined && (req.method === "GET" || req.method === "HEAD")) {
          res.writeHead(302, { location: `/mobile/${rootQuery}`, "cache-control": "no-store" });
          res.end();
          return;
        }
        res.writeHead(404);
        res.end("not found");
      };
      const webApi = this.opts.webApi;
      if (
        publicAccess &&
        (["GET", "HEAD"].includes(req.method ?? "") ||
          (req.method === "OPTIONS" && pathname.startsWith(HTML_PREVIEW_ASSETS))) &&
        (pathname.startsWith("/api/v1/panel-assets/") ||
          pathname.startsWith(HTML_PREVIEW_ASSETS)) &&
        webApi?.handleCapabilityAsset
      ) {
        // Account relay has no fixed passcode. Its opaque-origin Panel (or
        // rendered .html file preview) iframe
        // also cannot send account cookies; the existing asset capability must
        // be checked before either public entrance gate, with the original
        // account/paired owner and project binding still revalidated per read.
        void webApi.handleCapabilityAsset(req, res).then(
          (handled) => {
            if (!handled && !res.writableEnded) serve();
          },
          () => {
            if (!res.headersSent) res.writeHead(500);
            if (!res.writableEnded) res.end("remote asset request failed");
          },
        );
        return;
      }
      serve();
    });
    // In tunnel mode we must gate the WS handshake too. `noServer` lets us run
    // the passcode check during the HTTP `upgrade` event before completing the
    // handshake; in lan mode behaviour is unchanged (the same path/server bind).
    this.wss = publicAccess
      ? new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
      : new WebSocketServer({ server, path: "/ws", maxPayload: 1024 * 1024 });
    // ws re-emits its HTTP server's bind errors. Without an error listener a
    // handled EADDRINUSE rejection still becomes an uncaught EventEmitter error.
    this.wss.on("error", (error) => this.emit("host-error", error));
    if (publicAccess) {
      server.on("upgrade", (req, socket, head) => {
        let isWebSocketPath = false;
        try {
          isWebSocketPath = new URL(req.url ?? "", "http://localhost").pathname === "/ws";
        } catch {
          // Invalid request targets are not valid WebSocket endpoints.
        }
        if (!isWebSocketPath) {
          socket.destroy();
          return;
        }
        const account = relay ? this.captureRelayRequest(req, true) : undefined;
        if (relay && !account && !this.relayRequestOrigin(req, true)) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
          return;
        }
        if (
          !account &&
          ((relay &&
            (req.headers["x-codeshell-host-access"] !== undefined || hasAccountRelayCookie(req))) ||
            !gate?.allows(
              req as unknown as {
                url?: string;
                headers: Record<string, string | string[] | undefined>;
              },
            ))
        ) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        const isAccessAuthorized = account?.gatewaySocket
          ? account.isCapabilityAuthorized
          : (account?.isAuthorized ?? gate!.captureValidity());
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.socketAccessValidity.set(ws, isAccessAuthorized);
          if (account) this.accountSocketDevices.set(ws, account.deviceId);
          const identity = account?.gatewayIdentity;
          if (identity)
            ws.once("close", () => {
              // Detached queued dispatch also checks isTrustedDevice. End the
              // ephemeral grant without recording a network drop as removal.
              const stillOpen = [...(this.wss?.clients ?? [])].some(
                (other) =>
                  other !== ws &&
                  other.readyState === other.OPEN &&
                  this.accountSocketDevices.get(other) === account.deviceId,
              );
              if (!stillOpen) this.accountAccess.releaseGateway(identity);
            });
          this.wss!.emit("connection", ws, req);
        });
      });
    }
    this.wss.on("connection", (ws) => {
      let pairing: { challenge: string; deviceId: string; deadline: number } | undefined;
      const paired = this.direct.has(ws);
      const challenge = async (data: any) => {
        const deviceId = this.authed.get(ws),
          provider = this.pairingProvider;
        if (!paired || !deviceId || !provider?.redeemPairing || this.opts.devices.linked(deviceId))
          throw Error("No pairing");
        if (data.type === "gateway.pairing.start") {
          pairing = {
            challenge: randomBytes(32).toString("base64url"),
            deviceId,
            deadline: Date.now() + 120000,
          };
          this.sendBounded(
            ws,
            JSON.stringify({
              type: "gateway.pairing.challenge",
              pairingChallenge: pairing.challenge,
              hostId: provider.hostId,
              environmentId: provider.environmentId,
            }),
          );
          return;
        }
        const item = pairing;
        pairing = undefined;
        if (
          !item ||
          item.deviceId !== deviceId ||
          item.challenge !== data.pairingChallenge ||
          item.deadline <= Date.now() ||
          typeof data.proof !== "string"
        )
          throw Error("Expired pairing");
        const grant = await provider.redeemPairing(item.challenge, data.proof);
        if (
          item.deadline <= Date.now() ||
          this.pairingProvider !== provider ||
          this.authed.get(ws) !== deviceId ||
          !this.hasSocketAccess(ws) ||
          !provider.gatewayActive?.(grant)
        )
          throw Error("Expired pairing");
        this.opts.devices.link(deviceId, grant);
        this.sendBounded(ws, JSON.stringify({ type: "gateway.pairing.linked" }));
        // Retire every old pairing viewer before it can acquire a new principal.
        for (const client of this.wss?.clients ?? [])
          if (this.authed.get(client) === deviceId) {
            this.releaseSocket(client);
            client.close(1000, "Linked");
          }
      };
      const viewerId = `viewer-${this.nextViewerId++}`;
      this.viewers.set(ws, viewerId);
      ws.on("error", (error) => {
        // ws emits parser/size-limit failures on the individual socket. An
        // unhandled error here would terminate the entire Node/Electron host.
        this.releaseSocket(ws);
        ws.terminate();
        this.emit("host-error", error);
      });
      ws.on("message", (raw) => {
        if (!this.hasSocketAccess(ws)) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(raw));
        } catch {
          this.sendBounded(ws, JSON.stringify({ type: "error", message: "Invalid JSON" }));
          return;
        }
        const control = parsed as { type?: string; gatewayVersion?: number };
        if (
          control?.type === "gateway.pairing.start" ||
          control?.type === "gateway.pairing.finish"
        ) {
          void challenge(control).catch(() => ws.close(4403, "Pairing declined"));
          return;
        }
        if (paired && control?.type === "pair.complete")
          return ws.close(4403, "Already paired devices only");
        if (control?.type === "auth.device" || control?.type === "pair.complete") {
          pairing = undefined;
          if (this.authed.has(ws) && paired) return ws.close(4403, "Reconnect first");
          if (
            !this.accountSocketDevices.has(ws) &&
            process.env.CODESHELL_GATEWAY_REQUIRE_V1 === "1" &&
            control.gatewayVersion !== 1
          )
            return ws.close(4406, "upgrade_required");
          delete control.gatewayVersion;
        }
        const event = parseSocketCommand(parsed, this.sessionReaders.get(ws)?.modernRooms);
        if (!event) {
          this.sendBounded(ws, JSON.stringify({ type: "error", message: "Invalid client event" }));
          return;
        }
        const accountDevice = this.accountSocketDevices.get(ws);
        if (
          accountDevice &&
          (event.type === "pair.complete" ||
            (event.type === "auth.device" && event.deviceId !== accountDevice))
        ) {
          this.sendBounded(
            ws,
            JSON.stringify({ type: "auth.failed", message: "Account device mismatch" }),
          );
          return;
        }
        // Pairing/auth are handled inline and bind device identity to this
        // socket. Everything else is gated: an unauthenticated socket cannot
        // send chat/approval/run/job events (design §6.1).
        let reply: MobileServerEvent | undefined;
        try {
          reply = this.handleClientEvent(event, accountDevice);
        } catch {
          // Whether this phone is trusted cannot be told right now. It drops its pairing on an
          // "auth.failed", and tries again after a closed socket.
          if (event.type === "auth.device") ws.close(1013, "Try again later");
          else
            this.sendBounded(ws, JSON.stringify({ type: "error", message: "Client event failed" }));
          return;
        }
        if (event.type === "auth.device" && reply?.type === "auth.failed" && this.authed.has(ws))
          this.releaseSocket(ws);
        if (event.type === "auth.device" && reply?.type === "auth.ok") {
          if (!accountDevice) {
            const original = this.socketAccessValidity.get(ws);
            const id = reply.device.id;
            let grant: string | undefined;
            try {
              grant = this.opts.devices.linked(id);
            } catch {
              return ws.close(1013, "Try again later");
            }
            if (grant)
              this.socketAccessValidity.set(ws, () => {
                try {
                  return (
                    original?.() !== false &&
                    this.opts.devices.linked(id) === grant &&
                    this.trusts(id)
                  );
                } catch {
                  return false;
                }
              });
          }
          this.bindSocketDevice(ws, reply.device.id);
          this.sessionReaders.get(ws)?.stream?.close();
          this.sessionReaders.get(ws)?.directory?.close();
          this.sessionReaders.get(ws)?.lifetime.abort();
          if (event.sessionRooms === 1) reply.sessionRooms = 1;
          this.sessionReaders.set(ws, {
            modernRooms: event.sessionRooms === 1,
            lifetime: new AbortController(),
            pending: new Set(),
            session: new SessionNegotiation(),
          });
        }
        // Pairing also yields a live, identified socket → count it online.
        if (event.type === "pair.complete" && reply?.type === "pair.ok") {
          this.bindSocketDevice(ws, reply.device.id);
        }
        if (reply) {
          this.sendBounded(ws, JSON.stringify(reply));
          return;
        }
        if (!this.authed.has(ws)) {
          this.sendBounded(
            ws,
            JSON.stringify({ type: "auth.failed", message: "Not authenticated" }),
          );
          return;
        }
        if (event.type === "ping") {
          this.sendBounded(ws, JSON.stringify({ type: "pong" }));
          return;
        }
        if (event.type === "session.v2.read") {
          void this.readSession(ws, event);
          return;
        }
        if (event.type === "push.set") {
          const id = this.authed.get(ws)!;
          const finish = (ok: boolean) => {
            if (ws.readyState === ws.OPEN && this.hasSocketAccess(ws) && this.authed.get(ws) === id)
              this.sendBounded(
                ws,
                JSON.stringify({
                  type: "push.state",
                  requestId: event.requestId,
                  state: ok ? (event.registration ? "enabled" : "disabled") : "failed",
                }),
              );
          };
          if (!this.push || this.opts.devices.isEphemeralDevice(id)) finish(false);
          else
            void this.push
              .register(id, event.registration, event.refresh)
              .then(finish, () => finish(false));
          return;
        }
        // Authenticated, non-auth event → hand to the main dispatcher, which
        // routes chat/approval into the existing run/permission path.
        try {
          const dispatched = this.opts.onClientEvent(
            { ...event, deviceId: this.authed.get(ws), viewerId: this.viewers.get(ws) },
            ws,
          );
          void Promise.resolve(dispatched).catch(() => {
            if (ws.readyState === ws.OPEN) {
              this.sendBounded(
                ws,
                JSON.stringify({ type: "error", message: "Client event failed" }),
              );
            }
          });
        } catch {
          this.sendBounded(ws, JSON.stringify({ type: "error", message: "Client event failed" }));
        }
      });
      ws.on("close", () => {
        this.releaseSocket(ws);
      });
    });
    this.server = server;
    // host: "lan" → resolve the Mac's real LAN IPv4 so a phone on the same
    // Wi-Fi can reach us. We bind that concrete address (never 0.0.0.0). If no
    // LAN interface is found, fall back to the requested host (e.g. localhost).
    const bindHost = publicAccess
      ? "127.0.0.1"
      : options.host === "lan"
        ? (resolveLanHost() ?? "127.0.0.1")
        : options.host;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(options.port, bindHost, () => {
          server.off("error", onError);
          resolve();
        });
      });
    } catch (error) {
      for (const client of this.wss?.clients ?? []) client.terminate();
      try {
        this.wss?.close();
      } catch {
        // A noServer WebSocketServer may not have entered a running state yet.
      }
      server.closeAllConnections?.();
      if (server.listening) {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
      if (this.server === server) this.server = undefined;
      this.wss = undefined;
      this.passcode = undefined;
      await this.opts.webApi?.close();
      throw error;
    }
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : options.port;
    this.relayLifetime = relay ? new AbortController() : undefined;
    // A second listener is explicitly opt-in and accepts only previously paired
    // native WebSockets. It never exposes the loopback HTTP or handoff APIs.
    const lanPort = Number(process.env.CODESHELL_GATEWAY_LAN_PORT);
    if (
      relay &&
      this.pairingProvider?.gatewayActive &&
      Number.isInteger(lanPort) &&
      lanPort > 1023 &&
      lanPort <= 65535
    ) {
      const host = resolveLanHost();
      if (host && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host)) {
        const side = (this.pairedServer = createServer((_req, res) => {
          res.writeHead(404);
          res.end();
        }));
        side.on("upgrade", (req, socket, head) => {
          if (
            this.pairedServer !== side ||
            !this.wss ||
            req.url !== "/ws" ||
            req.headers.host !== host + ":" + lanPort ||
            req.headers.cookie ||
            req.headers.authorization ||
            (req.headers.origin && req.headers.origin !== "http://" + host + ":" + lanPort)
          )
            return socket.destroy();
          this.wss.handleUpgrade(req, socket, head, (ws) => {
            this.direct.add(ws);
            this.wss?.emit("connection", ws, req);
          });
        });
        side.on("error", (error) => this.emit("host-error", error));
        side.listen(lanPort, host);
      }
    }
    this.started = {
      host: bindHost,
      port,
      url: `http://${bindHost}:${port}`,
      mode: options.mode ?? "lan",
    };
    if (publicAccess) {
      const sockets = this.wss;
      // Idle public tabs must also relinquish viewer-owned state after rotation.
      // Traffic is checked synchronously in both directions, without rehashing
      // any plaintext or spending the passcode attempt budget.
      this.accessSweep = setInterval(() => {
        for (const client of sockets?.clients ?? []) this.hasSocketAccess(client);
      }, 1000);
      this.accessSweep.unref();
    }
    return this.started;
  }

  /**
   * Override the base URL used to build pairing URLs (tunnel mode points this
   * at the `https://*.trycloudflare.com` domain so the QR encodes the public
   * address, not the loopback bind). Pass undefined to clear it.
   */
  setPublicBaseUrl(url?: string): void {
    if (this.started?.mode === "relay" && url !== undefined && !isRelayOrigin(url)) {
      throw new Error("Relay mode requires a canonical HTTPS origin");
    }
    this.publicBaseUrl = url;
  }

  /** Fixed loopback authority, revoked synchronously when this Host stops. */
  relayTarget(): RelayLocalTarget {
    const started = this.started;
    const lifetime = this.relayLifetime;
    if (started?.mode !== "relay" || !lifetime || lifetime.signal.aborted) {
      throw new Error("Remote host is not running in relay mode");
    }
    return Object.freeze({
      port: started.port,
      signal: lifetime.signal,
      setPublicBaseUrl: (origin: string) => {
        lifetime.signal.throwIfAborted();
        if (this.started !== started) throw new Error("Relay Host generation expired");
        this.setPublicBaseUrl(origin);
      },
    });
  }

  createPairingUrl(): { token: string; url: string; expiresAt: number } {
    if (!this.started) throw new Error("Remote host is not running");
    if (this.started.mode === "relay" && !this.publicBaseUrl) {
      throw new Error("Relay public origin is not configured");
    }
    const token = this.pairing.createToken();
    const base = this.publicBaseUrl ?? this.started.url;
    return {
      token: token.value,
      expiresAt: token.expiresAt,
      url: `${base}/mobile?pairing=${token.value}`,
    };
  }

  /** What this Host offers one device; absent when it offers nothing beyond the basics. */
  private capabilities(deviceId: string) {
    const { opts } = this;
    const pushed = this.push && !opts.devices.isEphemeralDevice(deviceId);
    const capabilities = {
      ...(pushed && { mobilePush: { enabled: opts.devices.pushEnabled(deviceId) } }),
      ...(opts.fileAttachments && { fileAttachments: 1 as const }),
      ...(opts.largeUploads && { largeUploads: { ...opts.largeUploads } }),
      ...(opts.composer && { composer: 1 as const }),
      ...(opts.roomRecovery && { roomRecovery: 1 as const }),
      ...(opts.nativeModelSelection && { nativeModelSelection: 1 as const }),
      ...(opts.ccRoomModelSelection && { ccRoomModelSelection: 1 as const }),
      ...(opts.roomCreate && { roomCreate: 1 as const }),
      ...(opts.sessionReplacement && { sessionReplacement: 1 as const }),
      ...(this.turnQueueAdvertised && { turnQueue: 1 as const }),
      ...(this.goalControlsEnabled && { goalControls: 1 as const }),
      ...(this.externalGoalConsentEnabled && { externalGoalConsent: 1 as const }),
    };
    return Object.keys(capabilities).length ? { capabilities } : {};
  }

  /**
   * Handle pairing/auth client events. Returns a server event for those two
   * cases (consumed inline by the WS layer) or `undefined` for events the
   * caller should route elsewhere. Pairing tokens are one-use; auth checks the
   * trusted-device store (which rejects revoked devices), so the remote host
   * never executes tools itself — it only gates transport. Throws when that store
   * cannot be read.
   */
  handleClientEvent(input: unknown, accountDeviceId?: string): MobileServerEvent | undefined {
    const event = parseMobileClientEvent(input);
    if (!event) return { type: "error", message: "Invalid client event" };
    if (event.type === "pair.complete") {
      let device: ReturnType<TrustedDeviceStore["authenticate"]>;
      try {
        device = this.pairing.commit(event.token, () =>
          this.opts.devices.addDevice({
            name: event.name,
            secretHash: event.secretHash,
          }),
        );
      } catch {
        return { type: "pair.failed", message: "Trusted device store is unavailable" };
      }
      if (!device) {
        return { type: "pair.failed", message: "Pairing token expired or invalid" };
      }
      return {
        type: "pair.ok",
        device,
        ...this.capabilities(device.id),
      };
    }
    if (event.type === "auth.device") {
      if (this.opts.devices.isEphemeralDevice(event.deviceId) && event.deviceId !== accountDeviceId)
        return { type: "auth.failed", message: "Account device requires its Host access grant" };
      const device = this.opts.devices.authenticate(event.deviceId, event.secretHash);
      if (!device) return { type: "auth.failed", message: "Device is not trusted", revoked: true };
      return {
        type: "auth.ok",
        device,
        ...(this.hostIdentity ? { host: this.hostIdentity } : {}),
        ...(this.sessionReadHostId ? { sessionReadHostId: this.sessionReadHostId } : {}),
        ...(this.sessionReadHostId && this.opts.sessionRead?.workFilePreview
          ? { workFilePreview: 1 }
          : {}),
        ...(this.sessionReadHostId && this.opts.sessionRead?.workAttachmentUploads
          ? { workAttachmentUploads: 1 }
          : {}),
        ...this.capabilities(device.id),
      };
    }
    return undefined;
  }

  notifyPairedPhones(kind: MobilePushNotice, eventId: string, deviceId?: string): void {
    if (this.started && this.push)
      void this.push
        .notify(kind, eventId, deviceId)
        .catch(() =>
          this.emit("host-error", new Error("Push notification could not be processed")),
        );
  }

  /** Broadcast a server event to every connected, authenticated mobile socket. */
  broadcast(event: MobileServerEvent): void {
    // Desktop mirrors every worker stream event here; skip serializing it
    // when no phone could receive it.
    if (!this.hasAuthenticatedOpenClient()) return;
    this.broadcastRaw(JSON.stringify(event));
  }

  private hasAuthenticatedOpenClient(): boolean {
    for (const client of this.wss?.clients ?? []) {
      if (client.readyState === client.OPEN && this.authed.has(client)) return true;
    }
    return false;
  }

  /** Send a server event to ONLY the sockets belonging to one device. Used for
   *  per-device replies (chat.accepted, permission.applied, permission.mode, …) so
   *  one phone's session/permission state never leaks onto another's screen.
   *  A device with no live socket (raced a disconnect) is a silent no-op. */
  sendToDevice(deviceId: string, event: MobileServerEvent): void {
    this.sendRawToDevice(deviceId, JSON.stringify(event));
  }

  private sendWorkerLine(client: WebSocket, payload: string) {
    const reader = this.sessionReaders.get(client);
    const frame = workerFrameForSocket(payload, reader?.session.version === 3, reader?.modernRooms);
    if (frame !== undefined) this.sendBounded(client, frame);
  }

  /** Reply only to the currently authenticated tab; retired/revoked viewers receive nothing. */
  hasAuthenticatedViewer(viewerId: string, deviceId: string): boolean {
    for (const client of this.wss?.clients ?? []) {
      if (
        this.hasSocketAccess(client) &&
        this.authed.get(client) === deviceId &&
        this.viewers.get(client) === viewerId
      )
        return true;
    }
    return false;
  }

  sendToViewer(viewerId: string, event: MobileServerEvent): void {
    this.sendRawToViewer(viewerId, JSON.stringify(event));
  }

  /** Preserve the full worker envelope while retaining exact authenticated-tab routing. */
  sendRawToViewer(viewerId: string, payload: string): void {
    this.sendRawToViewers(new Set([viewerId]), payload);
  }

  sendRawToViewers(viewers: ReadonlySet<string>, payload: string): void {
    payload = stampApprovalClock(payload);
    for (const client of this.wss?.clients ?? []) {
      if (
        client.readyState === client.OPEN &&
        this.authed.has(client) &&
        viewers.has(this.viewers.get(client) ?? "")
      ) {
        // A selected viewer cannot accumulate an unbounded outbound page queue
        // by issuing new reads while refusing to consume prior replies.
        this.sendWorkerLine(client, payload);
      }
    }
  }

  /** Send a raw JSON-RPC worker line to ONLY one authenticated device. */
  sendRawToDevice(deviceId: string, payload: string): void {
    payload = stampApprovalClock(payload);
    for (const client of this.wss?.clients ?? []) {
      if (client.readyState === client.OPEN && this.authed.get(client) === deviceId) {
        this.sendWorkerLine(client, payload);
      }
    }
  }

  /** Broadcast a raw line (e.g. a mirrored worker→renderer JSON-RPC line) to
   *  every authenticated mobile socket. Unauthenticated sockets are skipped so
   *  a half-paired client never sees session output. */
  broadcastRaw(payload: string): void {
    if (payload.includes('"agent/approvalRequest"')) {
      try {
        const request = JSON.parse(payload);
        if (classifyHostRequest(request, payload)?.kind === "loopback") return;
        if (
          this.push &&
          request?.method === "agent/approvalRequest" &&
          typeof request.params?.sessionId === "string" &&
          typeof request.params.requestId === "string" &&
          (request.params.expiresAt === undefined || request.params.expiresAt > Date.now())
        ) {
          this.notifyPairedPhones(
            "approval",
            JSON.stringify([request.params.sessionId, request.params.requestId]),
          );
        }
      } catch {
        /* Invalid frames cannot register a notice. */
      }
    }
    if (!this.hasAuthenticatedOpenClient()) return;
    payload = stampApprovalClock(payload);
    for (const client of this.wss?.clients ?? []) {
      if (client.readyState === client.OPEN && this.authed.has(client)) {
        this.sendWorkerLine(client, payload);
      }
    }
  }

  /**
   * Queue one frame unless the peer already stopped reading. A paused tab or
   * stalled network keeps its socket OPEN while ws buffers every live frame in
   * Host memory; retire that socket instead so the client reconnects and
   * recovers through its normal resume path. One large frame on a drained
   * socket is still delivered. Returns false when retired.
   */
  private sendBounded(client: WebSocket, payload: string, drained?: () => void): boolean {
    if (!this.hasSocketAccess(client)) return false;
    if (
      client.bufferedAmount > 0 &&
      client.bufferedAmount + Buffer.byteLength(payload) > MAX_SOCKET_BACKLOG_BYTES
    ) {
      this.releaseSocket(client);
      client.terminate();
      return false;
    }
    if (drained) client.send(payload, drained);
    else client.send(payload);
    return true;
  }

  private hasSocketAccess(client: WebSocket): boolean {
    if (client.readyState !== client.OPEN) return false;
    if (this.socketAccessValidity.get(client)?.() !== false) return true;
    this.releaseSocket(client);
    // Distinct from paired-device rejection (4401/4403): the browser keeps its
    // identity and offers a fresh HTTP challenge instead of silently retrying.
    client.close(4407, "Host access expired");
    const deadline = setTimeout(() => client.terminate(), 1000);
    deadline.unref();
    client.once("close", () => clearTimeout(deadline));
    return false;
  }

  private async readSession(
    ws: WebSocket,
    event: Extract<import("./types.js").MobileClientEvent, { type: "session.v2.read" }>,
  ): Promise<void> {
    const deviceId = this.authed.get(ws);
    const viewer = this.viewers.get(ws);
    if (!deviceId || !viewer) return;
    const reply = (response: MobileSessionReadReply) => {
      if (this.authed.get(ws) === deviceId && this.viewers.get(ws) === viewer)
        return this.sendBounded(
          ws,
          JSON.stringify({ type: "session.v2.reply", requestId: event.requestId, ...response }),
        );
    };
    const refuse = (code: number, message: string) => {
      reply({ error: { code, message } });
    };
    const stillTrusted = () => {
      try {
        if (this.trusts(deviceId)) return true;
        refuse(sessionAccessRevoked, "Device authorization expired");
      } catch {
        // Not a revocation: the phone keeps what it shows and may ask again.
        refuse(-32603, "Trusted device store is unavailable");
      }
      return false;
    };
    if (!stillTrusted()) return;
    const service = this.opts.sessionRead;
    if (!service || !this.sessionReadHostId) {
      refuse(sessionUpgradeRequired, "Upgrade the phone and Host to matching versions");
      return;
    }
    const reader = this.sessionReaders.get(ws);
    const { method, params } = event;
    if (!reader || (!reader.session.version && method !== "initialize")) {
      refuse(-32600, "Initialize the session reader first");
      return;
    }
    if (reader.pending.has(event.requestId)) return;
    if (reader.pending.size >= 8) {
      refuse(-32012, "Session reader is busy");
      return;
    }
    const { session } = reader;
    // A phone uses a device-bound selection to authorize its first input.
    // Never expose the workbench draft lifecycle through this transport.
    const viewCommand =
      method === "session-v2/sessions/openQuickChat" ||
      method === "session-v2/sessions/closeQuickChat" ||
      method === "session-v2/sessions/stop" ||
      method === "session-v2/sessions/inputCapabilities";
    const viewGrant = viewCommand && session.readGrant("session-v2/sessions/open");
    // Desktop controls cannot travel over the phone read channel. The
    // authenticated event path binds the viewer and device before dispatch.
    if (
      method === "session-v2/sessions/runtimeCapabilities" ||
      method === "session-v2/sessions/control" ||
      method === "session-v2/sessions/prepareDraft" ||
      method === "session-v2/sessions/discardDraft" ||
      (viewCommand && !viewGrant)
    )
      return refuse(-32601, "Session method not available");
    const mobileOnly =
      method === mobilePrepareInputAttachments || method === mobileReadWorkspaceFile;
    if (method !== "initialize" && !mobileOnly && !session.methodAvailable(method)) {
      refuse(-32601, "Session method not available");
      return;
    }
    reader.pending.add(event.requestId);
    try {
      const finish = method === "initialize" ? session.begin(params) : undefined;
      const readMethod = method === mobileReadWorkspaceFile ? "session-v2/items/read" : method;
      const grant = session.readGrant(readMethod);
      if (method === mobileReadWorkspaceFile && !grant)
        return refuse(-32601, "Session method not available");
      const version = session.version;
      const push = !!service.directorySnapshot && this.started?.mode !== "relay";
      const sessionPush = !!service.openLive && this.started?.mode !== "relay";
      if (isSessionSubscriptionMethod(method)) {
        if (!reader.stream || !sessionPush) return refuse(-32601, "Session push unavailable");
        await reader.stream.handle(method, params, reply);
        return;
      }
      const write =
        method === directoryMethods.settings ||
        method === directoryMethods.meta ||
        method === directoryMethods.queue;
      const signal = write
        ? AbortSignal.any([
            reader.lifetime.signal,
            (reader.writes ??= new AbortController()).signal,
          ])
        : reader.lifetime.signal;
      const delivered =
        method === directoryMethods.list && version === 3
          ? reader.directory?.captureList()
          : undefined;
      let response: MobileSessionReadReply;
      if (method === directoryMethods.subscribe || method === directoryMethods.unsubscribe) {
        if (!reader.directory) return refuse(-32601, "Session push unavailable");
        response = { result: await reader.directory.handle(method, params) };
      } else {
        response = await service.read(
          {
            deviceId,
            viewerId: viewer,
            method,
            params,
            ...(method === "initialize"
              ? { push, ...(sessionPush && { sessionPush }) }
              : { sessionVersion: version }),
          },
          signal,
        );
      }
      if (reader.lifetime.signal.aborted) return;
      if (!stillTrusted()) return;
      if (
        !finish &&
        method !== mobilePrepareInputAttachments &&
        (session.version !== version ||
          session.readGrant(readMethod) !== grant ||
          (viewGrant && session.readGrant("session-v2/sessions/open") !== viewGrant))
      ) {
        refuse(-32601, "Session method not available");
        return;
      }
      if ("result" in response) {
        if (finish) response = { result: mobileOffer(response.result, push, sessionPush) };
        if (finish && !finish(response.result, this.sessionReadHostId)) {
          refuse(-32600, "Session initialization superseded");
          return;
        }
        if (finish) {
          reader.stream?.close();
          reader.stream =
            session.version === 3
              ? new MobileSessionStream({
                  identity: { hostId: this.sessionReadHostId, deviceId, viewerId: viewer },
                  session,
                  open: sessionPush ? service.openLive : undefined,
                  current: () =>
                    this.sessionReaders.get(ws) === reader &&
                    this.viewers.get(ws) === viewer &&
                    this.isTrustedDevice(deviceId),
                  retireDirectory: () => reader.directory?.close(),
                  backlogged: () => ws.bufferedAmount > 1024 * 1024,
                  write: (line, drained) => this.sendBounded(ws, line, drained),
                })
              : undefined;
          if (session.version !== 3 || !session.readGrant(directoryMethods.settings)) {
            reader.writes?.abort();
            reader.writes = undefined;
          }
          if (!push || !session.readGrant(directoryMethods.subscribe)) {
            reader.directory?.close();
            reader.directory = undefined;
          } else if (!reader.directory) {
            reader.directory = new SessionDirectorySubscriptions({
              hostId: this.sessionReadHostId,
              current: () =>
                !reader.lifetime.signal.aborted &&
                this.viewers.get(ws) === viewer &&
                !!session.readGrant(directoryMethods.subscribe) &&
                this.isTrustedDevice(deviceId),
              snapshot: (projectId) =>
                service.directorySnapshot!(
                  { deviceId, viewerId: viewer, projectId },
                  reader.lifetime.signal,
                ),
              send: (notice) => reader.stream?.send(notice) ?? false,
            });
          }
        }
        if (!finish && !mobileOnly && !session.acceptsResult(method, response.result, grant)) {
          refuse(-32601, "Session method not available");
          return;
        }
      }
      if (
        (method === "session-v2/sessions/open" || method === "session-v2/sessions/changes") &&
        "result" in response
      ) {
        const envelope =
          Buffer.byteLength(
            JSON.stringify({ type: "session.v2.reply", requestId: event.requestId, result: null }),
          ) - 4;
        if (
          Object.keys(response).length !== 1 ||
          !(method === "session-v2/sessions/open" ? fitsSessionOpen : fitsSessionChanges)(
            params,
            response.result,
            envelope,
          )
        )
          return refuse(-32603, "Invalid session page");
      }
      if (write && "result" in response) {
        // The write may have committed in a different process. Signal only,
        // then let each viewer capture its own grants and visible rows.
        for (const client of this.wss?.clients ?? [])
          this.sessionReaders.get(client)?.directory?.invalidate();
      }
      if (reply(response) && "result" in response)
        delivered?.(response.result as Parameters<SessionDirectorySubscriptions["listed"]>[0]);
    } catch (error) {
      if (error instanceof DirectoryError) return refuse(error.code, error.message);
      if (!reader.lifetime.signal.aborted) refuse(-32603, "Session read failed");
    } finally {
      reader.pending.delete(event.requestId);
    }
  }

  private releaseSocket(ws: WebSocket): void {
    this.sessionReaders.get(ws)?.stream?.close();
    this.sessionReaders.get(ws)?.directory?.close();
    this.sessionReaders.get(ws)?.lifetime.abort();
    this.sessionReaders.delete(ws);
    const deviceId = this.authed.get(ws);
    const viewerId = this.viewers.get(ws);
    this.authed.delete(ws);
    this.viewers.delete(ws);
    if (!deviceId) return;
    if (viewerId) {
      this.emit("viewers-changed");
      this.emit("viewer-offline", { deviceId, viewerId } satisfies MobileViewerIdentity);
    }
    this.markOffline(deviceId);
  }

  private bindSocketDevice(ws: WebSocket, deviceId: string): void {
    const previous = this.authed.get(ws);
    if (previous === deviceId) return;
    if (previous) {
      // One socket can authenticate/pair again. Retire its old viewer before
      // switching owners so subscriptions and grants cannot cross identities.
      this.releaseSocket(ws);
    }
    if (!this.viewers.has(ws)) this.viewers.set(ws, `viewer-${this.nextViewerId++}`);
    this.authed.set(ws, deviceId);
    this.markOnline(deviceId);
    this.emit("viewers-changed");
  }

  /** Call after revoking/removing a trusted device to release both transports immediately.
   *  `returning`: only its grant ran out, and the same device may be authorized again. */
  revokeDevice(deviceId: string, returning = false): void {
    if (this.accountAccess.revokeDevice(deviceId)) return;
    void this.opts.uploads?.revokeDevice(deviceId, returning).catch((error) => {
      this.emit("host-error", error instanceof Error ? error.message : String(error));
    });
    this.opts.webApi?.revokeDevice(deviceId);
    for (const client of this.wss?.clients ?? []) {
      if (this.authed.get(client) !== deviceId) continue;
      this.releaseSocket(client);
      client.terminate();
    }
  }

  /**
   * The person ends a device. It is refused and cut off first, then that is saved: when saving
   * fails it stays out for this run only, and ending it again retries.
   */
  endDevice(deviceId: string, how: "revoke" | "remove"): { saved: boolean } {
    const { devices } = this.opts;
    devices.refuse(deviceId, how === "remove");
    this.revokeDevice(deviceId);
    try {
      devices[how](deviceId);
      return { saved: true };
    } catch (error) {
      this.emit("host-error", error);
      return { saved: false };
    }
  }

  stop(): Promise<void> {
    // Listeners synchronously fence and destroy outbound sockets before the
    // loopback listener can close or its port can be reused by another Host.
    this.relayLifetime?.abort();
    this.accountAccess.clear();
    if (this.stopping) return this.stopping;
    const attempt = Promise.resolve()
      .then(() => this.stopOnce())
      .finally(() => {
        if (this.stopping === attempt) this.stopping = undefined;
      });
    this.stopping = attempt;
    return attempt;
  }

  private async stopOnce(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    clearInterval(this.accessSweep);
    this.accessSweep = undefined;
    this.relayLifetime?.abort();
    this.relayLifetime = undefined;
    this.pairedServer?.close();
    this.pairedServer?.closeAllConnections();
    this.pairedServer = undefined;
    this.pairingProvider = undefined;
    this.opts.devices.setGatewayCheck(undefined);
    const server = this.server;
    // Forcibly drop live WS sockets first. wss.close() alone waits for clients
    // to disconnect, so a phone left connected would hang stop() indefinitely.
    // terminate() severs each immediately.
    for (const client of this.wss?.clients ?? []) {
      // Release viewer-owned resources synchronously. The later socket close
      // event is idempotent because releaseSocket removes its auth binding.
      this.releaseSocket(client);
      client.terminate();
    }
    this.wss?.close();
    this.wss = undefined;
    this.server = undefined;
    this.started = undefined;
    this.publicBaseUrl = undefined;
    this.passcode = undefined;
    // releaseSocket normally empties this map. Retain a defensive fallback for
    // manually injected bookkeeping (tests / future non-WS transports). Publish
    // the empty set like markOffline, so presence holders such as keep-awake release.
    const leftover = [...this.onlineCounts.keys()];
    this.onlineCounts.clear();
    for (const deviceId of leftover) this.emit("device-offline", deviceId);
    if (leftover.length) this.emit("online-change", this.onlineDeviceIds());
    // A failed service cleanup must not strand an unreachable HTTP listener or
    // prevent another service from releasing its uploads/resources.
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(() => this.opts.webApi?.close()),
      Promise.resolve().then(() => this.opts.uploads?.cancelActiveTransfers()),
    ]);
    if (server) {
      // server.close() waits for live connections. Drop any lingering HTTP
      // keep-alive sockets after services have cancelled their active work.
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const failure = cleanup.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  status(): RemoteHostStarted | undefined {
    return this.started;
  }
}
