import type {
  SessionInput,
  SessionV3Params,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient, SessionView } from "./index.js";
import { SessionInputFeatures } from "./input-features.js";
import { check, code, type Connection } from "./protocol.js";
import type { RevokedSessions } from "./revoked.js";

const open = "session-v2/sessions/openQuickChat";
const close = "session-v2/sessions/closeQuickChat";
type Opened = Extract<SessionV3Result<typeof open>, { kind: "open" }>;
const prepare = "session-v2/sessions/prepareDraft";
export type QuickChatDraftSettings = Extract<
  SessionV3Params<typeof prepare>,
  { settings: unknown }
>["settings"];
export type QuickChatParent = Omit<SessionV3Params<typeof open>, "hostId" | "ref"> & {
  /** Read the composer's current choices only while its parent is unsent. */
  draftSettings?(): QuickChatDraftSettings | undefined;
};
type Question = Pick<SessionInput, "inputId" | "operationId"> & {
  text: string;
  displayText?: string;
  attachments?: SessionInput["input"][string][];
};
/** Keep the public client and watcher declarations on the shared protocol types.
 * Inlining the inferred submit parameter exposes the schema library to Web. */
export interface QuickChatHandle {
  kind: "open";
  connected(): boolean;
  watch(): Promise<SessionView>;
  submit(question: Question): Promise<SessionV3Result<"session-v2/sessions/submitInput">>;
  stop(expectedRunId: string): Promise<SessionV3Result<"session-v2/sessions/stop">>;
  close(): Promise<void>;
}

type Binding = {
  parent: QuickChatParent;
  granted: Opened;
  connection: Connection;
};

class BindingChanged extends Error {}

const unsupported = { kind: "unsupported", operation: "quickChat" } as const;

/** Owns only the client's handles. The Host owns the child and decides when
 * the last view closes. A disconnect never generates a close command. */
export class QuickChatViews {
  private readonly views = new Set<Binding>();
  private readonly watching = new Map<
    string,
    { connection: Connection; read: Promise<SessionView> }
  >();
  private readonly features = new WeakMap<Connection, SessionInputFeatures>();
  constructor(
    private readonly client: SessionClient,
    private readonly current: () => Connection | undefined,
    private readonly authorize: (parent: QuickChatParent) => void,
    private readonly forgetChild: (sessionId: string) => void,
    private readonly blocked: RevokedSessions,
  ) {}

  private async syncDraft(c: Connection, parent: QuickChatParent) {
    const settings = parent.draftSettings?.();
    if (!settings) return;
    const { sessionId, projectId } = parent;
    const { hostId } = c;
    this.authorize(parent);
    const proof = await c.wire.request(prepare, { hostId, projectId, sessionId, settings });
    check(
      this.current() === c &&
        proof.hostId === hostId &&
        proof.projectId === projectId &&
        proof.sessionId === sessionId,
    );
    const current = parent.draftSettings?.();
    check(
      current &&
        current.model === settings.model &&
        current.permission === settings.permission &&
        current.effort === settings.effort,
      "Draft choices changed",
    );
  }

  private async request(c: Connection, parent: QuickChatParent, previous?: Opened) {
    this.authorize(parent);
    const { hostId, wire } = c;
    let features = this.features.get(c);
    if (!features) {
      features = new SessionInputFeatures(hostId, (method, params) => wire.request(method, params));
      this.features.set(c, features);
    }
    const capabilities = await features.capabilities();
    check(this.current() === c);
    if (
      !capabilities.quickChat ||
      !c.has("session-v2/sessions/submitInput") ||
      !c.has("session-v2/sessions/open")
    )
      return unsupported;
    const { sessionId, projectId, draftId } = parent;
    if (parent.draftSettings) await this.syncDraft(c, parent);
    this.authorize(parent);
    const reply = await wire.request(open, {
      hostId,
      projectId,
      sessionId,
      ...(draftId && { draftId }),
      ...(previous && { ref: previous.ref }),
    });
    check(this.current() === c);
    if (reply.kind === "unsupported") return reply;
    if (
      reply.hostId !== hostId ||
      reply.projectId !== projectId ||
      reply.sessionId !== sessionId ||
      !reply.childSessionId?.startsWith("qchat-") ||
      reply.childSessionId === sessionId ||
      !reply.ref ||
      !reply.viewId ||
      (previous && (reply.ref !== previous.ref || reply.childSessionId !== previous.childSessionId))
    )
      throw new BindingChanged("Quick Chat binding changed");
    return reply;
  }

