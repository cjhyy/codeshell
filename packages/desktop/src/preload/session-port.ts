import {
  SessionNegotiation,
  unassignedSessionProject,
  isSessionHistoryReadMethod,
  sessionAttachmentParamsV3,
  sessionQuickChatInput,
  sessionV3,
  type SessionDirectoryEntry,
  type SessionInput,
  type SessionInputKey,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
  negotiateSessionVersion,
} from "@cjhyy/code-shell-core/session-v2";
import {
  QueueRetries,
  RevokedSessions,
  SessionInputFeatures,
  type Hello,
  type Notice,
} from "@cjhyy/code-shell-session-client";
import {
  desktopSessionAttachmentBytes,
  type SessionAttachmentReply,
  type SessionRequest,
  type SessionReply,
} from "../shared/session-transport.js";
import { DesktopHostErrors, type DesktopHostDelivery } from "../shared/desktop-host-protocol.js";
import { withCurrentProjection } from "../shared/current-projection.js";
import { draftTarget, isOrdinaryWorkInput } from "../main/desktop-host/work-input-fields.js";
import { memorySessionInputAttempts, type SessionInputAttempts } from "./session-input-attempts.js";
import {
  assertScope,
  deliverSessionInput,
  inputFailure,
  inputSlot,
  type Attempt,
  type Lookup,
} from "./session-input-delivery.js";

const quickOpen = "session-v2/sessions/openQuickChat";
const quickClose = "session-v2/sessions/closeQuickChat";
const stop = "session-v2/sessions/stop";
type QuickView = Extract<SessionV3Result<typeof quickOpen>, { kind: "open" }>;
const submit = "session-v2/sessions/submitInput",
  receipt = "session-v2/sessions/getInputReceipt";
const directory = "session-v2/sessions/subscribeDirectory",
  subscribe = "session-v2/sessions/subscribe";
const unsubscribe = "session-v2/sessions/unsubscribe",
  unsubscribeDirectory = "session-v2/sessions/unsubscribeDirectory";
type Watch = {
  sessionId?: string;
  projectId?: string;
  epoch?: string;
  retired?: boolean;
  version?: number;
  earlyLink?: {
    subscriptionId: string;
    epoch?: string;
    link: SessionDirectoryEntry["link"];
  };
};
type Route = {
  projectId: string;
  writable: boolean;
  room: boolean;
  // A project revision and a global commit sequence are incomparable.
  version: number;
  global?: boolean;
  locked?: boolean;
};
const invalid = () => inputFailure(-32602, "Invalid Session request");
const unavailable = () => inputFailure(-32601, "Session method unavailable");
const revoked = () => inputFailure(DesktopHostErrors.revoked, "Session access revoked");
const malformed = () => inputFailure(-32603, "Invalid Session response");
type Check = () => void;
export type SessionExchange = (
  method: SessionV3Method,
  params: Record<string, unknown>,
  check: Check,
) => Promise<unknown>;

// Accept only the exact public reply. Anything else, including a private
// field or a frame past the per-attachment cap, is withheld from the page.
function attachmentReply(value: unknown): SessionAttachmentReply {
  const failed = { status: "unavailable" } as const;
  if (!value || typeof value !== "object" || Array.isArray(value)) return failed;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort().join();
  if (
    keys === "status" &&
    (v.status === "missing" || v.status === "denied" || v.status === "unavailable")
  )
    return { status: v.status };
  if (
    keys !== "bytes,mime,name,status" ||
    v.status !== "ok" ||
    !(v.bytes instanceof Uint8Array) ||
    v.bytes.byteLength > desktopSessionAttachmentBytes ||
    typeof v.name !== "string" ||
    !v.name ||
    v.name.length > 1024 ||
    typeof v.mime !== "string" ||
    !v.mime ||
    v.mime.length > 256
  )
    return failed;
  return { status: "ok", name: v.name, mime: v.mime, bytes: v.bytes };
}

function errorCode(e: unknown) {
  return e &&
    typeof e === "object" &&
    "code" in e &&
    typeof e.code === "number" &&
    Number.isSafeInteger(e.code)
    ? e.code
    : -32603;
}

type DraftLabel = { projectId: string; requested: boolean };
type DraftGrant = { draftId?: string; pending?: Promise<string> };

