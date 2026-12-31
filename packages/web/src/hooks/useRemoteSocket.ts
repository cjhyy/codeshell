import { useCallback, useEffect, useRef, useState } from "react";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import { createSessionRooms } from "./roomQueueControl.js";
import { deviceStore } from "../lib/storage.js";
import { generateSecret } from "../lib/deviceCredential.js";
import { hostWebSocketUrl, remotePlatform, type AccountRelayRecovery } from "../lib/platform.js";
import { ConnectionLiveness, connectionPageHidden } from "../lib/connectionLiveness.js";
import {
  AccountRelaySessionExpired,
  endAccountRelaySession,
  hasAccountRelayCredential,
  loadAccountRelayCredential,
  remoteDeviceCredential,
  setAccountRelayCredential,
} from "../lib/accountRelaySession.js";

export type ConnStatus =
  | "connecting" // socket opening
  | "authenticating" // socket open, handshake sent
  | "unpaired" // no deviceId and no pairing token → must scan QR
  | "online" // authenticated
  | "offline"; // socket closed, will retry

/** `handoff`: a renewed socket replaced a still-working one without going
 *  offline; only the new socket's per-viewer bindings need restoring. */
export type ResyncReason = "online" | "handoff" | "visible" | "focus" | "pageshow";

/** A parsed server event (typed) OR a raw worker→renderer JSON-RPC line that the
 *  caller folds through streamReducer. We surface both: typed events drive UI
 *  state; raw lines drive the chat reducer. */
export interface RemoteSocket {
  status: ConnStatus;
  /** The public entrance passcode changed; revalidate HTTP without losing pairing. */
  accessRequired?: boolean;
  accountAccessRequired?: boolean;
  gatewayReason?: string;
  accountEntryUrl?: string;
  logoutError?: string;
  hostIdentity?: { name: string; environmentId: string };
  deviceName: string;
  /** Monotonic id of the currently authenticated socket. */
  connectionGeneration: number;
  /** Send only on an authenticated socket, optionally requiring the captured generation. */
  send: (event: MobileClientEvent, expectedGeneration?: number) => boolean;
  /** Manually drop credentials and return to the pairing screen. */
  logout: () => void | Promise<boolean>;
  /** Skip the backoff wait and reconnect now (the "立即重连" action). No-op once stopped. */
  reconnectNow: () => void;
  reauthenticate: () => void;
}

export interface RemoteSocketHandlers {
  /** A typed server event (auth/session/approval/room/…). */
  onServerEvent?: (event: MobileServerEvent, generation: number) => void;
  /** Any raw line (used to fold agent/streamEvent through streamReducer). */
  onRawLine?: (raw: unknown) => void;
  /** The transport is usable again, or the page returned from background. */
  onResyncNeeded?: (reason: ResyncReason) => void;
}

const RECONNECT_BASE_MS = 800;
const RECONNECT_MAX_MS = 8000;
/** Begin replacing an account socket this long before its grant ends, leaving
 *  room for retries while the current socket keeps working. */
const RENEW_LEAD_MS = 60_000;
/** A longer background stay reconnects on return instead of probing first. */
const BACKGROUND_RECONNECT_MS = 5_000;
/** Mobile networks stall briefly; tolerate one slow probe before giving up. */
const LIVENESS = { probeTimeoutMs: 15_000, maxMissedProbes: 2 };
/** Silent re-authorization attempts that end transiently (computer restarting,
 *  relay not yet aware of its passcode, network) before asking the user. With
 *  the reconnect backoff this spans roughly a minute of foreground time. */
const MAX_TRANSIENT_RECOVERIES = 12;

function normalizeRecovery(value: boolean | AccountRelayRecovery): AccountRelayRecovery {
  if (value === true) return { outcome: "recovered" };
  if (value === false) return { outcome: "rejected", reason: "declined" };
  return value;
}

/** Computers of older versions tell a deleted device only by this message. */
function saysDeleted(failure: Record<string, unknown>): boolean {
  return failure.revoked === true || failure.message === "Device is not trusted";
}

