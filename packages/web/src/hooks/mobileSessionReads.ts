import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionInputConflict,
  sessionUpgradeRequired,
  sessionV3,
  unassignedSessionProject,
  type MobileFilePreview,
  type MobileInputAttachmentBatch,
  type SessionInput,
  type SessionInputKey,
  type SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
import { watchQuickChat } from "../session/client.js";
import { readHubField } from "../session/readField.js";
import { t, type WebTranslationKey } from "../i18n/translate.js";
import { newRequestId, type RemoteKeyValueStore } from "../lib/platform.js";
import { sessionRowModel } from "./sessionModel.js";
import {
  MobileSessionLink,
  MobileSessionTransportError,
  type MobileSessionOptions,
  type MobileSessionPort,
  type MobileSessionSnapshot,
  type SessionState,
  type SessionView,
} from "../session/mobileSession.js";

type AuthOk = Extract<MobileServerEvent, { type: "auth.ok" }>;
type Project = MobileSessionSnapshot["projects"][number];
type SessionRow = MobileSessionSnapshot["sessions"][number];
type Scope = { hostId: string; projectId: string; sessionId: string };
/** One item of a work Session, as the transcript addresses it. */
export type WorkItemAddress = { sessionId: string; turnId: string; itemId: string };

/**
 * `fresh`: this device created the Session and it has no input yet, so the
 * Host has not registered it. `unregistered`: the Host refused a Session the
 * authorized directory does not list. `denied`: it refused a listed one.
 * None of them falls back to another reader.
 */
export type WorkSelectionPhase =
  | "loading"
  | "ready"
  | "fresh"
  | "unregistered"
  | "denied"
  | "delisted"
  | "upgrade"
  | "disconnected"
  | "error";
export type WorkSelection = {
  sessionId: string;
  phase: WorkSelectionPhase;
  projectId?: string;
  cwd?: string;
  /** Open on the current connection. A `ready` one still shows its content without it. */
  bound?: true;
  /** The shared client's state of this Session, cached data included. */
  session?: SessionState;
  /** The shared client's first message while a new Session has no transcript yet. */
  firstInput?: SessionState["optimistic"][number];
  /** The Host's message for `error`; local failures carry none. */
  error?: string;
};

/** Whether a ready selection runs, from its structured status or else its newest turn. */
export function workSelectionRunning(selection: WorkSelection | undefined, sessionId?: string) {
  if (!sessionId || selection?.sessionId !== sessionId || selection.phase !== "ready") return false;
  const state = selection.session;
  if (!state) return false;
  const run = state.status?.runState;
  if (run) return run === "running" || run === "waiting";
  return state.turns.at(-1)?.status === "inProgress";
}

const INPUTS_KEY = "cs.sessionInputAttempts";
/** Storage of the retired version 2 reader. Nothing reads it any more. */
const RETIRED_KEYS = ["cs.sessionReadHost", "cs.sessionReadCheckpoints"];
const MAX_INPUTS = 128;
export type WorkDraftRoot = { projectId: string; cwd?: string };
/** The key is also used for the draft indicator on a listed chat. */
export function workDraftKey(
  authority: string,
  projectId: string,
  cwd: string | undefined,
  sessionId: string,
) {
  return JSON.stringify([authority, projectId, cwd ?? null, sessionId]);
}
export type RegisteredWorkRead = WorkDraftRoot & { current(): boolean };
type WorkDraftTarget = WorkDraftRoot & {
  sessionId: string;
  authority: string;
  registered: boolean;
};
export const EMPTY_WORK_DIRECTORY = {
  projects: [] as readonly Project[],
  sessions: [] as readonly SessionRow[],
};

export type WorkSessionSnapshot = typeof EMPTY_WORK_DIRECTORY & {
  selection?: WorkSelection;
  /** Includes the initial handshake and the automatic directory read after auth. */
  catalogLoading?: boolean;
  /** The reader as a whole: no usable Host, refused, or the directory read failed. */
  status?: "upgrade" | "denied" | "error";
  draftAuthority?: string;
  draftTarget?: { sessionId: string; key: string; projectId: string | null; cwd?: string };
};

/** Only client-side failures carry a key. RPC errors keep the exact Host message. */
export class LocalInputError extends Error {
  constructor(readonly key: WebTranslationKey) {
    super(t(key));
  }
}

export class MobileInputNotSent extends LocalInputError {}
/** The Host looked and has no record of this input: it can go again under its key. */
export class MobileInputNotRegistered extends MobileInputNotSent {}

/** Someone chose another model for the Session after this one was picked here. */
export class MobileModelMoved extends MobileInputNotSent {
  constructor(readonly model: string | null) {
    super("mobile.notice.modelMoved");
  }
}

export const errorCode = (error: unknown) =>
  error && typeof error === "object" && "code" in error ? error.code : undefined;
const notSent = (error: unknown) =>
  error instanceof MobileSessionTransportError && error.delivery === "notSent";

type Selected = {
  /** The page could not be read, as opposed to an opening refused here. */
  unread?: boolean;
  sessionId: string;
  onUnregistered: () => void;
  onRead: () => void | boolean;
  registered?: RegisteredWorkRead;
  phase: Exclude<WorkSelectionPhase, "delisted">;
  error?: string;
  /** The socket this Session was opened and bound on. */
  bound?: MobileSessionPort;
  delisted?: { port: MobileSessionPort; projectId: string; createdAt: number };
  messages?: WeakMap<SessionItem, SessionItem>;
  quickViews?: Set<symbol>;
  scope?: Scope;
  firstInputId?: string;
  loading?: { run: Promise<void>; port: MobileSessionPort; token: object };
};