// Keep only the routing proof, never a second copy of the directory or history.
// A receipt may instead use a previously persisted, exact input scope.
export class SessionInputScopes {
  private host?: string;
  private generation?: number;
  // This object lives for one workbench listener. Only local draft addresses
  // survive a transport change, never a grant or an in-flight preparation.
  readonly drafts = new Map<string, DraftLabel>();
  private projects = new Map<string, Route>();
  // A display id alone cannot identify a chat after switching Hosts.
  // These pins can only deny a route. Every port must establish fresh grants.
  private owners = new Map<string, string>();
  pin(id: string) {
    const previous = this.owners.get(id);
    if (!this.host || (previous && previous !== this.host)) throw revoked();
    this.owners.set(id, this.host);
  }
  bind(host: string, generation: number) {
    if (this.host !== host || this.generation !== generation) this.drafts.clear();
    this.generation = generation;
    this.projects.clear();
    this.host = host;
  }
  // Only an open establishes identity. Archiving suspends that proof;
  // deletion, a project change or revocation destroys it.
  open(row: SessionDirectoryEntry, floor: number) {
    if (row.parentSessionId !== undefined) return this.revoke(row.sessionId);
    if (!this.owners.has(row.sessionId)) this.owners.set(row.sessionId, row.hostId);
    const prior = this.projects.get(row.sessionId);
    this.projects.set(row.sessionId, {
      projectId: row.projectId,
      room: row.source.origin === "cli-room",
      writable: this.writable(row),
      locked: row.source.origin === "cli-room"
        ? prior?.projectId === row.projectId && prior.locked
        : row.link === "occupied" || row.link === "observing",
      version: prior?.projectId === row.projectId ? Math.max(prior.version, floor) : floor,
    });
  }
  private writable(row: SessionDirectoryEntry) {
    // A work Session can be unlocked by a live status alone. Archive and
    // CLI room grants still require an authoritative directory/open decision.
    return row.archivedAt === undefined && row.link !== "observing" &&
      (row.source.origin !== "cli-room" || row.link !== "occupied");
  }
  observe(row: SessionDirectoryEntry, version: number, source: "project" | "global" | "receipt") {
    const route = this.projects.get(row.sessionId);
    if (!route) return;
    if (route.projectId !== row.projectId || row.parentSessionId !== undefined) {
      this.revoke(row.sessionId);
      return;
    }
    if (source !== "global") {
      if (version <= route.version) return;
      // Global observations have no comparable project version. The
      // client's existing row confirmation supplies the authoritative read.
      if (source === "receipt" && route.global) return;
      route.version = version;
    }
    route.global = source === "global";
    route.writable = this.writable(row);
    if (!route.room && row.link === "occupied") route.locked = true;
  }
  removed(id: string, projectId: string | undefined, version: number) {
    const route = this.projects.get(id);
    if (route && (!projectId || (projectId === route.projectId && version >= route.version)))
      this.revoke(id);
  }
  status(id: string, link: SessionDirectoryEntry["link"]) {
    const route = this.projects.get(id);
    if (route && (link !== undefined || !route.room)) route.locked = link === "observing" || link === "occupied";
  }
  revokeProject(projectId: string) {
    for (const [id, route] of this.projects)
      if (projectId === route.projectId) this.projects.delete(id);
  }
  revoke(id?: string) {
    if (id === undefined) {
      this.projects.clear();
      this.drafts.clear();
    } else {
      this.projects.delete(id);
      this.drafts.delete(id);
    }
  }
  key(sessionId: string, inputId: string): SessionInputKey {
    const route = this.projects.get(sessionId);
    if (!this.host || !route?.writable || route.locked) throw invalid();
    return {
      hostId: this.host,
      projectId: route.projectId,
      sessionId,
      inputId,
      operationId: inputId,
    };
  }
  check(key: SessionInputKey) {
    const route = this.projects.get(key.sessionId);
    if (!route?.writable || route.locked) throw invalid();
    if (route.projectId !== key.projectId || key.hostId !== this.host) throw revoked();
  }
}

/** One immutable physical binding. No call is routed through a mutable "latest" port. */
export class DesktopSessionPort {
  private negotiation = new SessionNegotiation();
  private readonly retries = new QueueRetries();
  private hello?: Hello;
  private initializing = false;
  private closed = false;
  private watches = new Map<string, Watch>();
  // One revision per listed project on this port, even with a global
  // subscription or no push. A page can predate the first open, and
  // a global sequence is never a project revision.
  private pageVersions = new Map<string, number>();
  // Early notifications are buffered by SessionClient.offer. Allow them
  // across the bridge only while proposing a watch of the same kind.
  private offering = new Set<Watch>();
  // Only in-flight reads consume a slot. Retiring a view cancels its whole
  // set, never just the most recent read and never another session's reads.
  private reading = new Set<Watch>();
  readonly retireSession = (id: string) => {
    if (this.closed || typeof id !== "string") return;
    for (const read of this.reading) if (read.sessionId === id) read.retired = true;
    for (const watch of this.watches.values()) if (watch.sessionId === id) watch.retired = true;
  };
  constructor(
    private readonly generation: number | undefined,
    private readonly send: SessionExchange,
    private readonly attempts: SessionInputAttempts,
    private readonly scopes: SessionInputScopes,
    private readonly denied: RevokedSessions,
    private readonly sendAttachment?: (params: Record<string, unknown>) => Promise<unknown>,
  ) {}