export function useRemoteSocket(handlers: RemoteSocketHandlers): RemoteSocket {
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [accessRequired, setAccessRequired] = useState(false);
  const [accountAccessRequired, setAccountAccessRequired] = useState(false);
  const [gatewayReason, setGatewayReason] = useState<string>();
  const [accountEntryUrl, setAccountEntryUrl] = useState<string>();
  const [logoutError, setLogoutError] = useState<string>();
  const accountLogoutPending = useRef(false);
  const logoutGeneration = useRef(0);
  const [hostIdentity, setHostIdentity] = useState<RemoteSocket["hostIdentity"]>();
  const [deviceName, setDeviceName] = useState<string>("");
  const [connectionGeneration, setConnectionGeneration] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const connectionGenerationRef = useRef(0);
  const [rooms] = useState(createSessionRooms);
  const retryRef = useRef(0);
  const closedByUs = useRef(false);
  const stopSocket = useRef<(() => void) | undefined>(undefined);
  const reconnectRef = useRef<((reauthenticate?: boolean) => void) | undefined>(undefined);
  const statusRef = useRef<ConnStatus>(status);
  statusRef.current = status;
  // Keep latest handlers without retriggering the connect effect.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const send = useCallback(
    (event: MobileClientEvent, expectedGeneration?: number): boolean => {
      const ws = wsRef.current;
      if (
        !ws ||
        ws.readyState !== WebSocket.OPEN ||
        statusRef.current !== "online" ||
        (expectedGeneration !== undefined && expectedGeneration !== connectionGenerationRef.current)
      ) {
        return false;
      }
      return rooms.send(event, (frame) => {
        try {
          ws.send(JSON.stringify(frame));
          return true;
        } catch {
          return false;
        }
      });
    },
    [rooms],
  );

  const logout = useCallback(() => {
    setLogoutError(undefined);
    const generation = ++logoutGeneration.current;
    let ended: Promise<boolean> | undefined;
    if (
      remotePlatform().requireAccountRelay ||
      hasAccountRelayCredential() ||
      accountLogoutPending.current
    ) {
      accountLogoutPending.current = true;
      ended = endAccountRelaySession().then(
        () => {
          if (logoutGeneration.current === generation) accountLogoutPending.current = false;
          return true;
        },
        () => {
          if (logoutGeneration.current === generation)
            setLogoutError("当前连接已停止，但未能确认服务器退出，请重试退出。");
          return false;
        },
      );
    } else deviceStore.clearId();
    closedByUs.current = true;
    stopSocket.current?.();
    // Drop the pairing token and return to the unpaired state.
    remotePlatform().clearPairingToken();
    statusRef.current = "unpaired";
    setStatus("unpaired");
    return ended;
  }, []);

  useEffect(() => {
    closedByUs.current = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let health: ConnectionLiveness | undefined;
    let bootstrap: AbortController | undefined;
    let accountSession = false;
    let accountExpiresAt = 0;
    let accountRenewalRequired = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    // A replacement socket authenticating while the current one stays online.
    let handoff: WebSocket | undefined;
    let handoffHealth: ConnectionLiveness | undefined;
    let hiddenAt = 0;
    // One silent re-authorization per ended grant; reset once a socket is online.
    // Transient failures (computer restarting, network) do not use it up.
    let relayRecovered = false;
    let transientRecoveries = 0;

    const log = (event: string, detail?: Record<string, unknown>): void => {
      try {
        remotePlatform().logConnection?.(event, detail);
      } catch {
        /* diagnostics never affect the connection */
      }
    };

    /** Schedule a reconnect with jittered exponential backoff. Cancels any
     *  pending timer so a manual/event-driven reconnect can pre-empt it. */
    const scheduleReconnect = (): void => {
      if (closedByUs.current || connectionPageHidden()) return;
      if (retryTimer) clearTimeout(retryTimer);
      const base = Math.min(RECONNECT_BASE_MS * 2 ** retryRef.current, RECONNECT_MAX_MS);
      // Full jitter: random in [base/2, base] avoids thundering-herd and makes
      // a flaky network settle instead of hammering on a fixed cadence.
      const delay = base / 2 + Math.random() * (base / 2);
      retryRef.current += 1;
      retryTimer = setTimeout(connect, delay);
    };

    const detach = (ws: WebSocket): void => {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* already unusable */
      }
    };

    /** A failed replacement leaves the current socket in charge; retry with backoff
     *  until it succeeds or the current grant really ends and closes that socket. */
    const abandonHandoff = (ws: WebSocket, reason: string, retry: boolean): void => {
      if (handoff !== ws) return;
      log("socket.handoff_failed", { reason });
      handoff = undefined;
      handoffHealth?.stop();
      handoffHealth = undefined;
      detach(ws);
      if (retry && !closedByUs.current) scheduleReconnect();
    };

    const retire = (ws: WebSocket, retry = true, reason = "closed"): void => {
      if (handoff === ws) {
        abandonHandoff(ws, reason, retry);
        return;
      }
      if (wsRef.current !== ws) return;
      log("socket.retire", { reason, generation: connectionGenerationRef.current });
      wsRef.current = null;
      health?.stop();
      health = undefined;
      detach(ws);
      if (closedByUs.current) return;
      if (handoff) {
        // The old grant ended before its replacement finished: the replacement
        // simply becomes the connection and comes online through the normal path.
        const next = handoff;
        handoff = undefined;
        wsRef.current = next;
        health = handoffHealth;
        handoffHealth = undefined;
        const phase: ConnStatus =
          next.readyState === WebSocket.OPEN ? "authenticating" : "connecting";
        statusRef.current = phase;
        setStatus(phase);
        return;
      }
      statusRef.current = "offline";
      setStatus("offline");
      if (retry) scheduleReconnect();
    };

    /** Force an immediate reconnect (network back / tab visible again). */
    const reconnectNow = (reauthenticate = false): void => {
      if (closedByUs.current) return;
      if (accountSession && accountExpiresAt <= Date.now() + 30_000) accountRenewalRequired = true;
      if (reauthenticate && wsRef.current) retire(wsRef.current, false, "reauthenticate");
      const ws = wsRef.current;
      if (
        !accountRenewalRequired &&
        ws &&
        (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
      ) {
        health?.resume();
        return;
      }
      if (retryTimer) clearTimeout(retryTimer);
      retryRef.current = 0;
      if (ws && ws.readyState !== WebSocket.OPEN) retire(ws, false, "reconnect");
      connect();
    };

    const loadCredential = async (signal: AbortSignal) => {
      try {
        return await loadAccountRelayCredential(signal, {
          renew: accountRenewalRequired,
          expectedAccount: accountSession,
        });
      } catch (error) {
        const recover = remotePlatform().recoverAccountRelay;
        if (!(error instanceof AccountRelaySessionExpired) || !recover || relayRecovered)
          throw error;
        const attempt = transientRecoveries + 1;
        log("account.recover_start", { attempt });
        let result: AccountRelayRecovery;
        try {
          result = normalizeRecovery(await recover(signal, error.removed));
        } catch (cause) {
          result = {
            outcome: "transient",
            reason: cause instanceof Error && cause.name ? cause.name : "error",
          };
        }
        // An interrupted attempt (background, unmount) may recover again later.
        signal.throwIfAborted();
        if (result.outcome === "transient") {
          transientRecoveries = attempt;
          if (attempt < MAX_TRANSIENT_RECOVERIES) {
            log("account.recover_result", { ...result, attempt });
            // Not an ended authorization: the connect loop retries with backoff.
            throw new Error("电脑暂时无法连接，正在恢复连接。", { cause: error });
          }
          result = { outcome: "rejected", reason: `transient_exhausted:${result.reason}` };
        }
        relayRecovered = true;
        log("account.recover_result", { ...result, attempt });
        if (result.outcome !== "recovered") throw error;
        return await loadAccountRelayCredential(signal, { expectedAccount: true });
      }
    };

    const connect = async (): Promise<void> => {
      if (closedByUs.current || bootstrap || handoff) return;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      const attempt = new AbortController();
      bootstrap = attempt;
      const startedAt = Date.now();
      try {
        const credential =
          !remotePlatform().gateway && remotePlatform().accountRelay()
            ? await loadCredential(attempt.signal)
            : undefined;
        if (attempt.signal.aborted || closedByUs.current || bootstrap !== attempt) return;
        setAccountRelayCredential(credential);
        accountSession = !!credential;
        accountExpiresAt = credential?.expiresAt ?? 0;
        accountRenewalRequired = false;
        if (credential) setAccountEntryUrl(credential.accountEntryUrl);
      } catch (error) {
        if (!attempt.signal.aborted && !closedByUs.current && bootstrap === attempt) {
          if (error instanceof AccountRelaySessionExpired) {
            log("account.expired");
            closedByUs.current = true;
            statusRef.current = "offline";
            setStatus("offline");
            setAccessRequired(true);
            setAccountAccessRequired(true);
            // Gateway rejections can omit a navigation URL. Retain the entry
            // already validated on this account connection instead of guessing
            // an origin or losing the control-side verification handoff.
            if (error.accountEntryUrl) setAccountEntryUrl(error.accountEntryUrl);
            stopSocket.current?.();
          } else scheduleReconnect();
        }
        return;
      } finally {
        if (bootstrap === attempt) bootstrap = undefined;
        if (attempt.signal.aborted && !closedByUs.current && !connectionPageHidden())
          scheduleReconnect();
      }
      // A proactive renewal keeps the authenticated socket in charge until its
      // replacement authenticates; only then is the old one closed.
      const previous = wsRef.current;
      const replacing =
        !!previous && previous.readyState === WebSocket.OPEN && statusRef.current === "online";
      if (previous && !replacing) retire(previous, false, "replaced");
      const dialedAt = Date.now();
      let ws: WebSocket;
      try {
        const url = hostWebSocketUrl();
        ws = remotePlatform().openWebSocket?.(url) ?? new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      let pairingFallback: { token: string; name: string; secretHash: string } | undefined;
      const clearPairingUrl = () => remotePlatform().clearPairingToken();
      const live = () => wsRef.current === ws || handoff === ws;
      const socketHealth = new ConnectionLiveness(
        () => ws.send(JSON.stringify({ type: "ping" })),
        () => retire(ws, true, "liveness"),
        connectionPageHidden(),
        LIVENESS,
      );
      if (replacing) {
        log("socket.handoff_start", { generation: connectionGenerationRef.current });
        handoff = ws;
        handoffHealth = socketHealth;
      } else {
        wsRef.current = ws;
        health = socketHealth;
        statusRef.current = "connecting";
        setStatus("connecting");
      }

      ws.onopen = () => {
        if (!live() || closedByUs.current) return;
        const primary = wsRef.current === ws;
        socketHealth.authenticating();
        if (remotePlatform().gateway) {
          statusRef.current = "authenticating";
          setStatus("authenticating");
          return;
        }
        const pairingToken = remotePlatform().readPairingToken();
        const { deviceId, secretHash: secret } = remoteDeviceCredential();
        const name = deviceStore.getOrCreateName();
        setDeviceName(name);
        pairingFallback =
          pairingToken && !accountSession && primary
            ? { token: pairingToken, name, secretHash: secret }
            : undefined;
        if (deviceId) {
          // Bookmarked one-use links must not displace an already trusted browser.
          if (primary) {
            statusRef.current = "authenticating";
            setStatus("authenticating");
          }
          ws.send(
            JSON.stringify({
              type: "auth.device",
              ...(remotePlatform().nativeGatewayVersion && { gatewayVersion: 1 }),
              sessionRooms: 1,
              deviceId,
              secretHash: secret,
            }),
          );
        } else if (pairingFallback) {
          statusRef.current = "authenticating";
          setStatus("authenticating");
          const grant = pairingFallback;
          pairingFallback = undefined;
          ws.send(
            JSON.stringify({
              type: "pair.complete",
              ...(remotePlatform().nativeGatewayVersion && { gatewayVersion: 1 }),
              ...grant,
            }),
          );
        } else if (!primary) {
          retire(ws, true, "handoff_without_credential");
        } else {
          socketHealth.stop();
          statusRef.current = "unpaired";
          setStatus("unpaired");
        }
      };

      ws.onmessage = (e) => {
        if (!live() || closedByUs.current) return;
        // Any frame — a probe answer, stream output, an approval — proves the
        // transport is alive and postpones the next read-only probe.
        socketHealth.activity();
        let msg: unknown;
        try {
          msg = JSON.parse(String(e.data));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
        const obj = msg as Record<string, unknown>;
        // A replacement stays silent until it is authenticated and promoted.
        if (
          handoff === ws &&
          obj.type !== "auth.ok" &&
          obj.type !== "auth.failed" &&
          obj.type !== "pair.failed"
        )
          return;
        // Auth/pair lifecycle is handled here so the hook owns the state machine.
        if (obj.type === "pair.ok") {
          const device = obj.device as { id: string; name: string };
          deviceStore.setId(device.id);
          setDeviceName(device.name);
          // Re-auth with the freshly-minted device id, then clean the URL.
          const secret = deviceStore.getOrCreateSecret(() => generateSecret());
          ws.send(
            JSON.stringify({
              type: "auth.device",
              ...(remotePlatform().nativeGatewayVersion && { gatewayVersion: 1 }),
              sessionRooms: 1,
              deviceId: device.id,
              secretHash: secret,
            }),
          );
          clearPairingUrl();
          return;
        }
        if (obj.type === "auth.ok") {
          let reason: ResyncReason = "online";
          if (handoff === ws) {
            // Promote the replacement, then close the old socket quietly: the
            // status never leaves online and no reconnect is scheduled.
            const old = wsRef.current;
            handoff = undefined;
            handoffHealth = undefined;
            health?.stop();
            health = socketHealth;
            wsRef.current = ws;
            if (old) {
              log("socket.retire", {
                reason: "handoff_complete",
                generation: connectionGenerationRef.current,
              });
              detach(old);
            }
            reason = "handoff";
          }
          // Not on open: a computer that cannot tell yet whether it trusts us closes right after.
          retryRef.current = 0;
          relayRecovered = false;
          transientRecoveries = 0;
          const host = (msg as Extract<MobileServerEvent, { type: "auth.ok" }>).host;
          setHostIdentity(
            host &&
              typeof host.name === "string" &&
              host.name.length <= 255 &&
              typeof host.environmentId === "string" &&
              /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(host.environmentId)
              ? host
              : undefined,
          );
          pairingFallback = undefined;
          clearPairingUrl();
          socketHealth.connected();
          const device = obj.device as { name?: string } | undefined;
          if (device?.name) setDeviceName(device.name);
          statusRef.current = "online";
          setStatus("online");
          rooms.connect(obj.sessionRooms === 1);
          connectionGenerationRef.current += 1;
          setConnectionGeneration(connectionGenerationRef.current);
          log("socket.online", {
            generation: connectionGenerationRef.current,
            handoff: reason === "handoff",
            credentialMs: Math.max(0, dialedAt - startedAt),
            socketAuthMs: Math.max(0, Date.now() - dialedAt),
          });
          if (refreshTimer) clearTimeout(refreshTimer);
          if (accountSession) {
            refreshTimer = setTimeout(
              () => {
                if (closedByUs.current || connectionPageHidden()) return;
                accountRenewalRequired = true;
                connect();
              },
              Math.max(1000, accountExpiresAt - Date.now() - RENEW_LEAD_MS),
            );
          }
          handlersRef.current.onServerEvent?.(
            msg as MobileServerEvent,
            connectionGenerationRef.current,
          );
          handlersRef.current.onResyncNeeded?.(reason);
          return;
        }
        if (obj.type === "auth.failed" || obj.type === "pair.failed") {
          if (accountSession || handoff === ws) {
            accountRenewalRequired = accountSession;
            retire(ws, true, obj.type);
            return;
          }
          if (obj.type === "auth.failed" && !saysDeleted(obj)) {
            retire(ws, true, obj.type);
            return;
          }
          if (obj.type === "auth.failed" && pairingFallback) {
            // Try the QR once after stale authentication. A revoked device must
            // first be removed from the desktop device list to pair again.
            deviceStore.clearId();
            const grant = pairingFallback;
            pairingFallback = undefined;
            ws.send(
              JSON.stringify({
                type: "pair.complete",
                ...(remotePlatform().nativeGatewayVersion && { gatewayVersion: 1 }),
                ...grant,
              }),
            );
            return;
          }
          closedByUs.current = true;
          if (obj.type === "auth.failed" && !accountSession) deviceStore.clearId();
          statusRef.current = "unpaired";
          setStatus("unpaired");
          handlersRef.current.onServerEvent?.(
            msg as MobileServerEvent,
            connectionGenerationRef.current,
          );
          retire(ws, false, obj.type);
          stopSocket.current?.();
          return;
        }
        // Typed server events carry a string `type`; raw worker lines carry a
        // `method` (agent/streamEvent, agent/approvalRequest, …). Route both.
        if (typeof obj.type === "string") {
          if (wsRef.current !== ws || statusRef.current !== "online") return;
          const event = rooms.receive(msg);
          if (!event) return;
          handlersRef.current.onServerEvent?.(event, connectionGenerationRef.current);
        }
        if (typeof obj.method === "string") {
          handlersRef.current.onRawLine?.(msg);
        }
      };

      ws.onclose = (event) => {
        if (!live()) return;
        const code = event?.code ?? 0;
        const reason = `close:${code}`;
        if (handoff === ws) {
          if (accountSession && [4401, 4403, 4407].includes(code)) accountRenewalRequired = true;
          retire(ws, true, reason);
          return;
        }
        if (code === 4406) {
          closedByUs.current = true;
          statusRef.current = "offline";
          setStatus("offline");
          setAccessRequired(true);
          setAccountAccessRequired(true);
          setGatewayReason("client_upgrade_required");
        } else if (accountSession && [4401, 4403, 4407].includes(code)) {
          // A short Host grant expiring is not a revoked account authorization.
          // Only the cookie-only resume endpoint can make that distinction.
          accountRenewalRequired = true;
        } else if (code === 4407) {
          closedByUs.current = true;
          statusRef.current = "offline";
          setStatus("offline");
          setAccessRequired(true);
          if (remotePlatform().gateway) setGatewayReason(event.reason);
          setAccountAccessRequired(accountSession || !!remotePlatform().gateway);
        } else if (code === 4401 || code === 4403) {
          closedByUs.current = true;
          if (!accountSession) deviceStore.clearId();
          statusRef.current = "unpaired";
          setStatus("unpaired");
        }
        retire(ws, true, reason);
        if (closedByUs.current) stopSocket.current?.();
      };

      ws.onerror = () => {
        retire(ws, true, "error");
      };
    };

    // Reconnect proactively when the OS reports the network is back or the tab
    // becomes visible again (phones suspend the socket in the background — the
    // close event often doesn't fire until the user returns).
    const resyncOrReconnect = (reason: ResyncReason): void => {
      if (closedByUs.current || connectionPageHidden()) return;
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (away > BACKGROUND_RECONNECT_MS) {
        // After a real background stay the socket is likely dead even if it
        // still reports OPEN; reconnect now instead of waiting out a probe.
        log("socket.foreground_reconnect", { awayMs: away });
        if (handoff) abandonHandoff(handoff, "background", false);
        if (wsRef.current) retire(wsRef.current, false, "background");
        reconnectNow();
        return;
      }
      const ws = wsRef.current;
      handoffHealth?.resume();
      if (
        !accountRenewalRequired &&
        (!accountSession || accountExpiresAt > Date.now() + 30_000) &&
        ws &&
        ws.readyState === WebSocket.OPEN &&
        statusRef.current === "online"
      ) {
        health?.resume();
        handlersRef.current.onResyncNeeded?.(reason);
        return;
      }
      reconnectNow();
    };
    reconnectRef.current = reconnectNow;
    const unsubscribeLifecycle = remotePlatform().subscribeLifecycle({
      online: () => resyncOrReconnect("online"),
      focus: () => resyncOrReconnect("focus"),
      pageshow: () => resyncOrReconnect("pageshow"),
      visible: () => resyncOrReconnect("visible"),
      hidden: () => {
        if (!hiddenAt) hiddenAt = Date.now();
        health?.pause();
        handoffHealth?.pause();
        bootstrap?.abort();
        if (retryTimer) clearTimeout(retryTimer);
      },
    });

    connect();
    const stop = () => {
      closedByUs.current = true;
      bootstrap?.abort();
      if (retryTimer) clearTimeout(retryTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
      health?.stop();
      health = undefined;
      unsubscribeLifecycle();
      if (handoff) abandonHandoff(handoff, "stopped", false);
      const ws = wsRef.current;
      if (ws) retire(ws, false, "stopped");
    };
    stopSocket.current = stop;
    return () => {
      stop();
      logoutGeneration.current += 1;
      setAccountRelayCredential(undefined);
      if (stopSocket.current === stop) stopSocket.current = undefined;
      if (reconnectRef.current === reconnectNow) reconnectRef.current = undefined;
    };
  }, [rooms]);

  const reauthenticate = useCallback(() => reconnectRef.current?.(true), []);
  const reconnectNow = useCallback(() => reconnectRef.current?.(), []);

  return {
    status,
    accessRequired,
    accountAccessRequired,
    gatewayReason,
    accountEntryUrl,
    logoutError,
    deviceName,
    hostIdentity,
    connectionGeneration,
    send,
    logout,
    reconnectNow,
    reauthenticate,
  };
}
