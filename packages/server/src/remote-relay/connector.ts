import type { ConnectionOptions } from "node:tls";
import { randomBytes } from "node:crypto";
import { GatewayChannels } from "./gateway-channels.js";
import { WebSocket } from "ws";
import { openRelayStream, type RelayLocalStream } from "./local-stream.js";
import {
  isRelayHostId,
  isRelayOrigin,
  isRelayToken,
  parseRelayControlMessage,
  RELAY_CONNECT_PATH,
  RELAY_CONTINUITY_HEADER,
  RELAY_CONTROL_MAX_BYTES,
  RELAY_FEATURE_PAIRING,
  RELAY_FEATURES_HEADER,
  RELAY_MAX_STREAMS,
  RELAY_PING_INTERVAL_MS,
  RELAY_PONG_TIMEOUT_MS,
  RELAY_SETUP_TIMEOUT_MS,
} from "./protocol.js";

export type DeviceRelayState = "connecting" | "ready" | "disconnected" | "unauthorized" | "closed";
/** Issued by RemoteHostManager.relayTarget(), bound to one running relay Host. */
export interface RelayLocalTarget {
  readonly port: number;
  readonly signal: AbortSignal;
  setPublicBaseUrl(origin: string): void | Promise<void>;
}

export interface DeviceRelayConnectorOptions {
  /** Directory HTTPS origin, never a relay-selected destination. */
  relayOrigin: string;
  hostId: string;
  publicOrigin: string;
  credential?: string;
  /** Opt-in account gateway bound to this installation. */
  gateway?: {
    accountId: string;
    environmentId: string;
    directory?: string;
    confirm?: (deviceName: string, deviceId: string, passcode?: string) => Promise<boolean>;
  };
  /** On a rejected control handshake, rotate only if this is still the cached credential. */
  getCredential?: (signal: AbortSignal, rejected?: string) => Promise<string>;
  /**
   * Account mode only: the owner's saved continuity proof. Reusing it after an
   * app restart keeps phones bound to this computer; omitted, each start mints one.
   */
  continuity?: string;
  /** Target is always 127.0.0.1; stopping its Host revokes this capability. */
  localHost: RelayLocalTarget;
  /** Additional trusted CA for private installations; TLS verification stays enabled. */
  ca?: ConnectionOptions["ca"];
  /** Stop on a refusal. A denied handshake alone does not revoke a rotating grant. */
  onState?: (state: DeviceRelayState, leaseId?: string, refusal?: "unconfirmed") => void;
  /**
   * Opt-in: lets the directory mint a one-time phone pairing token for its
   * owner. Omitted, the feature is neither advertised nor accepted.
   */
  issuePairing?: () =>
    | { token: string; expiresAt: number }
    | Promise<{ token: string; expiresAt: number }>;
}
export interface DeviceRelayConnector {
  /** Idempotent while running. Callers must await close before restarting. */
  start(): void;
  /** Fences callbacks immediately, then waits for control/TCP/data connections to close. */
  close(): Promise<void>;
}