  // Originals leave the shared read slots to history. A page can hold at
  // most two on this port; a later click supersedes in the renderer.
  private attachmentReads = 0;
  readonly readAttachment = async (address: unknown): Promise<SessionAttachmentReply> => {
    const parsed = sessionAttachmentParamsV3.safeParse(address);
    const hello = this.hello;
    if (
      !parsed.success ||
      this.closed ||
      !hello ||
      !this.sendAttachment ||
      !this.negotiation.readGrant("session-v2/items/read") ||
      this.attachmentReads >= 2
    )
      return { status: "unavailable" };
    const p = parsed.data;
    if (p.hostId !== hello.hostId || this.denied.has(p.sessionId)) return { status: "denied" };
    const read: Watch = { sessionId: p.sessionId };
    const check = () => {
      if (this.closed || hello !== this.hello || read.retired) throw unavailable();
      if (this.denied.has(p.sessionId)) throw revoked();
    };
    this.attachmentReads++;
    this.reading.add(read);
    try {
      const reply = await this.sendAttachment(p);
      check();
      return attachmentReply(reply);
    } catch (e) {
      return { status: errorCode(e) === DesktopHostErrors.revoked ? "denied" : "unavailable" };
    } finally {
      this.attachmentReads--;
      this.reading.delete(read);
    }
  };

  private async exchange(method: SessionV3Method, params: Record<string, unknown>, check: Check) {
    try {
      return await this.send(method, params, check);
    } catch (error) {
      // The Host may deny a pending call before its access notice arrives.
      // A control denial can refer to the turn owner alone. Older Hosts
      // also used -32010 for a stale draft or child grant. A denied read
      // or accessRevoked still retires the session.
      const parentGrant = method !== "session-v2/sessions/control" && method !== "session-v2/sessions/queue" &&
        method !== "session-v2/sessions/resolveWriter" && method !== quickOpen && method !== quickClose &&
        method !== "session-v2/sessions/prepareDraft" && method !== "session-v2/sessions/discardDraft";
      if (!this.closed && parentGrant && errorCode(error) === DesktopHostErrors.revoked) {
        if (method === subscribe || isSessionHistoryReadMethod(method)) check();
        if (typeof params.sessionId === "string") this.revoke(params.sessionId);
        else if (typeof params.projectId === "string") this.scopes.revokeProject(params.projectId);
      }
      throw error;
    }
  }

  // A one-page read shares the workbench handshake. It never installs a
  // receiver or changes which history/directory subscriptions are active.
  listProject(projectId: string, limit: number) {
    if (!this.hello) return;
    return this.run("session-v2/sessions/list", { hostId: this.hello.hostId, projectId, limit });
  }

  private features?: SessionInputFeatures;
  private readonly quickViews = new Map<string, QuickView>();
  private readonly quickAttempts = new Map<string, SessionInputAttempts>();

  private checkQuickChild(sessionId: string, projectId: string, ref?: string) {
    for (const view of this.quickViews.values()) {
      if (view.childSessionId === sessionId && view.projectId === projectId &&
          (ref === undefined || ref === view.ref) && !this.denied.has(view.sessionId))
        return;
    }
    throw revoked();
  }

  private detachQuickView(view: QuickView) {
    this.quickViews.delete(view.viewId);
    for (const other of this.quickViews.values())
      if (other.childSessionId === view.childSessionId) return;
    this.quickAttempts.delete(view.childSessionId);
    this.retireSession(view.childSessionId);
    this.scopes.revoke(view.childSessionId);
  }

  private async quickCommand(
    method: typeof quickOpen | typeof quickClose | typeof stop,
    params: unknown,
    check: Check,
  ) {
    if (!(await this.features?.capabilities())?.quickChat) throw unavailable();
    check();
    if (method === quickOpen) {
      const p = sessionV3[method].params.parse(params);
      const draft = await this.workDraft(p.sessionId, p.projectId);
      if (p.draftId && p.draftId !== draft?.draftId && !p.ref) throw revoked();
      check();
      const request = { ...p, ...(draft && { draftId: draft.draftId }) };
      const asked = this.denied.mark;
      const result = sessionV3[method].result.parse(await this.exchange(method, request, check));
      check();
      if (result.kind === "open") {
        if (result.hostId !== p.hostId || result.projectId !== p.projectId ||
            result.sessionId !== p.sessionId || (p.ref && result.ref !== p.ref) ||
            this.quickViews.has(result.viewId) ||
            !this.denied.readmit(result.childSessionId, asked)) throw revoked();
        this.quickViews.set(result.viewId, result);
        if (!this.quickAttempts.has(result.childSessionId))
          this.quickAttempts.set(result.childSessionId, memorySessionInputAttempts());
      }
      return result;
    }
    if (method === quickClose) {
      const p = sessionV3[method].params.parse(params);
      const view = this.quickViews.get(p.viewId);
      if (!view || view.ref !== p.ref || view.sessionId !== p.sessionId || view.projectId !== p.projectId)
        throw revoked();
      this.detachQuickView(view);
      return sessionV3[method].result.parse(await this.exchange(method, p, check));
    }
    const p = sessionV3[method].params.parse(params);
    if (!p.target) throw unavailable();
    const ref = p.target.ref;
    const current = () => {
      check();
      this.checkQuickChild(p.sessionId, p.projectId, ref);
    };
    current();
    return sessionV3[method].result.parse(await this.exchange(method, p, current));
  }

