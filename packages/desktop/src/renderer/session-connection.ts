import { SessionSettingsQueue } from "./app/sessionSettingsQueue";
import {
  SessionClient,
  type Hello,
  type Receiver,
  type SessionTransport,
} from "@cjhyy/code-shell-session-client";
import type {
  SessionAttachmentParamsV3,
  SessionSettingsPatch,
} from "@cjhyy/code-shell-core/session-v2";
import type {
  DesktopSessionBridge,
  DesktopSessionEvent,
  ReadSessionAttachment,
  SessionAttachmentReply,
} from "../shared/session-transport.js";

type Page = Pick<Document, "hidden" | "addEventListener" | "removeEventListener"> &
  Partial<Pick<Document, "defaultView">>;
const installed = new WeakMap<DesktopSessionBridge, DesktopSessions>();

// Consecutive commits can invalidate more than one Host snapshot. Only
// repeat reads or idempotent writes while the original binding is current.
export async function withCurrentProjection(verify: () => void, request: () => Promise<unknown>) {
  const delays = [0, 50, 100];
  for (let attempt = 0; ; attempt++) {
    verify();
    try {
      await request();
      return;
    } catch (error) {
      const delay = delays[attempt];
      if (
        delay === undefined ||
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== -32012
      )
        throw error;
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

function connectionAttempt() {
  const attempt = Promise.withResolvers<Hello>();
  // A background reconnect can fail without an outstanding ready() caller.
  void attempt.promise.catch(() => {});
  return attempt;
}

class DesktopSessions {
  readonly client = new SessionClient({
    profile: "desktop",
    clock: {
      schedule(ms, callback) {
        const timer = setTimeout(callback, ms);
        return () => clearTimeout(timer);
      },
    },
  });
  private attempt = connectionAttempt();
  private receiver?: Receiver;
  private detach?: () => void;
  readonly registrations = new Map<string, () => void>();
  // Bound to the port of the latest ready event. Its hello is the only
  // connection identity allowed to use it (see readWorkbenchAttachment).
  attachments?: ReadSessionAttachment;
  private users = 0;
  private disposed = false;

  constructor(
    private bridge: DesktopSessionBridge,
    private page: Page,
  ) {
    page.addEventListener("visibilitychange", this.visibility);
    (page.defaultView ?? page).addEventListener("pagehide", this.dispose);
    try {
      this.detach = bridge.listen(this.receive);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private visibility = () => this.receiver?.foreground(!this.page.hidden);
  private transport({
    request,
    retireSession,
  }: Extract<DesktopSessionEvent, { type: "ready" }>): SessionTransport {
    return {
      retireSession,
      listen: (receiver) => {
        this.receiver = receiver;
        this.visibility();
        return () => {
          if (this.receiver === receiver) this.receiver = undefined;
        };
      },
      async request(method, params) {
        const reply = await request(method, params);
        if (!reply.ok)
          throw Object.assign(new Error("Desktop Session request failed"), {
            code: reply.code,
            delivery: reply.delivery,
          });
        return reply.result;
      },
    };
  }

  private receive = (event: DesktopSessionEvent) => {
    if (this.disposed) return;
    if (event.type === "ready") {
      this.attachments = event.readAttachment;
      const attempt = this.attempt;
      // The frame generation comes from Main. A replacement port in the
      // same document can resume; a new access domain must discard snapshots.
      void this.client
        .connect(this.transport(event), String(event.frameGeneration))
        .then(attempt.resolve, attempt.reject);
      return;
    }
    if (event.type === "registered") {
      this.registrations.get(event.sessionId)?.();
      this.registrations.delete(event.sessionId);
      return;
    }
    if (event.type === "notice") {
      if (event.notice.method === "session-v2/accessRevoked") {
        const id = event.notice.params.sessionId;
        if (id) this.registrations.delete(id);
        else this.registrations.clear();
      }
      this.receiver?.notice(event.notice);
      return;
    }
    this.registrations.clear();
    this.attachments = undefined;
    this.attempt.reject(new Error("Desktop Session disconnected"));
    this.attempt = connectionAttempt();
    if (event.type === "unbound") this.client.unbind();
    else this.receiver?.disconnected();
    if (event.type !== "disconnected")
      this.attempt.reject(new Error("Desktop Session unavailable"));
  };

  private dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.page.removeEventListener("visibilitychange", this.visibility);
    (this.page.defaultView ?? this.page).removeEventListener("pagehide", this.dispose);
    this.attempt.reject(new Error("Desktop Session disposed"));
    installed.delete(this.bridge);
    try {
      this.client.dispose();
    } finally {
      this.detach?.();
    }
  };

  acquire() {
    this.users++;
    let released = false;
    return {
      client: this.client,
      ready: () =>
        released || this.disposed
          ? Promise.reject(new Error("Desktop Session disposed"))
          : this.attempt.promise,
      dispose: () => {
        if (released) return;
        released = true;
        if (!--this.users) this.dispose();
      },
    };
  }
}

/** Install once at the workbench boundary. Each mount releases its own handle.
 * ready() belongs to the current port; never queue a command behind reconnect. */
export function installDesktopSessions(bridge = window.codeshell.sessionV3, page: Page = document) {
  if (!bridge) throw new Error("Desktop Session bridge unavailable");
  let owner = installed.get(bridge);
  if (!owner) {
    owner = new DesktopSessions(bridge, page);
    installed.set(bridge, owner);
  }
  return owner.acquire();
}

export function workbenchClient() {
  const bridge = window.codeshell.sessionV3;
  return bridge && installed.get(bridge)?.client;
}

function attachmentReader(hello: Hello | undefined, bridge = window.codeshell.sessionV3) {
  const owner = bridge && installed.get(bridge);
  return hello && owner?.client.hello === hello ? owner.attachments : undefined;
}

/** Whether this connection's own port can read an Item attachment. */
export function workbenchAttachmentsAvailable(hello: Hello | undefined) {
  return !!attachmentReader(hello);
}

/** Read one Item original only through the port that issued `hello`. */
export function readWorkbenchAttachment(
  hello: Hello,
  address: SessionAttachmentParamsV3,
  bridge = window.codeshell.sessionV3,
): Promise<SessionAttachmentReply> {
  const read = attachmentReader(hello, bridge);
  return read ? read(address) : Promise.resolve({ status: "unavailable" });
}

/** Pin a launch across persistence, model setup and external/start. */
const queues = new WeakMap<Hello, SessionSettingsQueue>();
export function captureWorkbenchPort() {
  const bridge = window.codeshell.sessionV3;
  if (!bridge) return;
  const owner = installed.get(bridge);
  const hello = owner?.client.hello;
  if (!owner || !hello) throw new Error("Desktop Session unavailable");
  const verify = () => {
    if (owner.client.hello !== hello) throw new Error("Desktop Session port changed");
  };
  return {
    verify,
    client: owner.client,
    hostId: hello.hostId,
    onRegistered(id: string, bind: () => void) {
      verify();
      owner.registrations.set(id, bind);
      return () => {
        if (owner.registrations.get(id) === bind) owner.registrations.delete(id);
      };
    },
    async configure(sessionId: string, projectId: string | null, patch: SessionSettingsPatch) {
      verify();
      const queue = queues.get(hello) ?? new SessionSettingsQueue();
      queues.set(hello, queue);
      return queue.configure(sessionId, patch, async () => {
        verify();
        const reader = owner.client.inspect(sessionId, projectId ?? bridge.unassignedProject);
        try {
          await reader.view.refresh();
          verify();
          const row = reader.view.state.session;
          if (
            !row ||
            row.archivedAt !== undefined ||
            row.parentSessionId !== undefined ||
            row.link === "occupied" ||
            row.link === "observing"
          )
            throw Error("Session is not writable");
          const result = await owner.client.updateSettings({
            hostId: hello.hostId,
            sessionId,
            operationId: crypto.randomUUID(),
            ...patch,
          });
          verify();
          if (
            Object.entries(patch).some(
              ([field, value]) =>
                (result.settings[field as keyof SessionSettingsPatch] ?? null) !== value,
            )
          )
            throw Error("Session settings changed");
        } finally {
          reader.close();
        }
      });
    },
  };
}
