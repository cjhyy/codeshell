import { randomUUID } from "node:crypto";
import { sessionAccessRevoked } from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "./session-directory-service.js";
import { SessionCommandQueue } from "./session-input-submission.js";
import type {
  QuickChatAccess,
  QuickChatDirectory,
  QuickChatGrant,
  QuickChatParent,
  QuickChatTarget,
} from "./session-quick-chats.js";

type StorageMethods = "inspect" | "begin" | "publish" | "resolve" | "retire" | "retireParent";
export type QuickChatStorage = {
  [K in StorageMethods]: (
    ...args: Parameters<QuickChatDirectory[K]>
  ) => ReturnType<QuickChatDirectory[K]> | Promise<ReturnType<QuickChatDirectory[K]>>;
};

export interface QuickChatRuntime {
  /** Evaluated on the current binding, independently of model discovery. */
  supports(parent: QuickChatParent, access: QuickChatAccess): boolean | Promise<boolean>;
  /** Materialize the frozen fork (or an empty child of a draft), register its
   * private proof, and settle only after the writer has finished. */
  create(
    access: QuickChatAccess,
    child: Extract<ReturnType<QuickChatDirectory["begin"]>, { kind: "create" }>,
  ): Promise<void>;
  stop(sessionId: string): Promise<void>;
  /** Remove files and attachments before purging the directory and history rows. */
  dispose(sessionId: string): Promise<void>;
}

/** A fresh signal for each authenticated connection, not per RPC or window id. */
export type QuickChatClient = QuickChatAccess & { connection: AbortSignal };
type ViewKey = { viewId: string; ref: string };
type Owner = Pick<
  QuickChatClient,
  "connection" | "principal" | "sessionId" | "hostId" | "projectId"
>;
type View = ViewKey & {
  sessionId: string;
  parentId: string;
  principal: string;
  connection: AbortSignal;
  detach(): void;
  lifetime: AbortController;
  client: QuickChatClient;
};

const unsupported = { kind: "unsupported", operation: "quickChat" } as const;
function unavailable(): never {
  throw new DirectoryError(sessionAccessRevoked, "快聊访问已失效");
}

/** One instance per Host. Only open/close/delete are serialized on the
 * parent's lifecycle lane. Parent turns and child turns never enter it. */
export class QuickChatService {
  private readonly lifecycle = new SessionCommandQueue();
  private readonly views = new Map<string, View>();
  private readonly deleting = new Set<string>();
  private readonly operations = new Map<string, Set<Promise<unknown>>>();

  private recovery?: Promise<void>;

  constructor(
    private readonly storage: QuickChatStorage,
    private readonly runtime: QuickChatRuntime,
    private readonly retireInterrupted?: () => Promise<string[]>,
    private readonly onPrincipalDetached?: (sessionId: string, principal: string) => void,
  ) {}

  /** Share one generation barrier across simultaneous opens. Re-scan only
   * if the storage transaction failed before we admitted any new writer. */
  async ready() {
    if (!this.retireInterrupted) return;
    this.recovery ??= this.retireInterrupted().then(async (ids) => {
      for (const id of ids) {
        try {
          await this.dispose(id);
        } catch {
          // Already sealed. Retry on parent deletion or the next Host start.
          console.warn("[session] interrupted Quick Chat cleanup deferred");
        }
      }
    }, (error) => {
      this.recovery = undefined;
      throw error;
    });
    await this.recovery;
  }

  private assertActive(client: QuickChatClient) {
    if (client.connection.aborted || this.deleting.has(client.sessionId)) unavailable();
  }

  private attach(client: QuickChatClient, target: QuickChatTarget) {
    this.assertActive(client);
    const viewId = randomUUID();
    const { connection, principal, sessionId: parentId } = client;
    const { sessionId, ref } = target;
    const lifetime = new AbortController();
    const detach = () => {
      connection.removeEventListener("abort", detach);
      if (!this.views.delete(viewId)) return;
      lifetime.abort();
      // A principal can hold multiple windows on the same private child.
      // Release its interactive work only when its last view has gone.
      if (!this.onPrincipalDetached) return;
      for (const view of this.views.values())
        if (view.ref === ref && view.principal === principal) return;
      try {
        this.onPrincipalDetached(sessionId, principal);
      } catch {
        // A failed notification must never strand the last view's cleanup.
        console.warn("[session] Quick Chat viewer notification failed");
      }
    };
    connection.addEventListener("abort", detach, { once: true });
    this.views.set(viewId, {
      viewId,
      sessionId,
      parentId,
      principal,
      connection,
      lifetime,
      client: { ...client },
      detach,
      ref,
    });
    return { kind: "open" as const, sessionId, ref, viewId };
  }