  private readonly grants = new WeakMap<DraftLabel, DraftGrant>();

  // A synchronous local label keeps rendering independent of Host latency.
  // It never authorizes a send until this connection has obtained its grant.
  createDraftId(projectId?: string | null) {
    if (this.closed || !this.hello || !this.negotiation.readGrant("session-v2/sessions/open"))
      throw unavailable();
    const id = "s-" + Date.now().toString(36) + "-" + crypto.randomUUID();
    this.scopes.pin(id);
    this.scopes.drafts.set(id, { projectId: projectId ?? unassignedSessionProject, requested: false });
    return id;
  }
  async workDraft(id: string, projectId: unknown) {
    if (this.closed || this.denied.has(id)) throw revoked();
    const draft = this.scopes.drafts.get(id);
    if (!draft) return;
    if (draft.projectId !== (projectId ?? unassignedSessionProject)) throw revoked();
    const hello = this.hello;
    if (!hello?.capabilities.ordinaryInput || !this.features) throw unavailable();
    const current = () => {
      if (this.closed || this.denied.has(id) || this.scopes.drafts.get(id) !== draft) throw revoked();
    };
    const grant: DraftGrant = this.grants.get(draft) ?? {};
    this.grants.set(draft, grant);
    grant.pending ??= this.features.draft(draft.projectId, id)
      .then(({ draftId }) => {
        current();
        return grant.draftId = draftId;
      }).catch((error) => {
        grant.pending = undefined;
        throw error;
      });
    const draftId = await grant.pending;
    current();
    return { hostId: hello.hostId, projectId: draft.projectId, draftId };
  }
  /** A local-only draft never reached Host. If preparation is in flight,
   * wait for its proof before deciding what may be discarded. */
  async discardDraft(sessionId: string) {
    const draft = this.scopes.drafts.get(sessionId);
    const hello = this.hello;
    if (!draft || !hello) throw revoked();
    const current = () => {
      if (this.closed || this.hello !== hello || this.scopes.drafts.get(sessionId) !== draft ||
          this.denied.has(sessionId)) throw revoked();
    };
    current();
    if (draft.requested) {
      const renewed = await this.workDraft(sessionId, draft.projectId);
      current();
      if (!renewed) throw revoked();
      const { draftId } = renewed;
      const method = "session-v2/sessions/discardDraft";
      const scope = { hostId: hello.hostId, projectId: draft.projectId, sessionId, draftId };
      const reply = await this.exchange(method, scope, current);
      sessionV3[method].result.parse(reply);
      current();
    }
    this.revoke(sessionId);
  }

  startExternal(id: unknown) {
    if (this.closed || !this.hello || typeof id !== "string" || this.denied.has(id))
      throw revoked();
    this.scopes.pin(id);
    this.scopes.drafts.delete(id);
  }