export function createDeviceRelayConnector(
  options: DeviceRelayConnectorOptions,
): DeviceRelayConnector {
  if (
    (options.gateway &&
      (!options.getCredential ||
        !isRelayHostId(options.gateway.accountId) ||
        !isRelayHostId(options.gateway.environmentId))) ||
    !isRelayOrigin(options.relayOrigin) ||
    !isRelayOrigin(options.publicOrigin) ||
    !isRelayHostId(options.hostId) ||
    (!options.getCredential && !isRelayToken(options.credential)) ||
    (options.getCredential !== undefined && typeof options.getCredential !== "function") ||
    (options.continuity !== undefined &&
      (!options.getCredential || !isRelayToken(options.continuity))) ||
    (options.issuePairing !== undefined && typeof options.issuePairing !== "function") ||
    !options.localHost ||
    !Number.isInteger(options.localHost.port) ||
    options.localHost.port < 1 ||
    options.localHost.port > 65535
  ) {
    throw new Error("Invalid device relay configuration");
  }
  // Do not let a caller's later object mutation change authenticated endpoints.
  const config = {
    ...options,
    gateway: options.gateway && { ...options.gateway },
    localHost: {
      port: options.localHost.port,
      signal: options.localHost.signal,
      setPublicBaseUrl: options.localHost.setPublicBaseUrl.bind(options.localHost),
    },
  };
  // Only the main-owned account credential path opts into resumable authority.
  // Keep this proof across control retries/credential rotation and never send it
  // on data streams. Only the owner's encrypted registration may persist it.
  let continuity: string | undefined;
  let generation = 0;
  let running = false;
  let closing: Promise<void> | undefined;
  let control: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let credentialAttempt: AbortController | undefined;
  let rejectedCredential: string | undefined;
  const pending = new Set<Promise<void>>();
  const streams = new Set<RelayLocalStream>();
  const state = (value: DeviceRelayState, leaseId?: string, refusal?: "unconfirmed") => {
    try {
      config.onState?.(value, leaseId, refusal);
    } catch {
      /* Observers cannot retain live transports. */
    }
  };
  const track = (done: Promise<void>) => {
    pending.add(done);
    void done.finally(() => pending.delete(done)).catch(() => {});
  };
  const retry = (attempt: number) => {
    if (!running || generation !== attempt || config.localHost.signal.aborted) return;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(failures++, 6));
    reconnect = setTimeout(() => track(connect(attempt)), delay * (0.75 + Math.random() * 0.5));
  };
  const connect = async (attempt: number) => {
    if (!running || generation !== attempt || config.localHost.signal.aborted) return;
    state("connecting");
    if (!running || generation !== attempt || config.localHost.signal.aborted) return;
    const acquisition = new AbortController();
    credentialAttempt?.abort();
    credentialAttempt = acquisition;
    let credential: string;
    try {
      credential = config.getCredential
        ? await new Promise<string>((resolve, reject) => {
            const abort = () => reject(new Error("Relay credential acquisition cancelled"));
            acquisition.signal.addEventListener("abort", abort, { once: true });
            Promise.resolve()
              .then(() => config.getCredential!(acquisition.signal, rejectedCredential))
              .then(resolve, reject)
              .finally(() => acquisition.signal.removeEventListener("abort", abort))
              .catch(() => {});
          })
        : config.credential!;
      if (!isRelayToken(credential)) throw new Error("Invalid relay credential");
    } catch (error) {
      if (!running || generation !== attempt || acquisition.signal.aborted) return;
      const { status, code } = (error ?? {}) as { status?: number; code?: string };
      if (status === 401 || status === 403) {
        running = false;
        const revoked =
          code === "device_revoked" ||
          (status === 401 && (code === "invalid_refresh_token" || code === "refresh_token_reused"));
        state("unauthorized", undefined, revoked ? undefined : "unconfirmed");
      } else {
        state("disconnected");
        retry(attempt);
      }
      return;
    }
    if (
      !running ||
      generation !== attempt ||
      acquisition.signal.aborted ||
      config.localHost.signal.aborted
    )
      return;
    const url = new URL(
      config.gateway ? "/api/v1/gateway/computer" : RELAY_CONNECT_PATH,
      config.relayOrigin,
    );
    url.protocol = "wss:";
    const ws = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${credential}`,
        ...(continuity ? { [RELAY_CONTINUITY_HEADER]: continuity } : {}),
        ...(config.issuePairing ? { [RELAY_FEATURES_HEADER]: RELAY_FEATURE_PAIRING } : {}),
      },
      ca: config.ca,
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: config.gateway ? 65536 : RELAY_CONTROL_MAX_BYTES,
      handshakeTimeout: RELAY_SETUP_TIMEOUT_MS,
    });
    const channels = config.gateway ? new GatewayChannels(config, ws) : undefined;
    if (channels)
      ws.once("open", () =>
        ws.send(
          JSON.stringify({
            type: "hello",
            versions: [1],
            localConfirm: !!config.gateway?.confirm,
            persistent: !!config.gateway?.directory,
          }),
        ),
      );
    control = ws;
    const current = () =>
      running && generation === attempt && control === ws && !config.localHost.signal.aborted;
    let leaseId: string | undefined;
    let welcoming = false;
    let lastPong = Date.now();
    const owned = new Map<string, RelayLocalStream>();
    const deadline = setTimeout(() => ws.terminate(), RELAY_SETUP_TIMEOUT_MS);
    const heartbeat = setInterval(() => {
      if (!current() || Date.now() - lastPong >= RELAY_PONG_TIMEOUT_MS) return ws.terminate();
      if (ws.readyState === ws.OPEN) ws.ping();
    }, RELAY_PING_INTERVAL_MS);
    track(
      new Promise<void>((resolve) =>
        ws.once("close", () => {
          channels?.close();
          clearTimeout(deadline);
          clearInterval(heartbeat);
          for (const stream of owned.values()) stream.close();
          if (current()) {
            control = undefined;
            state("disconnected");
            if (!running || generation !== attempt || control || config.localHost.signal.aborted)
              return resolve();
            retry(attempt);
          }
          resolve();
        }),
      ),
    );
    ws.on("error", () => {
      /* close owns cleanup/retry; never log credentials or request data. */
    });
    ws.on("unexpected-response", (_request, response) => {
      if (current() && (response.statusCode === 401 || response.statusCode === 403)) {
        // Sleep can outlast the bearer between acquisition and TLS upgrade.
        // Retry once per ready connection, using the normal close/backoff path.
        if (config.getCredential && response.statusCode === 401 && !rejectedCredential) {
          rejectedCredential = credential;
        } else {
          running = false;
          state("unauthorized", undefined, config.getCredential ? "unconfirmed" : undefined);
        }
      }
      response.destroy();
      ws.terminate();
    });
    ws.on("pong", () => {
      if (current()) lastPong = Date.now();
    });
    ws.on("message", async (data, binary) => {
      if (!current()) return ws.terminate();
      let message: ReturnType<typeof parseRelayControlMessage>;
      try {
        if (
          binary ||
          Buffer.byteLength(data.toString()) > (channels ? 65536 : RELAY_CONTROL_MAX_BYTES)
        )
          throw new Error("Invalid control frame");
        const frame = JSON.parse(data.toString());
        if (channels && (frame?.channelId !== undefined || frame?.type === "event")) {
          if (!leaseId) throw Error("Not ready");
          return channels.receive(frame);
        }
        if (channels && frame?.type === "welcome") channels.welcome(frame);
        message = parseRelayControlMessage(frame);
      } catch {
        ws.terminate();
        return;
      }
      if (!message) return ws.terminate();
      if (message.type === "welcome" && !leaseId && !welcoming) {
        if (message.hostId !== config.hostId || message.publicOrigin !== config.publicOrigin)
          return ws.terminate();
        try {
          welcoming = true;
          await config.localHost.setPublicBaseUrl(message.publicOrigin);
        } catch {
          ws.terminate();
          return;
        }
        if (!current()) return ws.terminate();
        leaseId = message.leaseId;
        clearTimeout(deadline);
        if (channels) channels.ready();
        else ws.send(JSON.stringify({ type: "ready", v: 1, leaseId }));
        failures = 0;
        rejectedCredential = undefined;
        state("ready", leaseId);
        return;
      }
      if (message.type === "pair") {
        if (!config.issuePairing || !leaseId || message.leaseId !== leaseId) return ws.terminate();
        let reply: object = {
          type: "pair-failed",
          v: 1,
          leaseId,
          requestId: message.requestId,
        };
        try {
          const issued = await config.issuePairing();
          if (
            isRelayToken(issued?.token) &&
            Number.isSafeInteger(issued.expiresAt) &&
            issued.expiresAt > Date.now()
          )
            reply = { ...reply, type: "paired", token: issued.token, expiresAt: issued.expiresAt };
        } catch {
          /* Refused or unavailable: the directory reports failure to its owner. */
        }
        if (current() && ws.readyState === ws.OPEN) ws.send(JSON.stringify(reply));
        return;
      }
      if (
        message.type !== "open" ||
        !leaseId ||
        message.leaseId !== leaseId ||
        owned.has(message.streamId)
      )
        return ws.terminate();
      const failed = () => {
        if (current() && ws.readyState === ws.OPEN)
          ws.send(JSON.stringify({ type: "failed", v: 1, leaseId, streamId: message.streamId }));
      };
      if (streams.size >= RELAY_MAX_STREAMS) return failed();
      // The control binding can outlive its access token. Independent data
      // sockets still need a fresh credential for the same computer.
      let streamCredential = credential;
      if (channels && config.getCredential) {
        try {
          streamCredential = await config.getCredential(acquisition.signal);
        } catch {
          return failed();
        }
        if (!current()) return;
        if (
          !isRelayToken(streamCredential) ||
          owned.has(message.streamId) ||
          streams.size >= RELAY_MAX_STREAMS
        )
          return failed();
      }
      const stream = openRelayStream({ ...config, credential: streamCredential }, message, failed);
      owned.set(message.streamId, stream);
      streams.add(stream);
      const done = stream.done.then(() => {
        owned.delete(message.streamId);
        streams.delete(stream);
      });
      track(done);
    });
  };
  const connector: DeviceRelayConnector = {
    start() {
      config.localHost.signal.throwIfAborted();
      if (running) return;
      if (closing) throw new Error("Device relay connector is closing");
      continuity = config.getCredential
        ? (config.continuity ?? randomBytes(32).toString("base64url"))
        : undefined;
      config.localHost.signal.addEventListener("abort", revoke, { once: true });
      running = true;
      rejectedCredential = undefined;
      failures = 0;
      const acquisition = connect(++generation);
      track(acquisition);
    },
    close() {
      if (closing) return closing;
      running = false;
      continuity = undefined;
      rejectedCredential = undefined;
      config.localHost.signal.removeEventListener("abort", revoke);
      generation++;
      credentialAttempt?.abort();
      credentialAttempt = undefined;
      clearTimeout(reconnect);
      reconnect = undefined;
      control?.terminate();
      control = undefined;
      for (const stream of streams) stream.close();
      closing = Promise.all([...pending])
        .then(() => {
          state("closed");
        })
        .finally(() => {
          closing = undefined;
        });
      return closing;
    },
  };
  function revoke() {
    void connector.close();
  }
  return connector;
}
