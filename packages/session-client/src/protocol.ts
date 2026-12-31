import type {
  sessionOperationUnsupported,
  SessionV3Method,
  SessionV3Params,
  SessionV3Result,
  SessionV3Notification,
  SessionV3NotificationName,
} from "@cjhyy/code-shell-core/session-v2";

export type Notice = {
  [M in SessionV3NotificationName]: { method: M; params: SessionV3Notification<M>; epoch?: string };
}[SessionV3NotificationName];
export type Receiver = {
  notice(
    event:
      | Notice
      | { method: "host/streamResync"; params: { sessionIds: string[] } }
      | { method: "session-v2/accessRevoked"; params: { sessionId?: string } },
  ): void;
  disconnected(): void;
  unbound(): void;
  foreground(active: boolean): void;
};
/** One transport instance denotes one physical connection, including during teardown. */
export interface SessionTransport {
  request<M extends SessionV3Method>(
    method: M,
    params: SessionV3Params<M>,
  ): Promise<SessionV3Result<M>>;
  listen(receiver: Receiver): () => void;
  /** Retire this view's reads, including pending watch offers. Commands
   * and receipt lookups belong to the connection, not the view. */
  retireSession?(sessionId: string): void;
}
export interface ClientOptions {
  profile: "desktop" | "mobile" | "hub";
  clock: { now?(): number; schedule(ms: number, callback: () => void): () => void };
  historyBytes?: number;
  historyTurns?: number;
}
export type Hello = SessionV3Result<"initialize">;
export type Opened = SessionV3Result<"session-v2/sessions/open">;
export type Delta = Exclude<SessionV3Result<"session-v2/sessions/changes">, { reset: true }>;
export type Status = SessionV3Notification<"session-v2/session/status">["status"];
export type Removal = Delta["removed"][number];
export type Method = Exclude<SessionV3Method, "initialize">;
export type Options<M extends Method> = Omit<SessionV3Params<M>, "hostId" | "sessionId">;
export function code(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}
// The SDK has no runtime dependency on Core's schema bundle.
const unsupported: typeof sessionOperationUnsupported = -32024;
export function isSessionOperationUnsupported(error: unknown) {
  return code(error) === unsupported;
}
export function check(valid: unknown, message = "Session request retired"): asserts valid {
  if (!valid) throw new Error(message);
}
export function compareId(a: string, b: string) {
  for (let i = 0; i < Math.min(a.length, b.length); ) {
    const x = a.codePointAt(i)!,
      y = b.codePointAt(i)!;
    if (x !== y) return x - y;
    i += x > 65535 ? 2 : 1;
  }
  return a.length - b.length;
}
export function bytes(value: string) {
  let size = 0;
  for (let i = 0; i < value.length; i++) {
    const n = value.codePointAt(i)!;
    size += n < 128 ? 1 : n < 2048 ? 2 : n <= 65535 ? 3 : 4;
    if (n > 65535) i++;
  }
  return size;
}

type Identity = { subscriptionId: string; epoch: string };
type Listener = (notice: Notice) => void;
type DirectoryOffer = {
  ready: Promise<SessionV3Result<"session-v2/sessions/subscribeDirectory">>;
  close(): void;
  flush(): void;
};
/** Hold early deliveries only for the duration of this offer. The wire schema
 * has no epoch on params. An adapter may additionally know the envelope epoch. */
export class Connection {
  private listeners = new Set<Listener>();
  constructor(
    readonly wire: SessionTransport,
    readonly hello: Hello,
  ) {}
  get hostId() {
    return this.hello.hostId;
  }
  has(method: Method) {
    const caps = this.hello.capabilities;
    if (method === "session-v2/sessions/getInputReceipt") return !!caps.inputReceipts;
    if (method === "session-v2/sessions/submitInput")
      return !!caps.inputReceipts && !!caps.ordinaryInput;
    return caps.methods.some((name) => name === method);
  }
  push(directory = false) {
    return (
      this.hello.capabilities.push &&
      (directory
        ? this.has("session-v2/sessions/subscribeDirectory") &&
          this.has("session-v2/sessions/unsubscribeDirectory")
        : this.has("session-v2/sessions/subscribe") && this.has("session-v2/sessions/unsubscribe"))
    );
  }
  async rpc<M extends Method>(method: M, params: SessionV3Params<M>): Promise<SessionV3Result<M>> {
    check(params.hostId === this.hostId, "Wrong Session Host");
    check(this.has(method), "Unavailable Session method: " + method);
    return this.wire.request(method, params);
  }
  deliver(n: Notice) {
    for (const listener of [...this.listeners]) listener(n);
  }
  // The Host replaces a watch of the same scope. Keep a single sequence
  // checker and fan out only validated deliveries, including early notices.
  private channels = new Map<
    string | undefined,
    {
      offer: DirectoryOffer;
      readers: Map<Listener, () => void>;
    }
  >();
  directory(projectId: string | undefined, receive: Listener, gap: () => void): DirectoryOffer {
    let channel = this.channels.get(projectId);
    if (!channel) {
      const readers = new Map<Listener, () => void>();
      const offer = this.offer(
        true,
        () =>
          this.rpc("session-v2/sessions/subscribeDirectory", {
            hostId: this.hostId,
            ...(projectId !== undefined && { projectId }),
          }),
        (event) => {
          for (const reader of [...readers.keys()]) if (readers.has(reader)) reader(event);
        },
        () => {
          this.channels.delete(projectId);
          offer.close();
          for (const restart of [...readers.values()]) restart();
        },
      );
      channel = { offer, readers };
      this.channels.set(projectId, channel);
    }
    const { offer, readers } = channel;
    readers.set(receive, gap);
    return {
      ...offer,
      close: () => {
        if (!readers.delete(receive) || readers.size) return;
        if (this.channels.get(projectId) === channel) this.channels.delete(projectId);
        offer.close();
      },
    };
  }
  offer<T extends Identity>(
    directory: boolean,
    request: () => Promise<T>,
    receive: Listener,
    gap: () => void,
  ) {
    let id: Identity | undefined,
      n = 0,
      closed = false,
      overflow = false,
      holding = true;
    const early: Notice[] = [];
    const listen = (event: Notice) => {
      if (closed) return;
      if (holding || !id) {
        if (early.length < 4096) early.push(event);
        else overflow = true;
        return;
      }
      if (event.params.subscriptionId !== id.subscriptionId) return;
      if ((event.epoch !== undefined && event.epoch !== id.epoch) || event.params.n !== ++n) {
        gap();
        return;
      }
      receive(event);
    };
    this.listeners.add(listen);
    const unsubscribe = () => {
      if (!id) return;
      const name = directory
        ? "session-v2/sessions/unsubscribeDirectory"
        : "session-v2/sessions/unsubscribe";
      void this.rpc(name, { hostId: this.hostId, subscriptionId: id.subscriptionId }).catch(
        () => {},
      );
    };
    const close = () => {
      if (closed) return;
      closed = true;
      this.listeners.delete(listen);
      early.length = 0;
      unsubscribe();
    };
    // Let the owner install close() before a synchronous transport callback
    // can revoke the binding or request a fresh subscription.
    const ready = Promise.resolve()
      .then(() => {
        check(!closed);
        return request();
      })
      .then(
        (reply) => {
          id = reply;
          if (closed) unsubscribe();
          return reply;
        },
        (error) => {
          close();
          throw error;
        },
      );
    return {
      close,
      ready,
      flush: () => {
        holding = false;
        if (overflow) gap();
        else for (const notice of early) listen(notice);
        early.length = 0;
      },
    };
  }
}