  // Check the target on this physical port even for an immediate follow-up.
  // This read belongs to the command, independent of view retirement.
  async workKey(sessionId: string, inputId: string) {
    if (!this.hello || this.generation === undefined) throw unavailable();
    this.scopes.pin(sessionId);
    const { session } = await this.run(
      "session-v2/sessions/open",
      {
        hostId: this.hello.hostId,
        sessionId,
        initialTurnsPage: { itemsView: "notLoaded", limit: 1 },
      },
      undefined,
      { commandRead: true },
    );
    const key = this.scopes.key(sessionId, inputId);
    if (this.closed || session.projectId !== key.projectId) throw revoked();
    return key;
  }
  close() {
    this.closed = true;
    this.retries.clear();
    this.quickViews.clear();
    this.quickAttempts.clear();
    for (const [id, watch] of this.watches) this.release(id, watch);
    this.watches.clear();
    this.pageVersions.clear();
  }
  private release(subscriptionId: string, watch: Watch) {
    if (!this.hello) return;
    const method = watch.sessionId ? unsubscribe : unsubscribeDirectory;
    if (!this.negotiation.readGrant(method)) return;
    void this.exchange(method, { hostId: this.hello.hostId, subscriptionId }, () => {}).catch(
      () => {},
    );
  }
  revoke(id: string) {
    this.retries.clear(id);
    for (const view of this.quickViews.values())
      if (id === view.sessionId || id === view.childSessionId) this.detachQuickView(view);
    this.scopes.revoke(id);
    this.denied.add(id);
  }
  accepts(n: Notice) {
    if (this.closed || !this.hello) return false;
    const host = this.hello.hostId;
    const watch = this.watches.get(n.params.subscriptionId);
    // Let the shared client detect an epoch gap without applying stale
    // removals to this port's input authorization.
    const stale = watch && n.epoch !== undefined && watch.epoch !== n.epoch;
    const matches = (check: (w: Watch) => boolean) =>
      watch
        ? !watch.retired && check(watch)
        : [...this.offering].some((w) => !w.retired && check(w));
    if (n.method === "session-v2/session/upserted" || n.method === "session-v2/session/removed") {
      if (!this.negotiation.readGrant(directory)) return false;
      const row = "session" in n.params ? n.params.session : undefined;
      if (!matches((w) => !w.sessionId && (!row || !w.projectId || w.projectId === row.projectId)))
        return false;
      const current = watch && !stale && n.params.directoryVersion >= (watch.version ?? 0);
      if ("session" in n.params) {
        if (n.params.session.hostId !== host || this.denied.has(n.params.session.sessionId))
          return false;
        if (current)
          this.scopes.observe(
            n.params.session,
            n.params.directoryVersion,
            watch.projectId ? "project" : "global",
          );
      } else {
        if (n.params.hostId !== host) return false;
        if (current)
          this.scopes.removed(n.params.sessionId, watch.projectId, n.params.directoryVersion);
      }
      if (current) watch.version = n.params.directoryVersion;
      return true;
    }
    const id =
      n.method === "session-v2/session/status"
        ? n.params.status.sessionId
        : n.method === "session-v2/session/unsubscribed"
          ? n.params.sessionId
          : undefined;
    if (
      !this.negotiation.readGrant(subscribe) ||
      !matches((w) => !!w.sessionId && (!id || id === w.sessionId) && !this.denied.has(w.sessionId))
    )
      return false;
    if (n.method === "session-v2/session/status" && !stale) {
      const { sessionId, link } = n.params.status;
      if (watch) this.scopes.status(sessionId, link);
      // Only keep the link decision while awaiting the subscription id.
      // The shared client buffers and applies the full status.
      else
        for (const offer of this.offering)
          if (!offer.retired && offer.sessionId === sessionId)
            offer.earlyLink = { subscriptionId: n.params.subscriptionId, epoch: n.epoch, link };
    }
    if (n.method === "session-v2/session/unsubscribed" && watch && !stale) {
      this.watches.delete(n.params.subscriptionId);
      if (n.params.reason === "revoked") this.revoke(n.params.sessionId);
      if (n.params.reason === "removed") this.scopes.revoke(n.params.sessionId);
    }
    return true;
  }

  readonly request: SessionRequest = async <M extends SessionV3Method>(
    method: M,
    params: SessionV3Params<M>,
  ): Promise<SessionReply<M>> => {
    try {
      return { ok: true, result: await this.run(method, params) };
    } catch (e) {
      const code = errorCode(e);
      if (method !== submit) return { ok: false, code };
      const delivery =
        e && typeof e === "object" && "delivery" in e && e.delivery === "unknown"
          ? "unknown"
          : "not_sent";
      return { ok: false, code, delivery };
    }
  };

