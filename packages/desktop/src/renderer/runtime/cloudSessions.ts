import {
  SessionClient,
  type Hello,
  type Receiver,
  type SessionTransport,
} from "@cjhyy/code-shell-session-client";
import {
  cloudResult,
  type CloudEnvironmentApi,
  type CloudEnvironmentBridge,
  type CloudEnvironmentEvent,
} from "../../shared/cloud-environment";

/** The preload's calls with their failure details restored on this side of the bridge. */
export function cloudEnvironment(bridge: CloudEnvironmentBridge): CloudEnvironmentApi {
  return {
    ...bridge,
    connect: async (input) => cloudResult(await bridge.connect(input)),
    request: async (input) => cloudResult(await bridge.request(input)),
  };
}

/** Notices of the Hub's session protocol, as forwarded by Main. */
export function isCloudSessionNotice(method: string): boolean {
  return method.startsWith("session-v2/") || method === "host/streamResync";
}

/**
 * The Hub's v3 session protocol over one cloud connection. Every physical
 * socket (Main's `link`) is a separate transport: a reconnect first reports
 * `disconnected` to the client and then binds and negotiates a new one.
 */
export class CloudSessions {
  readonly client = new SessionClient({
    profile: "desktop",
    clock: {
      schedule(ms, callback) {
        const timer = setTimeout(callback, ms);
        return () => clearTimeout(timer);
      },
    },
  });
  private bound?: { connectionId: string; link: number; receiver?: Receiver };

  constructor(
    private api: Pick<CloudEnvironmentApi, "request">,
    /** One access domain per binding: snapshots never cross environments or projects. */
    private access: string,
  ) {}

  /** Bind the socket Main reports as connected. Idempotent for the same socket. */
  bind(connectionId: string, link: number): Promise<Hello> | undefined {
    if (this.bound?.connectionId === connectionId && this.bound.link === link) return;
    this.lost();
    const bound: NonNullable<CloudSessions["bound"]> = { connectionId, link };
    this.bound = bound;
    const api = this.api;
    const transport: SessionTransport = {
      listen: (receiver) => {
        bound.receiver = receiver;
        return () => {
          if (bound.receiver === receiver) bound.receiver = undefined;
        };
      },
      async request(method, params) {
        // Errors keep their JSON-RPC `code` and the Hub's `delivery`. Main also
        // knows when it never wrote the request to the socket.
        try {
          return (await api.request({
            connectionId,
            method,
            params: params as Record<string, unknown>,
            link,
          })) as never;
        } catch (cause) {
          if (cause instanceof Error && "kind" in cause && cause.kind === "not-sent")
            throw Object.assign(cause, { delivery: "not_sent" });
          throw cause;
        }
      },
    };
    const hello = this.client.connect(transport, this.access);
    void hello.catch(() => {});
    return hello;
  }

  /** The bound socket closed: its reads, subscriptions and hello are void. */
  lost(): void {
    const bound = this.bound;
    this.bound = undefined;
    bound?.receiver?.disconnected();
  }

  /** Only notices from the bound socket reach the client. */
  notice(event: CloudEnvironmentEvent): void {
    const bound = this.bound;
    if (!bound || event.connectionId !== bound.connectionId || event.link !== bound.link) return;
    bound.receiver?.notice({ method: event.method, params: event.params } as Parameters<
      Receiver["notice"]
    >[0]);
  }

  dispose(): void {
    this.bound = undefined;
    this.client.dispose();
  }
}