  /** Reattach is lookup-only. A retired reference can never mint a replacement. */
  async open(client: QuickChatClient, previousRef?: string) {
    this.assertActive(client);
    if (this.retireInterrupted) await this.ready();
    const { connection: _connection, ...access } = client;
    return this.lifecycle.run(access.sessionId, async () => {
      this.assertActive(client);
      if (previousRef !== undefined) {
        const target = await this.storage.resolve(access, previousRef);
        if (!target) unavailable();
        // Resume the original child even when the current parent settings
        // cannot start another turn. No new child or execution is admitted.
        return this.attach(client, target);
      }
      const parent = await this.storage.inspect(access);
      if (!parent) unavailable();
      if (!(await this.runtime.supports(parent, access))) return unsupported;
      this.assertActive(client);
      const result = await this.storage.begin(access, parent.incarnation);
      // The same Host serializes callers. A pending reservation from a lost
      // writer is not permission to fork a second time.
      if (!result) unavailable();
      if (result.kind !== "create") {
        if (result.kind !== "open") unavailable();
        const target = await this.storage.resolve(access, result.ref);
        if (!target) unavailable();
        if (!(await this.runtime.supports(target.parent, access))) return unsupported;
        return this.attach(client, target);
      }
      let attached = false;
      try {
        this.assertActive(client);
        if (!(await this.runtime.supports(result.parent, access))) return unsupported;
        await this.runtime.create(access, result);
        this.assertActive(client);
        const target = await this.storage.publish(access, result.ref);
        if (!target) unavailable();
        if (!(await this.runtime.supports(target.parent, access))) return unsupported;
        const view = this.attach(client, target);
        attached = true;
        return view;
      } finally {
        if (!attached) await this.retire(result.ref);
      }
    });
  }

  /** On an authenticated port the regular read and receipt RPCs identify
   * the child. Recover its original parent here, never from caller fields.
   * The caller still has to recheck the current project and mount. */
  viewFor(
    connection: AbortSignal,
    principal: string,
    sessionId: string,
  ): (ViewKey & { client: QuickChatClient }) | undefined {
    for (const view of this.views.values()) {
      if (
        view.connection === connection &&
        view.principal === principal &&
        view.sessionId === sessionId &&
        !this.deleting.has(view.parentId)
      ) {
        return { client: { ...view.client }, ref: view.ref, viewId: view.viewId };
      }
    }
  }

  /** The main chat a quick chat belongs to, while any view has it open. A turn
   * the chat starts itself has no client that could name it. */
  async parentOf(sessionId: string) {
    for (const view of this.views.values()) {
      if (view.sessionId !== sessionId || this.deleting.has(view.parentId)) continue;
      const { connection: _connection, ...access } = view.client;
      const target = await this.storage.resolve(access, view.ref);
      if (target) return { parent: target.parent, access };
    }
  }

  private owned(client: Owner, key: ViewKey) {
    const view = this.views.get(key.viewId);
    return view &&
      view.ref === key.ref &&
      view.connection === client.connection &&
      view.principal === client.principal &&
      view.client.hostId === client.hostId &&
      view.client.projectId === client.projectId &&
      view.parentId === client.sessionId
      ? view
      : undefined;
  }

  /** The caller recaptures parent authorization for each operation, including
   * history, attachments and stops. It must check the signal at hand-off. */
  async withView<T>(
    client: QuickChatClient,
    key: ViewKey,
    purpose: "read" | "stop" | "submit",
    use: (operation: {
      grant: QuickChatGrant;
      target: QuickChatTarget;
      signal: AbortSignal;
    }) => Promise<T>,
  ) {
    this.assertActive(client);
    const view = this.owned(client, key);
    if (!view) unavailable();
    const { connection: _connection, ...access } = client;
    const { signal } = view.lifetime;
    const run = async () => {
      const target = await this.storage.resolve(access, view.ref);
      if (!target || target.sessionId !== view.sessionId) unavailable();
      // The next input depends on current execution capabilities. Reads,
      // decisions and stops belong to the already-authorized child.
      if (purpose === "submit" && !(await this.runtime.supports(target.parent, access)))
        return unsupported;
      signal.throwIfAborted();
      const reply = await use({ grant: { access, ref: view.ref }, target, signal });
      signal.throwIfAborted();
      // A read can race archive or revocation even without a disconnect.
      const current = await this.storage.resolve(access, view.ref);
      if (!current || current.incarnation !== target.incarnation) unavailable();
      signal.throwIfAborted();
      return reply;
    };
    const pending = this.operations.get(view.sessionId) ?? new Set<Promise<unknown>>();
    this.operations.set(view.sessionId, pending);
    const operation = run();
    pending.add(operation);
    try {
      return await operation;
    } finally {
      pending.delete(operation);
      if (!pending.size) this.operations.delete(view.sessionId);
    }
  }

  async close(client: Owner, key: ViewKey) {
    const view = this.owned(client, key);
    if (!view) return;
    await this.lifecycle.run(view.parentId, async () => {
      if (!this.owned(client, key)) return;
      view.detach();
      for (const other of this.views.values()) if (other.ref === view.ref) return;
      await this.retire(view.ref);
    });
  }

  private async retire(ref: string) {
    const sessionId = await this.storage.retire(ref);
    if (sessionId) await this.dispose(sessionId);
  }

  private async dispose(sessionId: string) {
    await this.runtime.stop(sessionId);
    await Promise.allSettled(this.operations.get(sessionId) ?? []);
    await this.runtime.dispose(sessionId);
  }

  /** Trusted deletion and explicit draft discard only. Keep new opens out
   * until the parent itself is gone, including the asynchronous file work. */
  async deleteParent<T>(parentId: string, remove: () => Promise<T>) {
    if (this.deleting.has(parentId)) unavailable();
    this.deleting.add(parentId);
    try {
      if (this.recovery) await this.recovery;
      for (const view of this.views.values()) if (view.parentId === parentId) view.detach();
      return await this.lifecycle.run(parentId, async () => {
        for (const sessionId of await this.storage.retireParent(parentId))
          await this.dispose(sessionId);
        return remove();
      });
    } finally {
      this.deleting.delete(parentId);
    }
  }
}