  async run<M extends SessionV3Method>(
    method: M,
    params: SessionV3Params<M>,
    prior?: Attempt,
    options: { commandRead?: boolean; beforeSubmit?: Check } = {},
  ): Promise<SessionV3Result<M>> {
    if (this.closed) throw revoked();
    if (typeof method !== "string" || !Object.hasOwn(sessionV3, method)) throw unavailable();
    const parsed = sessionV3[method].params.safeParse(params);
    if (!parsed.success) throw invalid();
    const p = parsed.data;
    if ("sessionVersions" in p) {
      if (!p.sessionVersions.every((offer) => negotiateSessionVersion([offer]))) throw invalid();
      if (this.initializing || this.hello) throw unavailable();
      this.initializing = true;
      const finish = this.negotiation.begin(p);
      let reply: unknown;
      try {
        reply = await this.exchange("initialize", p, () => {
          if (this.closed) throw revoked();
        });
      } finally {
        this.initializing = false;
      }
      if (this.closed) throw revoked();
      const result = sessionV3.initialize.result.safeParse(reply);
      if (!result.success) throw malformed();
      const hello = result.data;
      if (!finish(hello)) throw revoked();
      const caps = hello.capabilities;
      caps.methods = caps.methods.filter((m) => this.negotiation.readGrant(m));
      if (!p.inputReceipts) delete caps.inputReceipts;
      if (!p.ordinaryInput || !caps.inputReceipts) delete caps.ordinaryInput;
      if (this.generation !== undefined) this.scopes.bind(hello.hostId, this.generation);
      this.hello = hello;
      this.features = new SessionInputFeatures(hello.hostId, async (method, params) => {
        const check = () => {
          if (this.closed || this.hello !== hello ||
              ("sessionId" in params && (this.denied.has(params.sessionId) || !this.scopes.drafts.has(params.sessionId))))
            throw revoked();
        };
        check();
        // A capabilities probe does not create a Host draft. Once preparation
        // can have reached the Host, even a lost reply needs a proven discard.
        if ("sessionId" in params) this.scopes.drafts.get(params.sessionId)!.requested = true;
        const reply = await this.exchange(method, params, check);
        check();
        return sessionV3[method].result.parse(reply) as SessionV3Result<typeof method>;
      });
      return hello as SessionV3Result<M>;
    }
    const hello = this.hello;
    if (!hello || !this.negotiation.methodAvailable(method)) throw unavailable();
    if (p.hostId !== hello.hostId) throw revoked();
    const grant = this.negotiation.readGrant(method);
    const read: Watch | undefined =
      !options.commandRead &&
      (method === subscribe || isSessionHistoryReadMethod(method)) &&
      "sessionId" in p &&
      typeof p.sessionId === "string"
        ? { sessionId: p.sessionId }
        : undefined;
    const check = () => {
      if (this.closed || hello !== this.hello || read?.retired)
        throw inputFailure(DesktopHostErrors.reconnecting, "Session port retired");
      if ("sessionId" in p && typeof p.sessionId === "string" && this.denied.has(p.sessionId))
        throw revoked();
    };
    check();
    if (method === "session-v2/sessions/queue") {
      const request = sessionV3[method].params.parse(p);
      const reply = await this.exchange(method, request, check);
      check();
      const result = sessionV3[method].result.parse(reply);
      if (result.hostId !== request.hostId || result.sessionId !== request.sessionId) throw malformed();
      this.retries.observe(request.action, result);
      return result as SessionV3Result<M>;
    }
    if (method === "session-v2/sessions/resolveWriter" ||
        method === "session-v2/sessions/control" ||
        method === "session-v2/sessions/runtimeCapabilities") {
      const request = sessionV3[method].params.parse(p);
      const target = "target" in request ? request.target : request;
      const current = () => {
        check();
        if ("sessionId" in target && this.denied.has(target.sessionId)) throw revoked();
      };
      current();
      // Only retry a pure preview on this port. A null capability is an
      // authoritative answer, and even a failed control may have acted.
      const requestOnce = () => this.exchange(method, request, current);
      const reply = method === "session-v2/sessions/runtimeCapabilities"
        ? await withCurrentProjection(current, requestOnce, [
            DesktopHostErrors.requestLimit, DesktopHostErrors.reconnecting,
          ])
        : await requestOnce();
      current();
      return sessionV3[method].result.parse(reply) as SessionV3Result<M>;
    }
    if (method === "session-v2/sessions/inputCapabilities" && this.features)
      return await this.features.capabilities() as SessionV3Result<M>;
    if (method === "session-v2/sessions/prepareDraft") {
      const update = sessionV3[method].params.parse(p);
      if (!("settings" in update) || update.draftId) throw invalid();
      const draft = await this.workDraft(update.sessionId, update.projectId);
      if (!draft) throw revoked();
      check();
      const reply = await this.exchange(method, { ...update, draftId: draft.draftId }, check);
      check();
      const result = sessionV3[method].result.parse(reply);
      const label = this.scopes.drafts.get(update.sessionId);
      if (!label || result.draftId !== draft.draftId ||
          this.grants.get(label)?.draftId !== draft.draftId) throw revoked();
      return result as SessionV3Result<M>;
    }
    if (method === quickOpen || method === quickClose || method === stop)
      return await this.quickCommand(method, p, check) as SessionV3Result<M>;
    if (method === submit || method === receipt) {
      // Only the internal workbench caller can supply its already observed
      // claim. Reposting it requires a separately witnessed queue retry.
      if (
        !hello.capabilities.inputReceipts ||
        (method === submit && !prior && !hello.capabilities.ordinaryInput)
      )
        throw unavailable();
      return (await this.input(
        method,
        p as SessionInput | Lookup,
        check,
        prior,
        options.beforeSubmit,
      )) as SessionV3Result<M>;
    }
    if (!grant) throw unavailable();
    if (
      method === "session-v2/sessions/updateSettings" &&
      "sessionId" in p &&
      typeof p.sessionId === "string"
    )
      this.scopes.pin(p.sessionId);
    const { maxTurnsPage, maxItemsPage } = hello.capabilities;
    if (method === "session-v2/sessions/open") {
      const page = (p as SessionV3Params<"session-v2/sessions/open">).initialTurnsPage;
      if ((page?.limit ?? 0) > maxTurnsPage) throw invalid();
    }
    if (
      "limit" in p &&
      typeof p.limit === "number" &&
      ((method === "session-v2/turns/list" && p.limit > maxTurnsPage) ||
        (method === "session-v2/items/list" && p.limit > maxItemsPage))
    )
      throw invalid();
    const offer: Watch | undefined =
      method === subscribe
        ? read
        : method === directory
          ? {
              ...("projectId" in p &&
                typeof p.projectId === "string" && { projectId: p.projectId }),
            }
          : undefined;
    if ("subscriptionId" in p && typeof p.subscriptionId === "string") {
      const watch = this.watches.get(p.subscriptionId);
      if (!watch || !!watch.sessionId !== (method === unsubscribe)) throw unavailable();
      this.watches.delete(p.subscriptionId);
    }
    if (read) this.reading.add(read);
    if (offer) this.offering.add(offer);
    const asked = this.denied.mark;
    let result: unknown;
    try {
      result = await this.exchange(method, p, check);
    } finally {
      if (read) this.reading.delete(read);
      if (offer) this.offering.delete(offer);
    }
    if (offer) {
      const ack = sessionV3[offer.sessionId ? subscribe : directory].result.parse(result);
      try {
        check();
      } catch (e) {
        this.release(ack.subscriptionId, offer);
        throw e;
      }
      const { earlyLink, ...watch } = offer;
      if (
        watch.sessionId &&
        earlyLink?.subscriptionId === ack.subscriptionId &&
        (earlyLink.epoch === undefined || earlyLink.epoch === ack.epoch)
      )
        this.scopes.status(watch.sessionId, earlyLink.link);
      this.watches.set(ack.subscriptionId, {
        ...watch,
        epoch: ack.epoch,
        ...("directoryVersion" in ack && { version: ack.directoryVersion }),
      });
    }
    check();
    if (!this.negotiation.acceptsResult(method, result, grant)) throw revoked();
    this.checkAddress(method, p, result as SessionV3Result<M>, asked);
    return result as SessionV3Result<M>;
  }