/**
 * The phone's work Session reader over Session v3 only. The directory, the
 * selected Session, paging, subscriptions and input receipts all come from
 * the shared client behind `MobileSessionLink`. An older Host or another
 * Host is refused and nothing is read from it.
 */
export class MobileSessionReads {
  get queueClient() { return this.link.client; }
  private readonly link: MobileSessionLink;
  private creation?: { id: string; done: Promise<string | undefined>; finish(id?: string): void };
  private readonly inputs = new Map<string, SessionInputKey>();
  /**
   * Inputs above that left only as a queue entry and got no answer. The Host's
   * queue is their record, so they are not kept in storage.
   */
  private readonly enqueued = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private snapshot: WorkSessionSnapshot = EMPTY_WORK_DIRECTORY;
  private auth?: { hostId: string; deviceId: string; uploads: boolean; files: boolean };
  /** The pair whose cache the link still holds while offline. */
  private identity?: { hostId: string; deviceId: string };
  private selected?: Selected;
  private draftTarget?: WorkDraftTarget;
  /** The socket of the newest `auth.ok`; its frames feed the link. */
  private socket?: MobileSessionPort;
  /** The socket whose ready handshake already started a directory read. */
  private loaded?: MobileSessionPort;
  private catalog?: Promise<void>;
  private catalogError = false;
  private waitingKey = "";

  private updateBadges(mark?: number) {
    if (!this.badges || !this.link.connection) return false;
    const { directory, sessions } = this.link.getSnapshot();
    if (!directory) return false;
    // Pushes can update a row without advancing the pagination cursor's version.
    const waiting = sessions
      .filter((s) => s.pendingApprovals + s.pendingQuestions > 0)
      .map((s) => s.sessionId);
    const key = JSON.stringify(waiting);
    if (mark === undefined && key === this.waitingKey) return false;
    this.waitingKey = key;
    return this.badges.snapshot(waiting, mark ?? this.badges.mark());
  }

