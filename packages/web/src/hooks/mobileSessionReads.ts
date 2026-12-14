import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  mobileInputAttachmentBatch,
  mobilePrepareInputAttachments,
  mobileSessionReadRoute,
  sessionAccessRevoked,
  sessionInputConflict,
  sessionReadMethods,
  sessionV2,
  unassignedSessionProject,
  sessionUpgradeRequired,
  type MobileInputAttachmentBatch,
  type MobileSessionReadMethod,
  type SessionOutputPage,
  type SessionInput,
  type SessionInputKey,
  type SessionV2Result,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Reader } from "../session-v2.js";
import type { RemoteKeyValueStore } from "../lib/platform.js";

type SessionRow = SessionV2Result<"session-v2/sessions/list">["sessions"][number];
type Project = SessionV2Result<"session-v2/projects/list">["projects"][number];
type Scope = Pick<SessionOutputPage, "hostId" | "projectId" | "sessionId">;
type Output = NonNullable<ReturnType<SessionV2Reader["output"]>>;
type JournalFailure = Exclude<SessionOutputPage["journal"]["status"], "ok">;
type Selection = {
  sessionId: string;
  cwd?: string;
  phase: "loading" | "legacy" | "v2" | "upgrade" | "denied" | "disconnected" | "error";
  output?: Output;
  coverage?: JournalFailure;
  history?: SessionOutputPage;
  historyLoading?: boolean;
  fresh?: boolean;
  historyError?: JournalFailure | "error";
};
type LegacySelected = () => void;

const PIN_KEY = "cs.sessionReadHost";
const INPUTS_KEY = "cs.sessionInputAttempts";
const CHECKPOINTS_KEY = "cs.sessionReadCheckpoints";
const MAX_CHECKPOINTS = 32;
type Authority = { hostId: string; deviceId: string };
export type WorkDraftRoot = { projectId: string; cwd?: string };
export type RegisteredWorkRead = WorkDraftRoot & { current(): boolean };
type WorkDraftTarget = WorkDraftRoot & { sessionId: string; authority: string; registered: boolean };
export const EMPTY_WORK_DIRECTORY = { projects: [] as Project[], sessions: [] as SessionRow[] };
const HOST_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type WorkSessionSnapshot = typeof EMPTY_WORK_DIRECTORY & {
  selection?: Selection;
  status?: "upgrade" | "denied" | "error";
  draftAuthority?: string;
  draftTarget?: { sessionId: string; key: string; projectId: string | null; cwd?: string };
};

export class MobileInputNotSent extends Error {}

export class MobileSessionReads {
  private readonly reader = new SessionV2Reader(true, true);
  private creation?: { id: string; done: Promise<string | undefined>; finish(id?: string): void };
  private readonly inputs = new Map<string, { key: SessionInputKey; deviceId: string }>();
  private readonly pending = new Map<
    string,
    {
      settle(event?: Extract<MobileServerEvent, { type: "session.v2.reply" }>): void;
    }
  >();
  private readonly listeners = new Set<() => void>();
  private snapshot: WorkSessionSnapshot = EMPTY_WORK_DIRECTORY;
  private authority?: Authority;
  private connection?: Authority & {
    send: (event: MobileClientEvent) => boolean;
    projects?: ReadonlySet<string>;
    workAttachmentUploads: boolean;
  };
  private selected?: {
    sessionId: string;
    onLegacy: LegacySelected;
    onRead: () => void | boolean;
    registered?: RegisteredWorkRead;
    scope?: Scope;
    bound?: NonNullable<MobileSessionReads["connection"]>;
    retained?: true;
    historyRead?: object;
  };
  private catalogRead?: Promise<void>;
  private selectionRead?: Promise<void>;
  private draftTarget?: WorkDraftTarget;
  private sequence = 0;

  constructor(private readonly storage: () => RemoteKeyValueStore | undefined) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = () => this.snapshot;