  private checkAddress(
    method: SessionV3Method,
    p: Record<string, unknown>,
    result: SessionV3Result<SessionV3Method>,
    asked: number,
  ) {
    if ("hostId" in result && result.hostId !== p.hostId) throw malformed();
    if ("sessions" in result) {
      if (
        result.projectId !== p.projectId ||
        result.sessions.some((s) => s.projectId !== p.projectId || s.hostId !== p.hostId)
      )
        throw malformed();
      if (typeof p.limit === "number" && result.sessions.length > p.limit) throw malformed();
      result.sessions = result.sessions.filter((s) => this.denied.readmit(s.sessionId, asked));
      this.pageVersions.set(
        result.projectId,
        Math.max(this.pageVersions.get(result.projectId) ?? -1, result.directoryVersion),
      );
      for (const row of result.sessions)
        this.scopes.observe(row, result.directoryVersion, "project");
    }
    if ("session" in result) {
      if (result.session.hostId !== p.hostId || result.session.sessionId !== p.sessionId)
        throw malformed();
      if ("turns" in result) {
        const page = (p as SessionV3Params<"session-v2/sessions/open">).initialTurnsPage;
        if (result.turns.length > (page?.limit ?? this.hello!.capabilities.maxTurnsPage))
          throw malformed();
      }
      this.scopes.drafts.delete(result.session.sessionId);
      if ("directoryVersion" in result)
        this.scopes.observe(result.session, result.directoryVersion, "receipt");
      else {
        const watch = [...this.watches.values()].find(
          (w) => w.projectId === result.session.projectId,
        );
        this.scopes.open(
          result.session,
          Math.max(watch?.version ?? -1, this.pageVersions.get(result.session.projectId) ?? -1),
        );
      }
    }
    if (
      "data" in result &&
      (method === "session-v2/turns/list" || method === "session-v2/items/list")
    ) {
      const caps = this.hello!.capabilities;
      const max = method === "session-v2/turns/list" ? caps.maxTurnsPage : caps.maxItemsPage;
      if (result.data.length > (typeof p.limit === "number" ? p.limit : max)) throw malformed();
    }
    if (method === "session-v2/items/list") {
      const { data } = result as SessionV3Result<"session-v2/items/list">;
      if (
        data.some(
          (i) =>
            (p.turnId !== undefined && i.turnId !== p.turnId) || i.parentItemId !== p.parentItemId,
        )
      )
        throw malformed();
    }
    if (method === "session-v2/items/read") {
      const { data, missing, range } = result as SessionV3Result<"session-v2/items/read">;
      const req = p as SessionV3Params<"session-v2/items/read">;
      const ids = new Set(missing);
      if (data.some((i) => i.turnId !== req.turnId || ids.has(i.itemId))) throw malformed();
      const present = req.itemIds.filter((id) => !ids.has(id)),
        absent = req.itemIds.filter((id) => ids.has(id));
      if (
        present.length !== data.length ||
        absent.length !== missing.length ||
        data.some((i, index) => i.itemId !== present[index]) ||
        missing.some((id, index) => id !== absent[index]) ||
        !!range !== !!req.range ||
        (range?.status === "ok" &&
          (range.offset !== req.range?.offset ||
            range.field !== req.range.field ||
            new TextEncoder().encode(range.text).length > req.range.length))
      )
        throw malformed();
    }
  }

