import { phoneText } from "./phone-messages";
import type {
  AccountRelayBootstrapCredential,
  AccountRelayBootstrapResult,
} from "@codeshell/web/lib/accountRelayBootstrap";

const HOST_SESSION = "/api/v1/relay/session/native";
const RELAY_SESSION = "/__relay/session/native";
const OPAQUE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MAX_GRANT_AGE = 10 * 60_000;

interface NativeCredential extends AccountRelayBootstrapCredential {
  hostAccessToken: string;
}

interface RelayStorage {
  read(): Promise<string | null>;
  save(token: string): Promise<void>;
  clear(): Promise<void>;
}

type NativeWebSocket = new (
  url: string,
  protocols: string[],
  options: { headers: Record<string, string> },
) => WebSocket;

function opaque(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_TOKEN.test(value);
}

function validExpiration(value: unknown, now: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > now &&
    value <= now + MAX_GRANT_AGE + 30_000
  );
}

async function post(
  origin: string,
  path: string,
  body: object,
  auth: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const request = new AbortController();
  const abort = () => request.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, 12_000);
  try {
    const response = await fetch(origin + path, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify(body),
      signal: request.signal,
    });
    const value: unknown = await response.json().catch(() => null);
    if (request.signal.aborted) throw new Error("Account relay request aborted");
    return {
      status: response.status,
      data: value && typeof value === "object" ? (value as Record<string, unknown>) : {},
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(timeout);
  }
}

export class NativeAccountRelay {
  private token?: string;
  private credential?: NativeCredential;

  constructor(
    private readonly origin: string,
    private readonly storage: RelayStorage,
  ) {}

  async initialize(ticket?: string): Promise<void> {
    const saved = await this.storage.read();
    if (!ticket) {
      if (!opaque(saved)) throw new Error(phoneText("relayAccessExpired"));
      this.token = saved;
      return;
    }

    // Passkey tickets are one-use and bound to the selected computer.
    let issuedToken: string | undefined;
    try {
      const { status, data } = await post(this.origin, "/__relay/claim/native", {
        ticket,
        delivery: "token",
      });
      if (status !== 200 || !opaque(data.relayAccessToken) || data.next !== "/mobile")
        throw new Error("Invalid native claim");
      issuedToken = data.relayAccessToken;
      const credential = await this.exchange(data, issuedToken);
      if (!credential || credential === "removed") throw new Error("Invalid native exchange");
      await this.storage.save(issuedToken);
      this.token = issuedToken;
      this.credential = credential;
    } catch {
      if (issuedToken) void this.revokeOuter(issuedToken).catch(() => {});
      throw new Error(phoneText("relayComputerOffline"));
    }
    if (opaque(saved) && saved !== issuedToken) void this.revokeOuter(saved).catch(() => {});
  }

  private async exchange(
    handoff: Record<string, unknown>,
    token: string,
    signal?: AbortSignal,
  ): Promise<NativeCredential | "removed" | undefined> {
    const now = Date.now();
    if (!opaque(handoff.handoff) || !validExpiration(handoff.expiresAt, now)) return;
    const { status, data } = await post(
      this.origin,
      HOST_SESSION,
      { handoff: handoff.handoff },
      { "x-codeshell-relay-access": token },
      signal,
    );
    if (data.authorizationRemoved === true) return "removed";
    if (
      status !== 200 ||
      !opaque(data.hostAccessToken) ||
      !opaque(data.secretHash) ||
      typeof data.deviceId !== "string" ||
      !data.deviceId ||
      data.deviceId.length > 512 ||
      !validExpiration(data.expiresAt, Date.now())
    )
      return;
    return {
      hostAccessToken: data.hostAccessToken,
      deviceId: data.deviceId,
      secretHash: data.secretHash,
      expiresAt: Math.min(handoff.expiresAt, data.expiresAt, now + MAX_GRANT_AGE),
    };
  }

  async load(signal: AbortSignal, renew: boolean): Promise<AccountRelayBootstrapResult> {
    const token = this.token;
    if (!token) return { kind: "expired" };
    const known = this.credential;
    if (known && known.expiresAt > Date.now() + 30_000 && !renew) {
      // A restarted computer no longer knows it. Ask the computer itself first: while it is
      // offline, another grant from the relay would not help.
      const { status } = await this.fetch("/health", {
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      });
      if (status >= 500 || signal.aborted || this.token !== token) return { kind: "retry" };
      if (status !== 401) return { kind: "ready", credential: known };
    }
    const { status, data } = await post(
      this.origin,
      RELAY_SESSION + "/resume",
      {},
      { "x-codeshell-relay-access": token },
      signal,
    );
    if (signal.aborted || this.token !== token) return { kind: "retry" };
    if (status === 401 && data.error === "invalid_relay_authorization") {
      this.token = undefined;
      this.credential = undefined;
      await this.storage.clear();
      return { kind: "expired" };
    }
    if (status !== 200) return { kind: "retry" };
    const credential = await this.exchange(data, token, signal);
    if (!credential || signal.aborted || this.token !== token) return { kind: "retry" };
    if (credential === "removed") {
      // The token stays: signing out still has to end it at the relay.
      this.credential = undefined;
      return { kind: "expired", removed: true };
    }
    this.credential = credential;
    return { kind: "ready", credential };
  }

  private headers(): Record<string, string> {
    if (!this.token || !this.credential) throw new Error("Account relay session is unavailable");
    return {
      "x-codeshell-relay-access": this.token,
      "x-codeshell-host-access": this.credential.hostAccessToken,
    };
  }

  fetch: typeof fetch = (input, init) => {
    const requestUrl = new URL(
      typeof input === "string" || input instanceof URL ? input : input.url,
      this.origin,
    );
    if (requestUrl.origin !== this.origin)
      return Promise.reject(new Error("Account relay request must target the selected computer"));
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    for (const [key, value] of Object.entries(this.headers())) headers.set(key, value);
    return fetch(typeof input === "string" ? requestUrl.href : input, {
      ...init,
      headers,
      credentials: "omit",
      redirect: "error",
    });
  };

  openWebSocket(url: string): WebSocket {
    if (url !== this.origin.replace(/^https:/, "wss:") + "/ws")
      throw new Error("Account relay socket must target the selected computer");
    return new (globalThis.WebSocket as unknown as NativeWebSocket)(url, [], {
      headers: this.headers(),
    });
  }

  private async revokeOuter(token: string): Promise<void> {
    const { status, data } = await post(
      this.origin,
      RELAY_SESSION + "/logout",
      {},
      { "x-codeshell-relay-access": token },
    );
    if (status !== 200 || data.ok !== true) throw new Error(phoneText("relaySignOutUnconfirmed"));
  }

  async logout(): Promise<void> {
    const token = this.token;
    const credential = this.credential;
    this.token = undefined;
    this.credential = undefined;
    try {
      await this.storage.clear();
    } finally {
      if (token) await this.revokeSession(token, credential);
    }
  }

  private async revokeSession(token: string, credential?: NativeCredential): Promise<void> {
    // Attempt both revocations while the outer grant can still reach the Host.
    try {
      if (credential)
        await post(
          this.origin,
          HOST_SESSION + "/logout",
          {},
          {
            "x-codeshell-relay-access": token,
            "x-codeshell-host-access": credential.hostAccessToken,
          },
        );
    } finally {
      await this.revokeOuter(token);
    }
  }
}