  constructor(
    private readonly storage: () => RemoteKeyValueStore | undefined,
    options?: MobileSessionOptions,
    private readonly badges?: { mark(): number; snapshot(ids: string[], mark: number): boolean },
  ) {
    this.link = new MobileSessionLink(options);
    this.link.subscribe(() => this.linkChanged());
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.snapshot;

  private publish() {
    const link = this.link.getSnapshot();
    const selected = this.selected;
    let selection: WorkSelection | undefined;
    if (selected) {
      let session = link.selected === selected.sessionId ? link.session : undefined;
      // Search and the transcript use the same displayed text. Leave the SDK's
      // bounded rows untouched; changing the item or selection drops this detail.
      const messages = selected.messages;
      if (session && messages)
        session = {
          ...session,
          visibleItems: session.visibleItems.map((i) => messages.get(i) ?? i),
        };
      const row = session?.session;
      const draft =
        this.draftTarget?.sessionId === selected.sessionId ? this.draftTarget : undefined;
      const projectId = row?.projectId ?? draft?.projectId;
      // A retained transcript is read-only until changes and the live binding
      // settle. Only expose it within this socket's authorized directory.
      const preview =
        selected.phase === "loading" &&
        link.phase === "ready" &&
        !!session?.visibleItems.length &&
        row &&
        row.hostId === this.auth?.hostId &&
        row.sessionId === selected.sessionId &&
        selected.registered?.current() !== false &&
        (!draft ||
          (draft.authority === this.authorityKey() &&
            draft.projectId === row.projectId &&
            (!draft.cwd || draft.cwd === row.workspace?.root))) &&
        link.sessions.some(
          (listed) =>
            listed.sessionId === row.sessionId &&
            listed.projectId === row.projectId &&
            listed.createdAt === row.createdAt &&
            listed.workspace?.root === row.workspace?.root,
        );
      const firstInput =
        selected.firstInputId &&
        (selected.phase === "fresh" || selected.phase === "loading") &&
        !preview &&
        link.phase === "ready" &&
        draft &&
        draft.authority === this.authorityKey() &&
        this.link.client
          .localInputs(selected.sessionId, draft.projectId)
          .find((input) => input.clientMessageId === selected.firstInputId);
      selection = {
        sessionId: selected.sessionId,
        ...(firstInput && { firstInput }),
        phase: selected.delisted ? "delisted" : selected.phase,
        ...(selected.bound && selected.bound === this.link.connection && { bound: true }),
        ...(projectId && { projectId }),
        ...((row?.workspace?.root ?? draft?.cwd) && { cwd: row?.workspace?.root ?? draft?.cwd }),
        ...(session && (selected.phase === "ready" || preview) && { session }),
        ...(selected.error !== undefined && { error: selected.error }),
      };
    }
    const status =
      link.phase === "upgrade"
        ? "upgrade"
        : link.phase === "denied"
          ? "denied"
          : link.phase === "failed" || this.catalogError
            ? "error"
            : undefined;
    this.snapshot = {
      projects: link.projects,
      sessions: link.sessions,
      ...((link.phase === "connecting" || (this.link.connection && this.catalog)) && {
        catalogLoading: true,
      }),
      ...(selection && { selection }),
      ...(status && { status }),
      ...this.draftFields(),
    };
    for (const listener of [...this.listeners]) listener();
  }

  private linkChanged() {
    const link = this.link.getSnapshot();
    const selected = this.selected;
    const port = this.link.connection;
    if (selected?.phase === "ready" && link.selected !== selected.sessionId) {
      // Removal drops the cached view and input scope immediately. Only remember
      // the identity of a temporarily delisted Session on this same connection.
      const row = this.snapshot.selection?.session?.session;
      if (port && selected.bound === port && row && this.link.client.isDelisted(selected.sessionId))
        selected.delisted = { port, projectId: row.projectId, createdAt: row.createdAt };
      selected.messages = undefined;
      selected.phase = "denied";
      selected.bound = undefined;
      selected.scope = undefined;
    }
    if (selected?.delisted) {
      const lost = selected.delisted;
      const row = link.sessions.find((s) => s.sessionId === selected.sessionId);
      if (
        lost.port !== port ||
        !this.current(selected, port) ||
        this.link.client.isRevoked(selected.sessionId) ||
        !link.projects.some((p) => p.projectId === lost.projectId)
      ) {
        selected.delisted = undefined;
      } else if (row && !this.link.client.isDelisted(selected.sessionId)) {
        // A directory entry is not read permission. Reopen once and let the
        // Host authorize the read before rebinding. Never retry an input here.
        selected.delisted = undefined;
        if (row.projectId === lost.projectId && row.createdAt === lost.createdAt)
          void this.load(selected);
      }
    }
    // A new socket may replace a live one before the previous list settles.
    if (link.phase === "connecting") this.catalog = undefined;
    if (port && this.loaded !== port) {
      this.loaded = port;
      void this.refreshCatalog({ reconnected: true });
      if (selected) this.resume(selected, port);
    }
    // The shared client reads a failed view again by itself. Once it holds the
    // Session, finish the opening that failed here.
    if (
      port &&
      selected?.phase === "error" &&
      selected.unread &&
      !selected.loading &&
      link.selected === selected.sessionId &&
      link.session?.session &&
      !link.session.syncing &&
      link.session.error === undefined
    )
      void this.load(selected);
    if (port && !this.catalog) this.updateBadges();
    if (!port && selected && (link.phase === "offline" || link.phase === "connecting")) {
      if (selected.phase === "loading" || selected.phase === "error")
        selected.phase = link.phase === "offline" ? "disconnected" : "loading";
    }
    this.publish();
  }

  /** A new ready socket: bind a shown Session again, or finish one that could not load. */
  private resume(selected: Selected, port: MobileSessionPort) {
    if (selected.phase === "ready" && this.link.getSnapshot().selected === selected.sessionId) {
      if (selected.bound === port) return;
      selected.scope = undefined;
      if (selected.onRead() === false) {
        selected.phase = "error";
        selected.bound = undefined;
      } else selected.bound = port;
      return;
    }
    if (selected.phase === "fresh") {
      selected.scope = undefined;
      selected.bound = port;
      return;
    }
    if (selected.phase !== "denied" && selected.phase !== "unregistered") void this.load(selected);
  }

  connect(event: AuthOk, send: (event: MobileClientEvent) => boolean) {
    const hostId = event?.sessionReadHostId;
    const deviceId = event?.device?.id;
    try {
      const storage = this.storage();
      for (const key of RETIRED_KEYS) storage?.removeItem(key);
    } catch {
      // Retired data is never read; failing to remove it changes nothing.
    }
    const previous = this.auth ?? this.identity;
    const changed = previous?.hostId !== hostId || previous?.deviceId !== deviceId;
    if (changed && previous) {
      // Another Host or device: nothing selected or drafted earlier belongs to it.
      this.draftTarget = undefined;
      if (this.selected) {
        this.selected.delisted = undefined;
        this.selected.phase = "denied";
      }
    }
    if (!hostId || !deviceId) {
      this.auth = undefined;
      this.identity = undefined;
      this.socket = this.link.connect(event, send);
      this.publish();
      return;
    }
    if (changed) {
      this.loadInputs(hostId, deviceId);
      this.catalogError = false;
    }
    this.auth = {
      hostId,
      deviceId,
      uploads: event.workAttachmentUploads === 1,
      files: event.workFilePreview === 1,
    };
    this.identity = { hostId, deviceId };
    const selected = this.selected;
    // The shared client restores child references during connect(), before
    // its ready event. Bind this same parent's selection on the new socket
    // first. Main waits for its authorization before accepting the reattach.
    const rebind = !changed && selected?.phase === "ready" && selected.quickViews?.size &&
      !this.link.connection && send({ type: "session.select", sessionId: selected.sessionId });
    this.socket = this.link.connect(event, send);
    if (selected && rebind) selected.bound = this.socket;
    this.publish();
  }

  disconnect(revoked = false) {
    this.auth = undefined;
    this.finishCreation();
    this.loaded = undefined;
    this.catalog = undefined;
    this.socket = undefined;
    if (revoked) {
      this.draftTarget = undefined;
      this.identity = undefined;
      this.link.revoke();
    } else this.link.disconnect();
    const selected = this.selected;
    if (selected) {
      selected.bound = undefined;
      selected.scope = undefined;
      selected.loading = undefined;
      // An open Session keeps showing its cached state; input needs a ready socket.
      if (revoked || (selected.phase !== "fresh" && selected.phase !== "ready"))
        selected.phase = "disconnected";
    }
    this.publish();
  }

  /** Feed every socket frame. True for the Session frames this reader owns. */
  observe(event: MobileServerEvent) {
    if (event.type !== "session.v2.reply" && event.type !== "session.v2.notification") return false;
    this.socket?.observe(event);
    return true;
  }

  setForeground(active: boolean) {
    this.link.setForeground(active);
  }

  creating(id: string) {
    this.finishCreation();
    let finish!: (sessionId?: string) => void;
    const done = new Promise<string | undefined>((resolve) => {
      finish = resolve;
    });
    this.creation = { id, done, finish };
    // The Host already switched targets when it received session.create.
    this.deselect();
  }

  waitForCreation(id: string) {
    return this.creation?.id === id ? this.creation.done : undefined;
  }

  finishCreation(id?: string, sessionId?: string) {
    if (!this.creation || (id && id !== this.creation.id)) return;
    const creation = this.creation;
    this.creation = undefined;
    creation.finish(sessionId);
  }

  get hostId() {
    return this.auth?.hostId;
  }

  authorityKey() {
    const auth = this.auth;
    return auth && JSON.stringify([auth.hostId, auth.deviceId]);
  }

  /** Keep the draft's owner across read cancellation and connection replacement. */
  pinDraftTarget(sessionId: string, { projectId, cwd }: WorkDraftRoot, registered = false) {
    const authority = this.authorityKey();
    if (!authority) return;
    this.draftTarget = { projectId, cwd, sessionId, authority, registered };
    this.publish();
  }

  private draftFields(): Pick<WorkSessionSnapshot, "draftAuthority" | "draftTarget"> {
    const target = this.draftTarget;
    // A lost connection does not change whose content is on the screen. Only
    // another device, a sign-out or a revocation does. Writes and reads still
    // check authorityKey(), which needs a live authenticated connection.
    const owner = this.auth ?? this.identity;
    const draftAuthority = owner && JSON.stringify([owner.hostId, owner.deviceId]);
    const draftTarget =
      target && target.authority === draftAuthority
        ? {
            sessionId: target.sessionId,
            projectId: target.projectId === unassignedSessionProject ? null : target.projectId,
            cwd: target.cwd,
            key: workDraftKey(target.authority, target.projectId, target.cwd, target.sessionId),
          }
        : undefined;
    const previous = this.snapshot.draftTarget;
    return {
      ...(draftAuthority && { draftAuthority }),
      ...(draftTarget && {
        draftTarget: previous?.key === draftTarget.key ? previous : draftTarget,
      }),
    };
  }

  /**
   * What the Host has of a new Session from an earlier connection. Only a receipt
   * or the authorized directory proves that it was registered since. `lost` are
   * first inputs that left this phone and of which the Host has no record;
   * `unknown` means that it cannot say what became of one.
   */
  async unusedSession(
    sessionId: string,
    authority?: string,
  ): Promise<"registered" | { lost: SessionInputKey[]; unknown: boolean }> {
    if (!authority || authority !== this.authorityKey())
      throw new Error("Session Host authority changed");
    if (!this.link.connection) throw new MobileInputNotSent("mobile.notice.sendOffline");
    const lost: SessionInputKey[] = [];
    let unknown = false;
    for (const key of [...this.inputs.values()].filter((sent) => sent.sessionId === sessionId))
      try {
        const { status } = await this.link.client.getInputReceipt(key);
        if (status === "accepted") return "registered";
        if (status === "unknown") unknown = true;
        if (status === "missing") lost.push(key);
      } catch (error) {
        if (errorCode(error) !== sessionAccessRevoked) throw error;
        lost.push(key);
      }
    // Read last: an input that arrived meanwhile has its Session in the directory.
    await this.refreshCatalog();
    if (authority !== this.authorityKey() || this.snapshot.status)
      throw new Error("Session directory unavailable");
    return this.snapshot.sessions.some((row) => row.sessionId === sessionId)
      ? "registered"
      : { lost, unknown };
  }

  /** The Session was replaced, so nothing waits for the answers of its inputs any more. */
  forgetSession(sessionId: string) {
    const inputs = [...this.inputs.values()].filter((key) => key.sessionId === sessionId);
    for (const { inputId } of inputs) this.forgetInput(inputId);
    return inputs;
  }

  /**
   * Reread the authorized projects and directory. Failures show as
   * `status: "error"`. `reconnected` keeps a directory the new socket
   * already restored when the project list did not change.
   */
  refreshCatalog(options?: { reconnected?: boolean }) {
    if (!this.link.connection) return Promise.resolve();
    if (this.catalog) return this.catalog;
    const mark = this.badges?.mark();
    let recheck = false;
    const run = (this.catalog = this.link
      .refreshCatalog(options)
      .then(
        () => {
          if (this.catalog === run) {
            this.catalogError = false;
            if (mark !== undefined) recheck = this.updateBadges(mark);
          }
        },
        () => {
          if (this.catalog === run && this.link.connection) this.catalogError = true;
        },
      )
      .finally(() => {
        if (this.catalog === run) {
          this.catalog = undefined;
          if (recheck) void this.refreshCatalog();
        }
        this.publish();
      }));
    this.publish();
    return run;
  }

  /**
   * Show one work Session. `onRead` binds it on the Host after a successful
   * open on each socket; `false` means the binding was not sent.
   * `onUnregistered` runs when the Host refuses a Session the directory
   * does not list. `registered` pins the draft root the selection must keep.
   */
  select(
    sessionId: string,
    onUnregistered: () => void,
    onRead: () => void | boolean,
    force = false,
    registered?: RegisteredWorkRead,
  ) {
    const current = this.selected;
    if (!force && current?.sessionId === sessionId && current.registered?.current() !== false)
      return this.refresh();
    if (registered) this.pinDraftTarget(sessionId, registered, true);
    if (current && current.sessionId !== sessionId) this.link.deselect();
    const draft = this.draftTarget?.sessionId === sessionId ? this.draftTarget : undefined;
    const selected: Selected = {
      sessionId,
      onUnregistered,
      onRead,
      registered,
      phase: draft && !draft.registered ? "fresh" : "loading",
    };
    this.selected = selected;
    if (selected.phase === "fresh") {
      selected.bound = this.link.connection;
      this.publish();
      return Promise.resolve();
    }
    return this.load(selected);
  }

  private current(selected: Selected, port?: MobileSessionPort) {
    return (
      this.selected === selected &&
      selected.registered?.current() !== false &&
      (!port || this.link.connection === port)
    );
  }

  private load(selected: Selected): Promise<void> {
    const port = this.link.connection;
    if (!port) {
      const phase = this.link.getSnapshot().phase;
      selected.phase =
        phase === "upgrade"
          ? "upgrade"
          : phase === "denied"
            ? "denied"
            : phase === "connecting"
              ? "loading"
              : "disconnected";
      selected.error = undefined;
      this.publish();
      return Promise.resolve();
    }
    if (selected.loading?.port === port) return selected.loading.run;
    const { sessionId } = selected;
    const listed = this.link.getSnapshot().sessions.some((row) => row.sessionId === sessionId);
    const original = this.draftTarget?.sessionId === sessionId ? this.draftTarget : undefined;
    selected.phase = "loading";
    selected.error = undefined;
    selected.unread = false;
    selected.scope = undefined;
    const token = {};
    const run = (async () => {
      try {
        if (original && original.authority !== this.authorityKey())
          throw Object.assign(new Error("Original Session authority changed"), {
            code: sessionAccessRevoked,
          });
        const view = await this.link.select(sessionId);
        if (!this.current(selected, port)) return;
        const row = view.state.session;
        if (!row) throw new Error("Session row unavailable");
        const cwd = row.workspace?.root;
        if (
          original &&
          (row.projectId !== original.projectId ||
            (original.cwd !== undefined && cwd !== undefined && cwd !== original.cwd))
        )
          throw Object.assign(new Error("Original Session registration changed"), {
            code: sessionAccessRevoked,
          });
        if (selected.bound !== port) {
          if (selected.onRead() === false)
            throw new MobileInputNotSent("mobile.notice.sessionSelectFailed");
          if (!this.current(selected, port)) return;
          selected.bound = port;
        }
        if (!original?.registered)
          this.pinDraftTarget(
            sessionId,
            {
              projectId: row.projectId,
              cwd: row.projectId === unassignedSessionProject ? undefined : cwd,
            },
            true,
          );
        selected.phase = "ready";
      } catch (error) {
        if (!this.current(selected)) return;
        selected.bound = undefined;
        const code = errorCode(error);
        if (error instanceof MobileSessionTransportError || !this.link.connection)
          selected.phase = this.link.connection ? "error" : "disconnected";
        else if (code === sessionUpgradeRequired) selected.phase = "upgrade";
        else if (code === sessionAccessRevoked || this.link.client.isRevoked(sessionId)) {
          selected.phase = listed ? "denied" : "unregistered";
          if (!listed) selected.onUnregistered();
        } else {
          selected.phase = "error";
          selected.unread = this.link.getSnapshot().session?.phase === "failed";
          if (code !== undefined && error instanceof Error) selected.error = error.message;
        }
      } finally {
        if (selected.loading?.token === token) selected.loading = undefined;
        if (this.selected === selected) this.publish();
      }
    })();
    selected.loading = { run, port, token };
    this.publish();
    return run;
  }

  deselect() {
    this.draftTarget = undefined;
    this.suspendSelection();
  }

  suspendSelection() {
    if (!this.selected) return;
    this.selected = undefined;
    this.link.deselect();
    this.publish();
  }

  /** Cached content survives reconnect. Its old binding does not. */
  isBound(sessionId: string) {
    const selected = this.selected;
    return (
      selected?.sessionId === sessionId &&
      selected.phase === "ready" &&
      !!selected.bound &&
      selected.bound === this.link.connection
    );
  }

  /** Read the selected Session again: retry a failed open, or refresh an open one. */
  async refresh(reopen = false) {
    const selected = this.selected;
    if (!selected || selected.registered?.current() === false) return;
    if (selected.phase === "fresh" || selected.phase === "denied") return;
    const port = selected.bound;
    if (selected.phase !== "ready" || !port || port !== this.link.connection)
      return this.load(selected);
    const view = this.link.client.current;
    if (!view) return;
    try {
      await view.refresh({
        reopen,
        retryWhile: () =>
          this.current(selected, port) &&
          selected.bound === port &&
          this.link.client.current === view,
      });
    } catch {
      if (this.current(selected, port)) this.publish();
    }
  }

  /** The retry the transcript offers after a failed open. */
  retry = () => {
    void this.refresh();
  };

  /** Scope is captured on the ready socket before uploads or input. */
  async inputScope(sessionId: string, draftKey?: string): Promise<Scope> {
    if (this.snapshot.status === "upgrade")
      throw new MobileInputNotSent("mobile.notice.protocolMismatch");
    const selected = this.selected;
    const auth = this.auth;
    if (!auth || selected?.sessionId !== sessionId)
      throw new LocalInputError("mobile.notice.chooseSession");
    if (selected.loading) await selected.loading.run;
    if (
      selected !== this.selected ||
      auth !== this.auth ||
      selected.registered?.current() === false
    )
      throw new LocalInputError("mobile.notice.sendConnectionChanged");
    if (selected.phase === "upgrade") throw new LocalInputError("mobile.notice.protocolMismatch");
    const port = this.link.connection;
    const projectId =
      selected.phase === "fresh"
        ? this.draftTarget?.sessionId === sessionId
          ? this.draftTarget.projectId
          : undefined
        : this.snapshot.selection?.projectId;
    if (
      (selected.phase !== "ready" && selected.phase !== "fresh") ||
      !port ||
      !projectId ||
      (selected.phase === "ready" && selected.bound !== port)
    )
      throw new LocalInputError("mobile.notice.sendOffline");
    if (draftKey !== undefined && this.snapshot.draftTarget?.key !== draftKey)
      throw new MobileInputNotSent("mobile.notice.draftSession");
    selected.bound = port;
    selected.scope = { hostId: auth.hostId, projectId, sessionId };
    return selected.scope;
  }

  assertInputScope(scope: Scope) {
    const selected = this.selected;
    const port = this.link.connection;
    if (
      !port ||
      !selected ||
      selected.scope !== scope ||
      selected.bound !== port ||
      (selected.phase !== "ready" && selected.phase !== "fresh") ||
      selected.registered?.current() === false
    )
      throw new MobileInputNotSent("mobile.notice.selectionChanged");
    return port;
  }

  /**
   * Make a model picked here the Session's model, as picking it on the
   * Desktop does, so the Host admits the message that carries it. `expected`
   * is what the Session had when it was picked. Does nothing for a Session
   * that is not registered yet: its first message brings its choices.
   */
  async saveModel(scope: Scope, model: string, expected: string | null) {
    this.assertInputScope(scope);
    const { client } = this.link;
    if (
      this.selected?.phase !== "ready" ||
      !client.hello?.capabilities.methods.includes("session-v2/sessions/updateSettings")
    )
      return;
    const { sessionId } = scope;
    const read = async () => {
      const row = await client.readRow(sessionId);
      return { setting: row.settings.model ?? null, model: sessionRowModel(row) };
    };
    let seen: Awaited<ReturnType<typeof read>>;
    try {
      seen = await read();
    } catch {
      throw new MobileInputNotSent("mobile.notice.modelNotSaved");
    }
    this.assertInputScope(scope);
    if (seen.model === model) return;
    if (seen.model !== expected) throw new MobileModelMoved(seen.model);
    try {
      await client.updateSettings({
        hostId: scope.hostId,
        sessionId,
        operationId: newRequestId(),
        model,
        // The old model's effort says nothing about the new one.
        effort: null,
        // Closes the moment between the read above and this write.
        ...(client.hello.sessionVersion >= 4 && { expectedModel: seen.setting }),
      });
    } catch (error) {
      if (errorCode(error) === sessionDirectoryChanged)
        throw new MobileModelMoved(await read().then((row) => row.model, () => null));
      // A lost answer says nothing about the write: the Session's own row does.
      if ((await read().catch(() => undefined))?.setting !== model) throw new MobileInputNotSent("mobile.notice.modelNotSaved");
    }
    this.assertInputScope(scope);
  }

  /** Upload slots on the scope's socket; `undefined` when the Host takes no work uploads. */
  prepareInputUploads(
    scope: Scope,
    inputId: string,
    uploads: MobileInputAttachmentBatch["uploads"],
    {
      modelKey,
      nativeConnectionId,
    }: Pick<MobileInputAttachmentBatch, "modelKey" | "nativeConnectionId">,
    resumable?: true,
  ) {
    const port = this.assertInputScope(scope);
    if (!this.auth?.uploads) return;
    return this.link
      .prepareAttachments(port, {
        ...scope,
        operationId: inputId,
        inputId,
        uploads,
        ...(resumable && { resumable }),
        ...(modelKey ? { modelKey } : {}),
        ...(nativeConnectionId ? { nativeConnectionId } : {}),
      })
      .then(
        (prepared) => {
          this.assertInputScope(scope);
          return prepared;
        },
        (error: unknown) => {
          if (notSent(error)) throw new MobileInputNotSent("mobile.notice.sendConnectionChanged");
          throw error;
        },
      );
  }

  /** What became of an input that left this phone; `undefined` when none did under this key. */
  async recoverInput(sessionId: string, inputId: string) {
    const key = this.inputs.get(inputId);
    if (!key) return;
    if (key.sessionId !== sessionId || key.hostId !== this.auth?.hostId)
      throw new Error("Reconnect to the same Host and Session to check the input receipt");
    return this.lookupInput(key, this.enqueued.has(inputId));
  }

  /**
   * The same read for a message the caller still holds. The key can be gone
   * already, for example because the queue delivered the message meanwhile.
   */
  checkInput(sessionId: string, inputId: string) {
    const projectId = this.snapshot.selection?.projectId;
    const hostId = this.auth?.hostId;
    if (this.inputs.has(inputId) || !hostId || !projectId || !this.isBound(sessionId))
      return this.recoverInput(sessionId, inputId);
    return this.lookupInput({ hostId, projectId, sessionId, operationId: inputId, inputId }, true);
  }

  /**
   * A queue entry leaves the queue only for a receipt, so the queue is read
   * first. A missing receipt counts only when the queue was read and does not
   * list the input. Nothing here sends it again.
   */
  private async lookupInput(key: SessionInputKey, queued: boolean) {
    let unread: unknown;
    if (queued)
      try {
        const { items } = await this.link.client.queue(key.sessionId, { kind: "read" });
        if (items.some((item) => item.mine && item.inputId === key.inputId)) return "queued";
      } catch (error) {
        // This Host has no queue, so it cannot hold the input.
        if (errorCode(error) !== -32601) unread = error ?? new Error("Session queue unavailable");
      }
    const receipt = await this.link.client.getInputReceipt(key);
    if (receipt.status === "missing" && unread) throw unread;
    if (receipt.status === "accepted") this.accepted(key.sessionId);
    return receipt;
  }

  /** Read an input again although its last answer had settled the question. */
  async recheckInput(scope: Scope, inputId: string, queued: boolean) {
    this.assertInputScope(scope);
    this.inputs.set(inputId, { ...scope, operationId: inputId, inputId });
    if (queued) this.enqueued.add(inputId);
    this.saveInputs();
    return (await this.recoverInput(scope.sessionId, inputId))!;
  }

  /**
   * Hand one input to the Host's queue. Its key is known before `post` can
   * write anything, so a lost answer is looked up like any other input.
   */
  async enqueueInput(scope: Scope, inputId: string, post: () => Promise<void>) {
    this.assertInputScope(scope);
    if (!this.inputs.has(inputId) && this.inputs.size >= MAX_INPUTS)
      throw new Error("Too many Session inputs await confirmation");
    this.inputs.set(inputId, { ...scope, operationId: inputId, inputId });
    this.enqueued.add(inputId);
    try {
      await post();
      this.forgetInput(inputId);
    } catch (error) {
      const code = errorCode(error);
      if (notSent(error) || code === -32602 || code === sessionInputConflict)
        this.forgetInput(inputId);
      if (notSent(error)) throw new MobileInputNotSent("mobile.notice.sendConnectionChanged");
      throw error;
    }
  }

  async submitInput(
    scope: Scope,
    inputId: string,
    input: SessionInput["input"],
    resend = false,
  ) {
    this.assertInputScope(scope);
    // The queue delivers what an unanswered enqueue put there: a first post.
    const prior = this.enqueued.delete(inputId) ? undefined : this.inputs.get(inputId);
    if (prior && (prior.hostId !== scope.hostId || prior.sessionId !== scope.sessionId ||
        prior.projectId !== scope.projectId || prior.operationId !== inputId))
      throw new Error("Input identity conflict");
    if (!prior && this.inputs.size >= MAX_INPUTS)
      throw new Error("Too many Session inputs await confirmation");
    const key: SessionInputKey = { ...scope, operationId: inputId, inputId };
    this.inputs.set(inputId, key);
    const store = this.storage();
    if (store?.persistItem && this.auth) {
      const auth = this.auth;
      try {
        await store.persistItem(
          this.inputStorageKey(auth.hostId, auth.deviceId),
          JSON.stringify(
            [...this.inputs.values()].filter((row) => !this.enqueued.has(row.inputId)),
          ),
        );
      } catch {
        if (!prior) this.forgetInput(inputId);
        throw new MobileInputNotSent("mobile.notice.sendConnectionChanged");
      }
      if (this.auth !== auth || this.inputs.get(inputId) !== key)
        throw new MobileInputNotSent("mobile.notice.sendConnectionChanged");
      this.assertInputScope(scope);
    } else this.saveInputs();
    const first = this.selected?.phase === "fresh";
    if (this.selected && first) this.selected.firstInputId = inputId;
    const admissionPort = this.link.connection;
    try {
      const { receipt } = await this.link.client.submitInput(
        { ...key, channel: "mobile", input }, { previouslyPosted: !!prior, resend },
      );
      if (receipt.status === "accepted" && this.link.connection === admissionPort)
        this.accepted(scope.sessionId, first);
      return receipt;
    } catch (error) {
      const code = errorCode(error);
      if (prior) throw error;
      if (notSent(error)) {
        this.forgetInput(inputId);
        throw new MobileInputNotSent("mobile.notice.sendConnectionChanged");
      }
      if (code !== -32602 && (error as { delivery?: unknown } | null)?.delivery === "not_sent") {
        this.forgetInput(inputId);
        throw new MobileInputNotRegistered("mobile.notice.inputNotRegistered");
      }
      if (code === -32602 || code === sessionInputConflict) this.forgetInput(inputId);
      throw error;
    }
  }

  /** The Host registered a fresh Session with its first input: open it now. */
  private accepted(sessionId: string, first = false) {
    const selected = this.selected;
    const draft = this.draftTarget;
    if (draft?.sessionId === sessionId && draft.authority === this.authorityKey())
      first ||= !draft.registered;
    if (!first) return;
    if (draft?.sessionId === sessionId) draft.registered = true;
    if (selected?.sessionId === sessionId && selected.phase === "fresh") {
      selected.bound = undefined;
      void this.load(selected);
    }
    // An open cannot add a row to the authorized directory. A read issued
    // before admission can miss it, so join that read and check the result.
    const port = this.link.connection;
    const sync = () => {
      if (port === this.link.connection && !this.snapshot.sessions.some((s) => s.sessionId === sessionId))
        void this.refreshCatalog();
    };
    if (this.catalog) void this.catalog.then(sync);
    else sync();
  }

  forgetInput(inputId: string) {
    this.enqueued.delete(inputId);
    if (this.inputs.delete(inputId)) this.saveInputs();
  }

  private inputStorageKey(hostId: string, deviceId: string) {
    return INPUTS_KEY + "." + hostId + "." + deviceId;
  }

  private loadInputs(hostId: string, deviceId: string) {
    this.inputs.clear();
    this.enqueued.clear();
    try {
      const rows: unknown = JSON.parse(
        this.storage()?.getItem(this.inputStorageKey(hostId, deviceId)) ?? "[]",
      );
      if (!Array.isArray(rows) || rows.length > MAX_INPUTS) return;
      for (const row of rows) {
        const key = sessionV3["session-v2/sessions/getInputReceipt"].params.safeParse(row);
        if (key.success && key.data.hostId === hostId) {
          const { inputDigest: _digest, ...stored } = key.data;
          this.inputs.set(stored.inputId, stored);
        }
      }
    } catch {
      // A caller with a retained operation still gets the Host's scoped receipt.
    }
  }

  private saveInputs() {
    const auth = this.auth;
    if (!auth) return;
    try {
      this.storage()?.setItem(
        this.inputStorageKey(auth.hostId, auth.deviceId),
        JSON.stringify([...this.inputs.values()].filter((key) => !this.enqueued.has(key.inputId))),
      );
    } catch {
      // The live connection still retains these keys for read-only recovery.
    }
  }

  /** A catalog detail can coexist with the foreground conversation. */
  openQuickChat = async (sessionId: string, visible: () => boolean) => {
    const selected = this.selected;
    const projectId = this.snapshot.selection?.projectId;
    const bound = () => selected === this.selected && this.isBound(sessionId) &&
      selected?.registered?.current() !== false && this.snapshot.selection?.projectId === projectId;
    if (!selected || !projectId || !bound() || !visible())
      throw new MobileInputNotSent("mobile.notice.chooseSession");
    const panel = await watchQuickChat(this.link.client, { sessionId, projectId }, () => visible() && bound());
    if (panel?.kind !== "open") return panel;
    const { handle, view } = panel;
    const token = Symbol();
    const views = (selected.quickViews ??= new Set<symbol>());
    views.add(token);
    const current = () => views.has(token) && visible() && bound() &&
      handle.connected() && !panel.client.isRevoked(panel.sessionId);
    const check = () => {
      if (!current()) throw new MobileInputNotSent("mobile.notice.selectionChanged");
    };
    return {
      kind: "open" as const, view, current,
      async submit(inputId: string, text: string) {
        check();
        return handle.submit({ operationId: inputId, inputId, text });
      },
      async stop(expectedRunId: string) {
        check();
        return handle.stop(expectedRunId);
      },
      async close() {
        if (views.delete(token)) await handle.close();
      },
    };
  };

  watchRoom(sessionId: string) {
    const client = this.link.client;
    const port = this.link.connection;
    const ready = client.watch(sessionId);
    return {
      ready,
      valid: () => !!port && this.link.connection === port && !client.isRevoked(sessionId),
      close: () => {
        if (client.selectedSessionId !== sessionId) client.close(sessionId);
      },
    };
  }

  get connected() {
    return !!this.link.connection;
  }

  private view(turnId?: string) {
    const selected = this.selected;
    const view = this.link.client.current;
    if (
      !selected ||
      selected.phase !== "ready" ||
      !view ||
      this.link.getSnapshot().selected !== selected.sessionId ||
      (turnId !== undefined && !view.state.turns.some((turn) => turn.turnId === turnId))
    )
      throw new Error("Session Item unavailable");
    return view;
  }

  listItems = (sessionId: string, parentItemId?: string, cursor?: string) => {
    if (!this.isBound(sessionId)) throw new Error("Session unavailable");
    return this.view().listItems({ parentItemId, cursor, deferOutput: true });
  };

  subAgents = (sessionId: string) => {
    if (!this.isBound(sessionId)) throw new Error("Session unavailable");
    return this.view().subAgents();
  };

  /** Load one turn's items, results deferred. */
  expand = async (turnId: string) => {
    await this.view(turnId).expand(turnId);
  };

  collapse = async (turnId: string) => {
    await this.view(turnId).collapse(turnId);
  };

  loadLatest = async () => {
    await this.view().latest();
  };

  loadEarlier = async () => {
    const view = this.view();
    if (view.state.hasOlder) await view.older();
  };

  readRange: SessionView["readRange"] = (turnId, itemId, range) =>
    this.view(turnId).readRange(turnId, itemId, range);

  /** Expand a visible message on demand, pinned to this view for every part. */
  readMessage = async (item: SessionItem) => {
    const selected = this.selected;
    const view = this.view(item.turnId);
    const result = await readHubField(view.readRange.bind(view), item, "text");
    if (
      result.status === "ok" &&
      selected &&
      this.current(selected) &&
      this.view(item.turnId) === view &&
      view.state.visibleItems.includes(item) &&
      (item.type === "agentMessage" || item.type === "userMessage")
    ) {
      (selected.messages ??= new WeakMap()).set(item, { ...item, text: { text: result.text } });
      this.publish();
    }
    return result;
  };

  /** The complete item, read from the Host journal. */
  readItem = async (turnId: string, itemId: string): Promise<SessionItem> => {
    const view = this.view(turnId);
    const { data } = await view.readItems({ turnId, itemIds: [itemId] });
    const item = data.find((candidate) => candidate.itemId === itemId);
    if (!item) throw new Error("Session Item unavailable");
    return item;
  };

  readFile = async (
    item: WorkItemAddress,
    workspace: string,
    target: string,
  ): Promise<MobileFilePreview | { status: "upgrade" }> => {
    const auth = this.auth;
    const port = this.link.connection;
    const selected = this.selected;
    const projectId = this.snapshot.selection?.projectId;
    const unavailable = { status: "unavailable" } as const;
    if (!port || !auth || !projectId || !this.isBound(item.sessionId)) return unavailable;
    if (!auth.files) return { status: "upgrade" };
    try {
      const result = await port.readFile({
        ...item,
        hostId: auth.hostId,
        projectId,
        workspace,
        target,
      });
      return this.selected === selected && this.auth === auth && this.isBound(item.sessionId)
        ? result
        : unavailable;
    } catch (error) {
      // The Host no longer lets this phone read the Session's workspace.
      return errorCode(error) === -32010 ? { status: "denied" } : unavailable;
    }
  };
}