  // A second client.watch() while the first is opening would refresh the
  // same Session and retire the first read. Share only overlapping requests
  // on this connection. Each handle still verifies its own grant afterwards.
  private watch(connection: Connection, id: string) {
    const pending = this.watching.get(id);
    if (pending?.connection === connection) return pending.read;
    const read = this.client.watch(id).finally(() => {
      if (this.watching.get(id)?.read === read) this.watching.delete(id);
    });
    this.watching.set(id, { connection, read });
    return read;
  }

  async open(parent: QuickChatParent): Promise<QuickChatHandle | typeof unsupported> {
    const connection = this.current();
    check(connection, "Session Host disconnected");
    const address = { ...parent };
    const asked = this.blocked.mark;
    const granted = await this.request(connection, address);
    if (granted.kind === "unsupported") return granted;
    check(this.current() === connection);
    try {
      this.authorize(address);
      check(this.blocked.readmit(granted.childSessionId, asked), "Quick Chat has ended");
    } catch (error) {
      // Revocation can overtake the reply. Drop only the just-issued view.
      await this.release(connection, granted).catch(() => {});
      throw error;
    }
    const binding = { parent: address, granted, connection };
    this.views.add(binding);
    const { hostId, projectId, ref, childSessionId: sessionId } = granted;
    const target = { kind: "quickChat", ref } as const;
    const active = () => {
      check(this.views.has(binding), "Quick Chat has ended");
      check(this.current() === binding.connection, "Quick Chat disconnected");
      this.authorize(address);
      return binding.connection;
    };
    const client = this.client;
    const watch = () => this.watch(active(), sessionId);
    const syncDraft = () => this.syncDraft(active(), address);
    return {
      kind: "open" as const,
      connected: () => this.views.has(binding) && this.current() === binding.connection,
      async watch() {
        const view = await watch();
        active();
        check(view.state.session?.projectId === projectId, "Quick Chat project changed");
        return view;
      },
      async submit({ operationId, inputId, text, displayText, attachments }) {
        if (address.draftSettings) {
          try {
            await syncDraft();
          } catch (error) {
            throw Object.assign(Error("Parent draft settings unavailable", { cause: error }), {
              delivery: "not_sent",
            });
          }
        }
        active();
        return client.submitInput({
          hostId,
          projectId,
          sessionId,
          operationId,
          inputId,
          channel: "session",
          input: {
            target,
            text,
            ...(displayText !== undefined && { displayText }),
            ...(attachments && { attachments }),
          },
        });
      },
      async stop(expectedRunId: string) {
        const c = active();
        check(!!expectedRunId, "Quick Chat stop requires a run id");
        return c.wire.request("session-v2/sessions/stop", {
          hostId,
          projectId,
          sessionId,
          expectedRunId,
          target,
        });
      },
      close: () => this.close(binding),
    };
  }

  private async close(binding: Binding) {
    if (!this.views.delete(binding)) return;
    const { granted, connection } = binding;
    if (![...this.views].some((v) => v.granted.childSessionId === granted.childSessionId))
      this.forgetChild(granted.childSessionId);
    if (this.current() === connection) await this.release(connection, granted);
  }

  private release(connection: Connection, { hostId, projectId, sessionId, viewId, ref }: Opened) {
    return connection.wire.request(close, { hostId, projectId, sessionId, viewId, ref });
  }

  retainProjects(scope: ReadonlySet<string>) {
    for (const view of this.views)
      if (!scope.has(view.parent.projectId)) this.forgetChild(view.granted.childSessionId);
  }

  clear() {
    this.watching.clear();
    this.views.clear();
  }

  forget(sessionId: string) {
    this.watching.delete(sessionId);
    for (const view of this.views) {
      if (view.granted.childSessionId === sessionId) this.views.delete(view);
      else if (view.parent.sessionId === sessionId) {
        this.views.delete(view);
        this.forgetChild(view.granted.childSessionId);
      }
    }
  }

  /** Restore each exact reference before history and receipt requests start.
   * An uncertain reattach suspends only this child until the next connection. */
  async restore(c: Connection) {
    const suspended = new Set<string>();
    await Promise.all(
      [...this.views].map(async (view) => {
        const current = () => this.current() === c && this.views.has(view);
        const { granted } = view;
        try {
          if (view.connection.wire === c.wire) {
            view.connection = c;
            return;
          }
          const reply = await this.request(c, view.parent, granted);
          if (reply.kind === "unsupported") {
            if (current()) this.forgetChild(granted.childSessionId);
            return;
          }
          if (!current()) {
            if (this.current() === c) await this.release(c, reply);
            return;
          }
          view.granted = reply;
          view.connection = c;
        } catch (error) {
          if (!current()) return;
          if (code(error) === -32010 || error instanceof BindingChanged)
            this.forgetChild(granted.childSessionId);
          else suspended.add(granted.childSessionId);
        }
      }),
    );
    return suspended;
  }
}
