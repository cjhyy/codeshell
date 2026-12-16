import { MobileActivityCache } from "./mobileActivity.js";
import type { MobileActivity } from "@cjhyy/code-shell-core/session-v2";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  mobileInputAttachmentBatch,
  mobilePrepareInputAttachments,
  mobileReadWorkspaceFile,
  mobileFilePreview,
  type MobileFilePreview,
  mobileSessionReadRoute,
  sessionAccessRevoked,
  sessionDirectoryChanged,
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
import { t, type WebTranslationKey } from "../i18n/translate.js";
import { SessionV2Reader } from "../session-v2.js";
import type { RemoteKeyValueStore } from "../lib/platform.js";

type SessionRow = SessionV2Result<"session-v2/sessions/list">["sessions"][number] & {
  activity?: NonNullable<MobileActivity["sessions"]>[number];
};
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
  live?: boolean;
  steps?: MobileActivity["steps"];
  media?: MobileActivity["media"];
  historyMedia?: MobileActivity["media"];
  historySteps?: MobileActivity["steps"];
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
/** The relay's transient per-reader back-pressure, distinct from any access verdict. */
const sessionReaderBusy = -32012;

class DirectoryChanged extends Error {}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) &&
        sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
}

/** Returns `previous` when nothing changed; otherwise reuses each unchanged entry. */
function reuseRows<T>(previous: T[], next: readonly T[], key: (value: T) => string): T[] {
  const known = new Map(previous.map((value) => [key(value), value]));
  let changed = previous.length !== next.length;
  const rows = next.map((value, index) => {
    const old = known.get(key(value));
    const kept = old !== undefined && sameValue(old, value) ? old : value;
    if (kept !== previous[index]) changed = true;
    return kept;
  });
  return changed ? rows : previous;
}