  private async input(
    method: typeof receipt | typeof submit,
    p: SessionInput | Lookup,
    check: Check,
    observed?: Attempt,
    beforeSubmit?: Check,
  ) {
    const slot = inputSlot(p);
    const quick = p.sessionId.startsWith("qchat-");
    const attempts = quick ? this.quickAttempts.get(p.sessionId) : this.attempts;
    if (!attempts) throw revoked();
    const prior = observed ?? (await attempts.get(slot));
    // The transcript id names the durable slot. The operation id is an
    // independent part of its immutable receipt scope.
    if (prior) assertScope(p, prior.key);
    // A persisted address authorizes receipt reads only. An explicit retry
    // must establish a fresh writable scope on this very port.
    const retry = observed && !observed.draftId && beforeSubmit && "input" in p && p.channel === "work"
      ? this.retries.take(p) : undefined;
    if (retry) {
      const verify = () => {
        check();
        beforeSubmit?.();
        if (!retry()) throw unavailable();
      };
      const key = await withCurrentProjection(verify, () => this.workKey(p.sessionId, p.inputId));
      verify();
      assertScope(p, key);
    }
    let submittedDraft = false;
    const current = () => {
      check();
      if (quick) {
        if ("input" in p && p.channel !== "session") throw invalid();
        const ref = "input" in p ? sessionQuickChatInput.parse(p.input).target.ref : undefined;
        return this.checkQuickChild(p.sessionId, p.projectId, ref);
      }
      if (prior && !retry) return;
      const id = "input" in p ? draftTarget(p.input) : undefined;
      if (!id) return this.scopes.check(p);
      const draft = this.scopes.drafts.get(p.sessionId);
      // Registration can trigger a successful open before dispatch returns.
      // Only the already posted operation may continue on that writable scope.
      if (submittedDraft && !draft) return this.scopes.check(p);
      if (!draft || this.grants.get(draft)?.draftId !== id ||
          draft.projectId !== p.projectId || this.hello?.hostId !== p.hostId)
        throw revoked();
    };
    const failure = (e: unknown, delivery: DesktopHostDelivery) =>
      Object.assign(inputFailure(errorCode(e), "Session input failed"), { delivery });
    try {
      current();
    } catch (e) {
      throw failure(e, prior ? "unknown" : "not_sent");
    }
    const getInputReceipt = async (key: Lookup) => {
      const result = await this.exchange(receipt, key, current);
      current();
      const r = sessionV3[receipt].result.parse(result);
      assertScope(key, r);
      return r;
    };
    if (method === receipt) {
      const key = p as Lookup;
      if (prior && key.inputDigest !== undefined && key.inputDigest !== prior.digest)
        throw invalid();
      const r = await getInputReceipt(prior ? { ...key, inputDigest: prior.digest } : key);
      if (prior && (r.status === "accepted" || r.status === "rejected"))
        await attempts.forget(slot, prior);
      check();
      return r;
    }

    const input = p as SessionInput;
    if (
      input.channel === "mobile" ||
      (input.channel === "session" ? !quick : !isOrdinaryWorkInput(input.channel, input.input)) ||
      (input.input.projectId !== undefined && input.input.projectId !== p.projectId)
    )
      throw invalid();
    if ((!prior || retry) && input.input.action !== undefined) {
      try {
        if (!(await this.features?.capabilities())?.goals) throw unavailable();
        current();
      } catch (error) {
        throw failure(error, "not_sent");
      }
    }
    const text = input.channel === "native" || input.channel === "work" ? input.input.task : input.input.text;
    if (
      typeof text !== "string" ||
      text.length > 512 * 1024 ||
      (!text.trim() &&
        (!Array.isArray(input.input.attachments) || !input.input.attachments.length)) ||
      new TextEncoder().encode(JSON.stringify(input.input)).length > 2 * 1024 * 1024
    )
      throw invalid();
    const submitInput = async (value: SessionInput) => {
      if (!this.hello?.capabilities.ordinaryInput) throw unavailable();
      if (observed) {
        // A concurrent definitive receipt retires the durable attempt.
        const saved = await attempts.get(slot);
        if (!retry?.() || !saved || saved.claimId !== observed.claimId) throw unavailable();
      }
      current();
      beforeSubmit?.();
      submittedDraft = !!draftTarget(value.input);
      const reply = await this.exchange(submit, value, current);
      current();
      const result = sessionV3[submit].result.parse(reply);
      assertScope(value, result.receipt);
      return result;
    };
    const result = await deliverSessionInput(
      attempts,
      prior,
      input,
      { getInputReceipt, submitInput, retry },
      current,
      failure,
    );
    try {
      check();
    } catch (e) {
      throw failure(e, "unknown");
    }
    if (result.receipt.status === "accepted" && draftTarget(input.input))
      this.scopes.drafts.delete(input.sessionId);
    return result;
  }
}
