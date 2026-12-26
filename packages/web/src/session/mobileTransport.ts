import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  mobileReadWorkspaceFile,
  mobileWorkspaceFile,
  mobileFilePreview,
  mobileInputAttachmentBatch,
  mobilePrepareInputAttachments,
  sessionV3,
  sessionV3Notifications,
  type MobileInputAttachmentBatch,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { Hello, Notice, Receiver, SessionTransport } from "./client.js";

/** The Host refuses a ninth pending `session.v2.read` on one socket (-32012). */
export const MOBILE_SESSION_INFLIGHT = 8;
/** Methods without which a phone cannot show the directory and a session. */
const required: readonly SessionV3Method[] = [
  "session-v2/projects/list",
  "session-v2/sessions/list",
  "session-v2/sessions/open",
  "session-v2/sessions/changes",
  "session-v2/turns/list",
  "session-v2/items/list",
  "session-v2/items/read",
];
/** Phone-only Host methods that share the socket's request budget. */
const phoneMethods = {
  [mobileReadWorkspaceFile]: { params: mobileWorkspaceFile, result: mobileFilePreview },
  [mobilePrepareInputAttachments]: mobileInputAttachmentBatch,
} as const;
type PhoneMethod = keyof typeof phoneMethods;
type Method = SessionV3Method | PhoneMethod;
/** The upload slots the Host reserved, one per accepted file. */
export type MobilePreparedUploads = ReturnType<typeof mobileInputAttachmentBatch.result.parse>;
const schema = (method: Method) =>
  Object.hasOwn(sessionV3, method)
    ? sessionV3[method as SessionV3Method]
    : phoneMethods[method as PhoneMethod];
const prefix = "session-v3-";
let sequence = 0;

export type MobileSessionSend = (event: MobileClientEvent) => boolean;
export type MobileSessionDelivery = "notSent" | "unknown";

/**
 * A local transport failure. `notSent`: nothing reached the socket.
 * `unknown`: the request was written and the socket ended before its reply.
 * Host failures are plain errors that keep the Host's numeric `code`.
 */