export type WorkSessionSnapshot = typeof EMPTY_WORK_DIRECTORY & {
  selection?: Selection;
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

export class MobileSessionReads {
  private activity = new MobileActivityCache();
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
    workFilePreview: boolean;
  };
  private selected?: {
    sessionId: string;
    onLegacy: LegacySelected;
    onRead: () => void | boolean;
    registered?: RegisteredWorkRead;
    scope?: Scope;
    bound?: NonNullable<MobileSessionReads["connection"]>;
    historyRead?: object;
  };
  private catalogRead?: Promise<void>;
  /** The connection whose complete directory the snapshot rows show. */
  private catalogOwner?: NonNullable<MobileSessionReads["connection"]>;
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
      workFilePreview: event.workFilePreview === 1,
    };
    this.authority = connection;
    if (previous?.deviceId === deviceId && previous.hostId === hostId) this.activity.reconnect();
    else this.activity = new MobileActivityCache();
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
    this.catalogOwner = undefined;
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
      if (connection !== this.connection)
        return reject(new MobileInputNotSent("mobile.notice.connectionLost"));
      const requestId = "session-read-" + ++this.sequence;
      const timer = setTimeout(() => settle(), 10_000);
      const settle = (event?: Extract<MobileServerEvent, { type: "session.v2.reply" }>) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        if (!event) reject(new LocalInputError("mobile.notice.sessionReadInterrupted"));
        else if ("error" in event)
          reject(Object.assign(new Error(event.error.message), { code: event.error.code }));
        else {
          if (connection === this.connection) this.activity.observe(method, params, event.activity);
          resolve(event.result);
        }
      };
      this.pending.set(requestId, { settle });
      if (!connection.send({ type: "session.v2.read", requestId, method, params })) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new MobileInputNotSent("mobile.notice.sendConnectionChanged"));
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
    const code = errorCode(error);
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

  get hostId() {
    return this.connection?.hostId;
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
      // A directory that moves between pages is reread once from its project
      // scope; a second move fails closed instead of looping.
      for (let attempt = 0; ; attempt++) {
        try {
          const directory = await this.readDirectory(connection);
          if (this.connection === connection) this.publishCatalog(connection, directory);
          return;
        } catch (error) {
          if (!(error instanceof DirectoryChanged) || attempt > 0 || this.connection !== connection)
            throw error;
        }
      }
    } catch (error) {
      if (this.connection !== connection) return;
      if (errorCode(error) === sessionReaderBusy && this.catalogOwner === connection) {
        // Host back-pressure is not a verdict on the directory. Keep this
        // connection's last complete rows that its newest project scope allows.
        const allowed = connection.projects ?? new Set<string>();
        this.publishCatalog(connection, {
          projects: this.snapshot.projects.filter(({ projectId }) => allowed.has(projectId)),
          sessions: this.snapshot.sessions.filter(({ projectId }) => allowed.has(projectId)),
        }, "error");
        return;
      }
      this.catalogOwner = undefined;
      this.publish({ ...EMPTY_WORK_DIRECTORY, status: this.errorPhase(error) });
    }
  }

  /** Reads one complete directory; only a project scope shrink is published early. */
  private async readDirectory(connection: NonNullable<MobileSessionReads["connection"]>) {
    const { hostId } = connection;
    const { projects } = await this.reader.listProjects(hostId);
    if (this.connection !== connection) throw new Error("Session Host disconnected");
    this.applyProjectScope(connection, projects);
    const sessions: SessionRow[] = [];
    for (const { projectId } of projects) {
      let after: string | undefined;
      const seen = new Set<string>();
      let version: number | undefined;
      do {
        const page = await this.reader.listSessions({ hostId, projectId, after }).catch((error) => {
          if (errorCode(error) === sessionDirectoryChanged)
            throw new DirectoryChanged("Session directory changed");
          throw error;
        });
        if (version !== undefined && version !== page.directoryVersion)
          throw new DirectoryChanged("Session directory changed during pagination");
        if (page.next && seen.has(page.next))
          throw new Error("Session directory repeated a cursor");
        version = page.directoryVersion;
        if (page.next) seen.add(page.next);
        sessions.push(...page.sessions.map((row) => this.activity.row(row)));
        after = page.next;
      } while (after);
    }
    return { projects, sessions };
  }

  private applyProjectScope(
    connection: NonNullable<MobileSessionReads["connection"]>,
    projects: readonly Project[],
  ) {
    const allowed = new Set(projects.map(({ projectId }) => projectId));
    connection.projects = allowed;
    this.clearCheckpoints(connection, (projectId) => !allowed.has(projectId));
    const patch: Partial<WorkSessionSnapshot> = {};
    const selected = this.selected;
    if (selected?.scope && selected.scope.projectId !== unassignedSessionProject && !allowed.has(selected.scope.projectId))
      patch.selection = this.denySelection(selected);
    const { projects: shown, sessions } = this.snapshot;
    if (shown.some(({ projectId }) => !allowed.has(projectId)))
      patch.projects = shown.filter(({ projectId }) => allowed.has(projectId));
    if (sessions.some(({ projectId }) => !allowed.has(projectId)))
      patch.sessions = sessions.filter(({ projectId }) => allowed.has(projectId));
    if (Object.keys(patch).length) this.publish(patch);
  }

  /** Publishes only real changes and keeps references of unchanged rows. */
  private publishCatalog(
    connection: NonNullable<MobileSessionReads["connection"]>,
    directory: { projects: readonly Project[]; sessions: readonly SessionRow[] },
    status?: "error",
  ) {
    const { snapshot } = this;
    const projects = reuseRows(snapshot.projects, directory.projects, ({ projectId }) => projectId);
    const sessions = reuseRows(snapshot.sessions, directory.sessions, ({ projectId, sessionId }) =>
      JSON.stringify([projectId, sessionId]),
    );
    this.catalogOwner = connection;
    if (projects !== snapshot.projects || sessions !== snapshot.sessions || status !== snapshot.status)
      this.publish({ projects, sessions, status });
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
        if (selected.onRead() === false)
          throw new MobileInputNotSent("mobile.notice.sessionSelectFailed");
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
      // A saved cursor alone has no rows to display. Seed a cold view with the
      // latest page. A warm reader can resume its in-memory window incrementally.
      const history = this.reader.checkpoint(scope) ? undefined : {};
      let page = await this.reader.readOutput({ ...scope, history });
      // Bound catch-up per tick to keep active app work responsive. The shared
      // reader carries the pinned upper bound over to the next tick.
      for (let index = 0; current(); index++) {
        if (page.journal.status !== "ok") {
          show({ phase: "v2", coverage: page.journal.status, cwd: route.cwd });
          return;
        }
        this.saveCheckpoint(expected, page.journal.next);
        if (!page.journal.complete && index < 7) {
          page = await this.reader.readOutput(scope);
          continue;
        }
        // A poll at the same cursor can still change run state or liveness.
        // Keep the visible window stable when the Host has nothing new.
        const visible = this.snapshot.selection;
        if (
          page.journal.complete &&
          !page.items.length &&
          !page.turns.length &&
          visible?.output?.journal.status === "ok" &&
          visible.output.cursor === page.journal.next &&
          visible.output.state.stateVersion === page.state.stateVersion &&
          visible.output.journal.historicalGap === page.journal.historicalGap &&
          visible.cwd === route.cwd &&
          visible.live === this.activity.output(scope, page.items).live
        ) return;
        const output = this.reader.output(scope);
        if (output) {
          const { history, historyLoading, historyError, historySteps, historyMedia } =
            this.snapshot.selection ?? {};
          show({
            phase: "v2",
            output,
            cwd: route.cwd,
            history,
            historyLoading,
            historyError,
            historySteps,
            historyMedia,
            ...this.activity.output(scope, output.items),
          });
        }
        return;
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
      throw new MobileInputNotSent("mobile.notice.protocolMismatch");
    if (!connection || selected?.sessionId !== sessionId)
      throw new LocalInputError("mobile.notice.chooseSession");
    if (this.snapshot.selection?.phase === "loading") await this.refresh();
    if (selected !== this.selected || connection !== this.connection || selected.registered?.current() === false)
      throw new LocalInputError("mobile.notice.sendConnectionChanged");
    if (this.snapshot.selection?.phase === "legacy")
      throw new LocalInputError("mobile.notice.legacySession");
    if (this.snapshot.selection?.phase === "upgrade" || this.getSnapshot().status === "upgrade")
      throw new LocalInputError("mobile.notice.protocolMismatch");
    if (this.snapshot.selection?.phase !== "v2" || !selected.scope || selected.bound !== connection)
      throw new LocalInputError("mobile.notice.sendOffline");
    if (draftKey !== undefined && this.snapshot.draftTarget?.key !== draftKey)
      throw new MobileInputNotSent("mobile.notice.draftSession");
    return selected.scope;
  }

  assertInputScope(scope: Scope) {
    const { connection, selected } = this;
    if (!connection || this.snapshot.selection?.phase !== "v2" || selected?.scope !== scope ||
        selected.bound !== connection || selected.registered?.current() === false)
      throw new MobileInputNotSent("mobile.notice.selectionChanged");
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

  readFile = async (
    detail: SessionOutputPage["items"][number]["detail"],
    workspace: string,
    target: string,
  ): Promise<MobileFilePreview | { status: "disconnected" | "upgrade" }> => {
    const selected = this.selected;
    const connection = this.connection;
    if (!connection) return { status: "disconnected" };
    if (!connection.workFilePreview) return { status: "upgrade" };
    const current = () => {
      const view = this.snapshot.selection;
      const page = view?.history ?? view?.output;
      return (
        selected?.scope &&
        selected === this.selected &&
        selected.bound === connection &&
        selected.registered?.current() !== false &&
        view?.phase === "v2" &&
        workspace === view.cwd &&
        this.checkpointKey(selected.scope, connection.deviceId) ===
          this.checkpointKey(detail, connection.deviceId) &&
        page?.items.some((row) => row.itemId === detail.itemId && row.detail.after === detail.after)
      );
    };
    if (!current()) return { status: "denied" };
    try {
      const response = await this.request(connection, mobileReadWorkspaceFile, {
        ...detail,
        workspace,
        target,
      });
      if (connection !== this.connection) return { status: "disconnected" };
      if (!current()) return { status: "denied" };
      return mobileFilePreview.parse(response);
    } catch (error) {
      if (connection !== this.connection) return { status: "disconnected" };
      const phase = this.errorPhase(error);
      if (phase === "denied" && selected && selected === this.selected) {
        this.publish({ selection: this.denySelection(selected) });
        void this.refreshCatalog();
      }
      return { status: phase === "error" ? "unavailable" : phase };
    }
  };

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
            ? {
                history,
                historyMedia: this.activity.output(selected.scope, history.items).media,
                historySteps: this.activity.output(selected.scope, history.items).steps,
              }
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
    this.selected = { ...selected, historyRead: undefined };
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