  private publish(patch: Partial<WorkSessionSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  connect(
    event: Extract<MobileServerEvent, { type: "auth.ok" }>,
    send: (event: MobileClientEvent) => boolean,
  ) {
    const previous = this.authority;
    this.disconnect();
    const hostId = event.sessionReadHostId;
    if (!hostId || !HOST_ID.test(hostId) || !event.device?.id) {
      this.reader.revoke();
      this.publish({ status: "upgrade", draftAuthority: undefined, draftTarget: undefined });
      return;
    }
    const deviceId = event.device.id;
    const storage = this.storage();
    const pin = this.pinnedAuthority();
    const expected = JSON.stringify({ deviceId, hostId });
    const changedHost = [pin, previous].find(
      (identity) => identity?.deviceId === deviceId && identity.hostId !== hostId,
    );
    if (changedHost) {
      this.reader.revoke();
      this.clearCheckpoints(changedHost);
      this.publish({ status: "denied", draftAuthority: undefined, draftTarget: undefined });
      return;
    }
    if (previous && previous.deviceId !== deviceId) this.reader.revoke();
    const connection = {
      hostId,
      deviceId,
      send,
      workAttachmentUploads: event.workAttachmentUploads === 1,
    };
    this.authority = connection;
    this.connection = connection;
    this.publishDraftTarget();
    if (previous?.deviceId !== deviceId || previous.hostId !== hostId) this.loadInputs(connection);
    this.reader.attach((method, params) => this.request(connection, method, params), hostId);
    void this.negotiate(connection)
      .then(() => {
        if (connection === this.connection) storage?.setItem(PIN_KEY, expected);
      })
      .catch(() => {});
    void this.refreshCatalog();
  }

  disconnect(revoked = false) {
    const authority = this.authority ?? this.pinnedAuthority();
    this.connection = undefined;
    this.finishCreation();
    if (this.selected) this.selected.historyRead = undefined;
    this.catalogRead = undefined;
    this.selectionRead = undefined;
    this.reader.attach(undefined);
    for (const request of this.pending.values()) request.settle();
    if (revoked) {
      this.reader.revoke();
      if (authority) this.clearCheckpoints(authority);
    }
    this.publish({
      ...EMPTY_WORK_DIRECTORY,
      status: undefined,
      selection: this.selected && {
        sessionId: this.selected.sessionId,
        phase: "disconnected",
      },
    });
  }

  observe(event: MobileServerEvent) {
    if (event.type !== "session.v2.reply") return false;
    this.pending.get(event.requestId)?.settle(event);
    return true;
  }

  private request(
    connection: NonNullable<MobileSessionReads["connection"]>,
    method: MobileSessionReadMethod,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (connection !== this.connection) return reject(new MobileInputNotSent("Session Host disconnected"));
      const requestId = "session-read-" + ++this.sequence;
      const timer = setTimeout(() => settle(), 10_000);
      const settle = (event?: Extract<MobileServerEvent, { type: "session.v2.reply" }>) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        if (!event) reject(new Error("Session read interrupted"));
        else if ("error" in event)
          reject(Object.assign(new Error(event.error.message), { code: event.error.code }));
        else resolve(event.result);
      };
      this.pending.set(requestId, { settle });
      if (!connection.send({ type: "session.v2.read", requestId, method, params })) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new MobileInputNotSent("Session connection changed before send"));
      }
    });
  }

  private async negotiate(connection: NonNullable<MobileSessionReads["connection"]>) {
    const hello = await this.reader.initialize().catch((error) => {
      if (error?.code === -32602 || error?.code === -32601)
        throw Object.assign(new Error("Session Host capabilities differ"), { code: sessionUpgradeRequired });
      throw error;
    });
    if (
      !hello.capabilities.ordinaryInput ||
      !hello.capabilities.inputReceipts ||
      !sessionReadMethods.every((method) => hello.capabilities.methods.includes(method))
    )
      throw Object.assign(new Error("Session Host capabilities differ"), {
        code: sessionUpgradeRequired,
      });
    if (this.connection !== connection) throw new Error("Session Host disconnected");
  }

  private errorPhase(error: unknown) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === sessionAccessRevoked) return "denied";
    if (code === sessionUpgradeRequired) return "upgrade";
    return "error";
  }

  creating(id: string) {
    this.finishCreation();
    let finish!: (sessionId?: string) => void;
    const done = new Promise<string | undefined>((resolve) => { finish = resolve; });
    this.creation = { id, done, finish };
    // The Host already switched targets when it received session.create.
    // Retire the old selection locally so a late resolve cannot reselect it.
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

  authorityKey() {
    const connection = this.connection;
    return connection && JSON.stringify([connection.hostId, connection.deviceId]);
  }

  /** Keep the draft's owner across read cancellation and connection replacement. */
  pinDraftTarget(sessionId: string, { projectId, cwd }: WorkDraftRoot, registered = false) {
    const authority = this.authorityKey();
    if (!authority) return;
    this.draftTarget = { projectId, cwd, sessionId, authority, registered };
    this.publishDraftTarget();
  }

  private publishDraftTarget() {
    const target = this.draftTarget;
    const draftAuthority = this.authorityKey();
    const qualified = target && target.authority === draftAuthority;
    const draftTarget = qualified ? {
      sessionId: target.sessionId,
      projectId: target.projectId === unassignedSessionProject ? null : target.projectId,
      cwd: target.cwd,
      key: JSON.stringify([target.authority, target.projectId, target.cwd ?? null, target.sessionId]),
    } : undefined;
    if (draftTarget?.key !== this.snapshot.draftTarget?.key || draftAuthority !== this.snapshot.draftAuthority)
      this.publish({ draftTarget, draftAuthority });
  }

  async needsNewSelection(sessionId: string, authority?: string) {
    const connection = this.connection;
    if (!connection || !authority || authority !== this.authorityKey())
      throw new Error("Session Host authority changed");
    await this.negotiate(connection);
    const route = await this.reader.resolveSession(connection.hostId, sessionId);
    // Only the local creation proof can identify an unused ID. This read rules
    // out an old ID that the Host now knows as a registered work session.
    return route.kind === "legacy";
  }

  refreshCatalog() {
    const connection = this.connection;
    if (!connection) return;
    return (this.catalogRead ??= this.readCatalog(connection).finally(() => {
      if (this.connection === connection) this.catalogRead = undefined;
    }));
  }

  private async readCatalog(connection: NonNullable<MobileSessionReads["connection"]>) {
    try {
      await this.negotiate(connection);
      const { hostId } = connection;
      const { projects } = await this.reader.listProjects(hostId);
      if (this.connection !== connection) return;
      const allowed = new Set(projects.map(({ projectId }) => projectId));
      connection.projects = allowed;
      this.clearCheckpoints(connection, (projectId) => !allowed.has(projectId));
      const selected = this.selected;
      const selection =
        selected?.scope && selected.scope.projectId !== unassignedSessionProject && !allowed.has(selected.scope.projectId)
          ? this.denySelection(selected)
          : this.snapshot.selection;
      this.publish({
        projects,
        sessions: this.snapshot.sessions.filter(({ projectId }) => allowed.has(projectId)),
        selection,
        status: undefined,
      });
      const sessions: SessionRow[] = [];
      for (const { projectId } of projects) {
        let after: string | undefined;
        const seen = new Set<string>();
        let version: number | undefined;
        do {
          const page = await this.reader.listSessions({ hostId, projectId, after });
          if (
            (version !== undefined && version !== page.directoryVersion) ||
            (page.next && seen.has(page.next))
          )
            throw new Error("Session directory changed during pagination");
          version = page.directoryVersion;
          if (page.next) seen.add(page.next);
          sessions.push(...page.sessions);
          after = page.next;
        } while (after);
      }
      if (this.connection === connection) this.publish({ sessions });
    } catch (error) {
      if (this.connection === connection)
        this.publish({ ...EMPTY_WORK_DIRECTORY, status: this.errorPhase(error) });
    }
  }

  select(
    sessionId: string,
    onLegacy: LegacySelected,
    onRead: () => void | boolean,
    force = false,
    registered?: RegisteredWorkRead,
  ) {
    if (!force && this.selected?.sessionId === sessionId && this.selected.registered?.current() !== false)
      return this.refresh();
    if (registered) this.pinDraftTarget(sessionId, registered, true);
    this.selected = { sessionId, onLegacy, onRead, registered };
    this.selectionRead = undefined;
    this.publish({ selection: { sessionId, phase: "loading" } });
    return this.refresh();
  }

  deselect() {
    this.draftTarget = undefined;
    this.publishDraftTarget();
    this.suspendSelection();
  }

  suspendSelection() {
    if (!this.selected) return;
    this.selected = undefined;
    this.selectionRead = undefined;
    this.publish({ selection: undefined });
  }

  blocksLegacy(sessionId?: string) {
    const selected = this.snapshot.selection;
    return !!selected && selected.sessionId === sessionId && selected.phase !== "legacy";
  }

  refresh() {
    const connection = this.connection;
    const selected = this.selected;
    if (!selected || selected.registered?.current() === false) return;
    if (!connection) {
      this.publish({
        selection: { sessionId: selected.sessionId, phase: this.snapshot.status ?? "disconnected" },
      });
      return;
    }
    return (this.selectionRead ??= this.readSelected(connection, selected).finally(() => {
      if (this.connection === connection && this.selected === selected)
        this.selectionRead = undefined;
    }));
  }

  private async readSelected(
    connection: NonNullable<MobileSessionReads["connection"]>,
    selected: NonNullable<MobileSessionReads["selected"]>,
  ) {
    const { hostId } = connection;
    const { sessionId, registered } = selected;
    const original = this.draftTarget?.sessionId === sessionId ? this.draftTarget : undefined;
    const current = () => this.connection === connection && this.selected === selected &&
      registered?.current() !== false;
    const show = (selection: Omit<Selection, "sessionId">) => {
      if (current()) this.publish({ selection: { sessionId, ...selection } });
    };
    try {
      await this.negotiate(connection);
      if (!current()) return;
      if (original && original.authority !== this.authorityKey())
        throw Object.assign(new Error("Original Session authority changed"), { code: sessionAccessRevoked });
      const route = mobileSessionReadRoute.parse(
        await this.request(connection, "session-v2/resolve", {
          hostId, sessionId, ...(original?.registered ? {} : { allowFresh: true }),
        }),
      );
      if (!current()) return;
      if (original && (route.kind === "legacy" || route.projectId !== original.projectId ||
          (route.kind === "fresh" ? original.registered :
            original.cwd !== undefined && route.cwd !== original.cwd)))
        throw Object.assign(new Error("Original Session registration changed"), { code: sessionAccessRevoked });
      if (route.kind === "legacy") {
        if (selected.scope)
          throw Object.assign(new Error("Session registration changed"), {
            code: sessionAccessRevoked,
          });
        if (this.snapshot.selection?.phase !== "legacy") {
          show({ phase: "legacy" });
          if (current()) selected.onLegacy();
        }
        return;
      }
      const scope = (selected.bound === connection && selected.scope) || { hostId, projectId: route.projectId, sessionId };
      if (
        (selected.scope && (selected.scope.hostId !== hostId || selected.scope.projectId !== route.projectId)) ||
        (route.kind !== "fresh" && scope.projectId !== unassignedSessionProject &&
          connection.projects && !connection.projects.has(scope.projectId))
      )
        throw Object.assign(new Error("Session project changed"), { code: sessionAccessRevoked });
      const previous = this.snapshot.selection;
      if (route.kind === "v2" && (selected.bound !== connection || previous?.fresh)) {
        if (selected.onRead() === false) throw new MobileInputNotSent("Session selection was not sent");
        if (!current()) return;
      }
      if (selected.bound !== connection) {
        selected.bound = connection;
        selected.scope = scope;
      }
      if (route.kind === "v2" && (!original || !original.registered) &&
          (route.cwd || route.projectId === unassignedSessionProject))
        this.pinDraftTarget(sessionId, {
          projectId: route.projectId,
          cwd: route.projectId === unassignedSessionProject ? undefined : route.cwd,
        }, true);
      if (route.kind === "fresh") {
        show({ phase: "v2", fresh: true });
        return;
      }
      if (previous?.coverage && previous.coverage !== "unavailable") return;
      const expected = this.checkpointKey(scope, connection.deviceId);
      let through =
        selected.retained || this.reader.checkpoint(scope)
          ? undefined
          : this.checkpoints().get(expected);
      const history = selected.retained ? {} : undefined;
      let page = await this.reader.readOutput({ ...scope, through, history });
      if (page.journal.status === "ok") selected.retained = undefined;
      // Bound catch-up per tick to keep active app work responsive. The shared
      // reader carries the pinned upper bound over to the next tick.
      for (let index = 0; current(); index++) {
        if (page.journal.status !== "ok") {
          show({ phase: "v2", coverage: page.journal.status, cwd: route.cwd });
          return;
        }
        if (!through || page.journal.complete) this.saveCheckpoint(expected, page.journal.next);
        const output = this.reader.output(scope);
        if (output) {
          const { history, historyLoading, historyError } = this.snapshot.selection ?? {};
          show({ phase: "v2", output, cwd: route.cwd, history, historyLoading, historyError });
        }
        if (index >= 7 || (page.journal.complete && !through)) return;
        if (page.journal.complete) through = undefined;
        page = await this.reader.readOutput(scope);
      }
    } catch (error) {
      if (!current()) return;
      if (this.errorPhase(error) === "denied") {
        this.publish({ selection: this.denySelection(selected) });
        void this.refreshCatalog();
        return;
      }
      show({ phase: this.errorPhase(error) });
    }
  }

  /** Scope is captured on the authenticated connection before uploads or input. */
  async inputScope(sessionId: string, draftKey?: string): Promise<Scope> {
    const { selected, connection } = this;
    if (this.snapshot.status === "upgrade")
      throw new MobileInputNotSent("会话读协议不匹配，请升级手机和电脑到配套版本。");
    if (!connection || selected?.sessionId !== sessionId)
      throw new Error("Session selection is unavailable");
    if (this.snapshot.selection?.phase === "loading") await this.refresh();
    if (selected !== this.selected || connection !== this.connection || selected.registered?.current() === false)
      throw new Error("Session connection changed before send");
    if (this.snapshot.selection?.phase === "legacy")
      throw new Error("此旧会话仅供查看。请新建会话继续发送。");
    if (this.snapshot.selection?.phase === "upgrade" || this.getSnapshot().status === "upgrade")
      throw new Error("会话读协议不匹配，请升级手机和电脑到配套版本。");
    if (this.snapshot.selection?.phase !== "v2" || !selected.scope || selected.bound !== connection)
      throw new Error("Session connection is not ready for input");
    if (draftKey !== undefined && this.snapshot.draftTarget?.key !== draftKey)
      throw new MobileInputNotSent("草稿属于另一个工作会话，请回到原会话后再发送。");
    return selected.scope;
  }

  assertInputScope(scope: Scope) {
    const { connection, selected } = this;
    if (!connection || this.snapshot.selection?.phase !== "v2" || selected?.scope !== scope ||
        selected.bound !== connection || selected.registered?.current() === false)
      throw new MobileInputNotSent("Session selection changed before send");
    return connection;
  }

  prepareInputUploads(
    scope: Scope,
    inputId: string,
    uploads: MobileInputAttachmentBatch["uploads"],
    {
      modelKey,
      nativeConnectionId,
    }: Pick<MobileInputAttachmentBatch, "modelKey" | "nativeConnectionId">,
  ) {
    const connection = this.assertInputScope(scope);
    if (!connection.workAttachmentUploads) return;
    return this.request(connection, mobilePrepareInputAttachments, {
      ...scope,
      operationId: inputId,
      inputId,
      uploads,
      ...(modelKey ? { modelKey } : {}),
      ...(nativeConnectionId ? { nativeConnectionId } : {}),
    }).then((result) => {
      this.assertInputScope(scope);
      return mobileInputAttachmentBatch.result.parse(result);
    });
  }

  async recoverInput(sessionId: string, inputId: string) {
    const attempt = this.inputs.get(inputId);
    if (!attempt) return;
    if (attempt.key.sessionId !== sessionId || attempt.deviceId !== this.connection?.deviceId)
      throw new Error("Reconnect to the same Host and Session to check the input receipt");
    return this.reader.getInputReceipt(attempt.key);
  }

  async submitInput(scope: Scope, inputId: string, input: SessionInput["input"]) {
    const connection = this.assertInputScope(scope);
    if (this.inputs.has(inputId) || this.inputs.size >= 128)
      throw new Error("Too many Session inputs await confirmation");
    const key: SessionInputKey = { ...scope, operationId: inputId, inputId };
    this.inputs.set(inputId, { key, deviceId: connection.deviceId });
    this.saveInputs();
    try {
      return (await this.reader.submitInput({ ...key, channel: "mobile", input })).receipt;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (error instanceof MobileInputNotSent || code === -32602 || code === sessionInputConflict)
        this.forgetInput(inputId);
      throw error;
    }
  }

  forgetInput(inputId: string) {
    if (this.inputs.delete(inputId)) this.saveInputs();
  }

  private inputStorageKey({ hostId, deviceId }: Authority) {
    return INPUTS_KEY + "." + hostId + "." + deviceId;
  }

  private loadInputs(connection: Authority) {
    this.inputs.clear();
    const storage = this.storage();
    try {
      const rows: unknown = JSON.parse(storage?.getItem(this.inputStorageKey(connection)) ?? "[]");
      if (!Array.isArray(rows) || rows.length > 128) return;
      for (const row of rows) {
        const key = sessionV2["session-v2/sessions/getInputReceipt"].params.safeParse(row);
        if (key.success && key.data.hostId === connection.hostId)
          this.inputs.set(key.data.inputId, { key: key.data, deviceId: connection.deviceId });
      }
    } catch {
      // A caller with a retained operation still gets the Host's scoped receipt.
    }
  }

  private saveInputs() {
    const connection = this.connection;
    if (!connection) return;
    try {
      this.storage()?.setItem(
        this.inputStorageKey(connection),
        JSON.stringify([...this.inputs.values()].map(({ key }) => key)),
      );
    } catch {
      // The live connection still retains these keys for read-only recovery.
    }
  }

  readItem = async (detail: SessionOutputPage["items"][number]["detail"]) => {
    const selected = this.selected;
    const connection = this.connection;
    if (
      !selected?.scope ||
      !connection ||
      this.checkpointKey(selected.scope, connection.deviceId) !==
        this.checkpointKey(detail, connection.deviceId) ||
      !this.snapshot.selection?.output
    )
      throw new Error("Session Item unavailable");
    try {
      const result = await this.reader.readItem(detail);
      if (
        selected !== this.selected ||
        connection !== this.connection ||
        !this.snapshot.selection?.output
      )
        throw new Error("Session selection changed");
      return result;
    } catch (error) {
      if (
        selected === this.selected &&
        connection === this.connection &&
        this.errorPhase(error) === "denied"
      ) {
        this.publish({ selection: this.denySelection(selected) });
        void this.refreshCatalog();
      }
      throw error;
    }
  };

  loadEarlier = async () => {
    const { selected, connection } = this;
    const selection = this.snapshot.selection;
    const journal = selection?.history?.journal;
    const before =
      journal?.status === "ok"
        ? journal.earlier
          ? journal.from
          : undefined
        : selection?.output?.historyBefore;
    if (!selected?.scope || !connection || !selection?.output || !before || selected.historyRead)
      return;
    const pending = {};
    selected.historyRead = pending;
    const current = () =>
      selected === this.selected &&
      connection === this.connection &&
      selected.historyRead === pending &&
      !!this.snapshot.selection?.output;
    this.publish({ selection: { ...selection, historyLoading: true, historyError: undefined } });
    try {
      const history = await this.reader.readHistory(selected.scope, before);
      if (!current()) return;
      this.publish({
        selection: {
          ...this.snapshot.selection!,
          historyLoading: false,
          ...(history.journal.status === "ok"
            ? { history }
            : { historyError: history.journal.status }),
        },
      });
    } catch (error) {
      if (!current()) return;
      if (this.errorPhase(error) === "denied") {
        this.publish({ selection: this.denySelection(selected) });
        void this.refreshCatalog();
      } else {
        this.publish({
          selection: { ...this.snapshot.selection!, historyLoading: false, historyError: "error" },
        });
      }
    } finally {
      if (selected.historyRead === pending) selected.historyRead = undefined;
    }
  };

  showLatest = () => {
    const selection = this.snapshot.selection;
    if (!this.selected || !selection?.output) return;
    this.selected.historyRead = undefined;
    this.publish({
      selection: {
        ...selection,
        history: undefined,
        historyLoading: false,
        historyError: undefined,
      },
    });
    void this.refresh();
  };

  restart = () => {
    const selected = this.selected;
    if (!selected?.scope || !this.snapshot.selection?.coverage) return;
    this.clearSelectedCheckpoint(selected);
    this.selected = { ...selected, retained: true, historyRead: undefined };
    this.selectionRead = undefined;
    this.publish({ selection: { sessionId: selected.sessionId, phase: "loading" } });
    void this.refresh();
  };

  private denySelection(selected: NonNullable<MobileSessionReads["selected"]>): Selection {
    this.clearSelectedCheckpoint(selected);
    this.selected = { ...selected, bound: undefined, historyRead: undefined };
    this.selectionRead = undefined;
    return { sessionId: selected.sessionId, phase: "denied" };
  }

  private clearSelectedCheckpoint(selected: NonNullable<MobileSessionReads["selected"]>) {
    this.reader.revoke(selected.sessionId);
    if (this.connection)
      this.clearCheckpoints(this.connection, (_, sessionId) => sessionId === selected.sessionId);
  }

  private pinnedAuthority(): Authority | undefined {
    try {
      const pin = JSON.parse(this.storage()?.getItem(PIN_KEY) ?? "null");
      if (typeof pin?.hostId === "string" && typeof pin?.deviceId === "string") return pin;
    } catch {
      // Invalid identity pins have no authority over other devices' entries.
    }
    return undefined;
  }

  private clearCheckpoints(
    authority: Authority,
    matches = (_project: string, _session: string) => true,
  ) {
    const rows = this.checkpoints();
    const kept = [...rows].filter(([key]) => {
      try {
        const [hostId, deviceId, projectId, sessionId] = JSON.parse(key);
        return (
          hostId !== authority.hostId ||
          deviceId !== authority.deviceId ||
          !matches(projectId, sessionId)
        );
      } catch {
        return false;
      }
    });
    if (rows.size !== kept.length) this.storage()?.setItem(CHECKPOINTS_KEY, JSON.stringify(kept));
  }

  private checkpointKey(scope: Scope, deviceId: string) {
    return JSON.stringify([scope.hostId, deviceId, scope.projectId, scope.sessionId]);
  }

  private checkpoints() {
    try {
      const rows = JSON.parse(this.storage()?.getItem(CHECKPOINTS_KEY) ?? "[]");
      if (Array.isArray(rows))
        return new Map<string, string>(
          rows
            .slice(-MAX_CHECKPOINTS)
            .filter(
              (row) =>
                Array.isArray(row) &&
                typeof row[0] === "string" &&
                typeof row[1] === "string" &&
                row[1].length <= 1024,
            ),
        );
    } catch {
      /* A damaged checkpoint can be rebuilt from the Host journal. */
    }
    return new Map<string, string>();
  }

  private saveCheckpoint(key: string, cursor?: string) {
    const rows = this.checkpoints();
    if (rows.get(key) === cursor) return;
    rows.delete(key);
    if (cursor) rows.set(key, cursor);
    this.storage()?.setItem(CHECKPOINTS_KEY, JSON.stringify([...rows].slice(-MAX_CHECKPOINTS)));
  }
}