export class MobileSessionTransportError extends Error {
  constructor(
    message: string,
    readonly delivery: MobileSessionDelivery,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** The Host answered, but not as the authenticated Session Host with the needed reads. */
export class MobileSessionRefusal extends Error {
  constructor(readonly reason: "host" | "capabilities") {
    super(reason === "host" ? "Unexpected Session Host" : "Session Host capabilities differ");
  }
}

type Job = {
  method: Method;
  params: unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
};
type Reply = Extract<MobileServerEvent, { type: "session.v2.reply" }>;
type Push = Extract<MobileServerEvent, { type: "session.v2.notification" }>;

const malformed = () => Object.assign(new Error("Invalid session reply"), { code: -32603 });
const integer = (value: unknown): value is number => Number.isSafeInteger(value);

/**
 * One physical phone socket as a SessionTransport. Requests are queued so
 * the socket never exceeds the Host limit. Replies and notifications are
 * strictly validated before the shared client sees them. Nothing is retried.
 */
export class MobileSessionPort implements SessionTransport {
  private queue: Job[] = [];
  private flight = new Map<string, Job>();
  private receiver?: Receiver;
  private closed = false;
  private accepted?: Hello;
  constructor(
    private send: MobileSessionSend,
    readonly hostId: string,
  ) {}
  get open() {
    return !this.closed;
  }
  /** The validated handshake of this socket, if any. */
  get hello() {
    return this.accepted;
  }

  request<M extends SessionV3Method>(
    method: M,
    params: SessionV3Params<M>,
  ): Promise<SessionV3Result<M>> {
    if (!Object.hasOwn(sessionV3, method))
      return Promise.reject(
        new MobileSessionTransportError("Unknown session method", "notSent", -32601),
      );
    return this.enqueue(method, params) as Promise<SessionV3Result<M>>;
  }

  /** Upload slots for one work input, under the same request limit as reads. */
  prepareAttachments(params: MobileInputAttachmentBatch): Promise<MobilePreparedUploads> {
    return this.enqueue(mobilePrepareInputAttachments, params) as Promise<MobilePreparedUploads>;
  }

  readFile(params: ReturnType<typeof mobileWorkspaceFile.parse>) {
    return this.enqueue(mobileReadWorkspaceFile, params) as Promise<
      ReturnType<typeof mobileFilePreview.parse>
    >;
  }

  private enqueue(method: Method, params: unknown): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (this.closed)
        return reject(new MobileSessionTransportError("Session connection closed", "notSent"));
      if (method !== "initialize" && !this.accepted)
        return reject(new MobileSessionTransportError("Session reader not initialized", "notSent"));
      const input = schema(method).params.safeParse(params);
      if (!input.success)
        return reject(
          new MobileSessionTransportError("Invalid session request", "notSent", -32602),
        );
      this.queue.push({ method, params: input.data, resolve, reject });
      this.pump();
    });
  }

  listen(receiver: Receiver) {
    this.receiver = receiver;
    return () => {
      if (this.receiver === receiver) this.receiver = undefined;
    };
  }

  /** Returns true for frames this port owns, including ignored late or duplicate ones. */
  observe(event: MobileServerEvent): boolean {
    if (event?.type === "session.v2.notification") {
      this.notify(event);
      return true;
    }
    if (event?.type !== "session.v2.reply" || typeof event.requestId !== "string") return false;
    if (!event.requestId.startsWith(prefix)) return false;
    const job = this.flight.get(event.requestId);
    if (!job) return true;
    this.flight.delete(event.requestId);
    try {
      job.resolve(this.accept(job.method, event));
    } catch (error) {
      job.reject(error);
    }
    this.pump();
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.receiver = undefined;
    const queued = this.queue.splice(0);
    const sent = [...this.flight.values()];
    this.flight.clear();
    for (const job of queued)
      job.reject(new MobileSessionTransportError("Session connection closed", "notSent"));
    for (const job of sent)
      job.reject(new MobileSessionTransportError("Session connection lost", "unknown"));
  }

  private pump() {
    while (!this.closed && this.flight.size < MOBILE_SESSION_INFLIGHT && this.queue.length) {
      const job = this.queue.shift()!;
      const requestId = prefix + ++sequence;
      this.flight.set(requestId, job);
      let sent: boolean;
      try {
        sent = this.send({
          type: "session.v2.read",
          requestId,
          method: job.method,
          params: job.params as Record<string, unknown>,
        });
      } catch {
        sent = false;
      }
      if (!sent && this.flight.get(requestId) === job) {
        this.flight.delete(requestId);
        job.reject(new MobileSessionTransportError("Session request not sent", "notSent"));
      }
    }
  }

  private accept(method: Method, event: Reply): unknown {
    const keys = Object.keys(event).filter((key) => key !== "type" && key !== "requestId");
    if ("error" in event) {
      const { error } = event;
      if (
        keys.length !== 1 ||
        !error ||
        typeof error !== "object" ||
        Object.keys(error).some((key) => !["code", "message", "data"].includes(key)) ||
        !integer(error.code) ||
        typeof error.message !== "string"
      )
        throw malformed();
      throw Object.assign(new Error(error.message), {
        code: error.code,
        ...((error.data as { delivery?: unknown } | undefined)?.delivery === "not_sent" && {
          delivery: "not_sent",
        }),
      });
    }
    if (!("result" in event) || keys.some((key) => key !== "result")) throw malformed();
    const parsed = schema(method).result.safeParse(event.result);
    if (!parsed.success) throw malformed();
    if (method === "initialize") {
      const hello = parsed.data as Hello;
      if (hello.hostId !== this.hostId) throw new MobileSessionRefusal("host");
      if (!required.every((name) => (hello.capabilities.methods as string[]).includes(name)))
        throw new MobileSessionRefusal("capabilities");
      this.accepted = hello;
    }
    return parsed.data;
  }

  private notify(event: Push) {
    const receiver = this.receiver;
    if (this.closed || !this.accepted || !receiver) return;
    if (Object.keys(event).some((key) => key !== "type" && key !== "method" && key !== "params"))
      return;
    const { method, params } = event;
    if (method === "host/streamResync") {
      const ids = (params as { sessionIds?: unknown })?.sessionIds;
      if (
        Object.keys(params ?? {}).length !== 1 ||
        !Array.isArray(ids) ||
        !ids.every((id) => typeof id === "string")
      )
        return;
      receiver.notice({ method, params: { sessionIds: [...ids] } });
      return;
    }
    if (!Object.hasOwn(sessionV3Notifications, method)) return;
    const parsed = sessionV3Notifications[method].safeParse(params);
    if (parsed.success) receiver.notice({ method, params: parsed.data } as Notice);
  }
}
