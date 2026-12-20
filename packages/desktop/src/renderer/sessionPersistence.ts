import type {
  SessionCatalogPatch,
  SessionCatalogApi,
  SessionCatalogSnapshot,
  SessionIndex,
  SessionSummary,
} from "../shared/session-catalog";

export type SessionPersistenceBridge = SessionCatalogApi;

const LEGACY_INDEX_PREFIX = "codeshell.sessionIndex.";
const EMPTY_INDEX: SessionIndex = { sessions: [], activeSessionId: null };
function projectPatch(
  projectKey: string,
  previous: SessionIndex,
  next: SessionIndex,
): SessionCatalogPatch | undefined {
  const patch: SessionCatalogPatch = { projectKey };
  const before = new Map(previous.sessions.map((session) => [session.id, session]));
  const after = new Set(next.sessions.map((session) => session.id));
  const upserts: NonNullable<SessionCatalogPatch["upserts"]> = [];
  for (const session of next.sessions) {
    const old = before.get(session.id);
    if (!old) {
      upserts.push({ id: session.id, values: { ...session } });
      continue;
    }
    const values: Partial<SessionSummary> = {};
    const removeFields: Array<keyof SessionSummary> = [];
    for (const field of new Set([...Object.keys(old), ...Object.keys(session)]) as Set<
      keyof SessionSummary
    >) {
      if (field === "id" || old[field] === session[field]) continue;
      if (session[field] === undefined) removeFields.push(field);
      else Object.assign(values, { [field]: session[field] });
    }
    if (Object.keys(values).length || removeFields.length) {
      upserts.push({
        id: session.id,
        values,
        ...(removeFields.length ? { removeFields } : {}),
      });
    }
  }
  if (upserts.length) patch.upserts = upserts;
  const deletedSessionIds = previous.sessions
    .filter((session) => !after.has(session.id))
    .map((session) => session.id);
  if (deletedSessionIds.length) patch.deletedSessionIds = deletedSessionIds;
  if (previous.activeSessionId !== next.activeSessionId)
    patch.activeSessionId = next.activeSessionId;
  if (previous.deletedProjectLabel !== next.deletedProjectLabel)
    patch.deletedProjectLabel = next.deletedProjectLabel ?? null;
  return Object.keys(patch).length > 1 ? patch : undefined;
}

/** Reapply optimistic field edits over a newer canonical snapshot from another window. */
function projectPatchOn(index: SessionIndex, patch: SessionCatalogPatch): SessionIndex {
  const rows = new Map(index.sessions.map((session) => [session.id, { ...session }]));
  for (const upsert of patch.upserts ?? []) {
    if (
      !rows.has(upsert.id) &&
      (typeof upsert.values.title !== "string" ||
        typeof upsert.values.createdAt !== "number" ||
        typeof upsert.values.updatedAt !== "number")
    )
      continue;
    const session = { ...rows.get(upsert.id), ...upsert.values, id: upsert.id } as SessionSummary;
    for (const field of upsert.removeFields ?? []) {
      if (field !== "id") delete session[field];
    }
    rows.set(upsert.id, session);
  }
  for (const sessionId of patch.deletedSessionIds ?? []) rows.delete(sessionId);
  const active =
    patch.activeSessionId !== undefined ? patch.activeSessionId : index.activeSessionId;
  const label =
    patch.deletedProjectLabel !== undefined ? patch.deletedProjectLabel : index.deletedProjectLabel;
  return {
    sessions: [...rows.values()].sort((left, right) => right.updatedAt - left.updatedAt),
    activeSessionId: active && rows.has(active) && !rows.get(active)?.archived ? active : null,
    ...(label ? { deletedProjectLabel: label } : {}),
  };
}

/** One conversation, as `<project bucket segment>::<sessionId>`. */
export type FlushScope = { bucket: string; inlineFailure?: boolean };

/** Main owns persistence; this class owns one window's immediate projection and unacknowledged edits. */
export class SessionPersistence {
  private canonical: SessionCatalogSnapshot = { revision: -1, indices: {} };
  private projection: Record<string, SessionIndex> = {};
  private pending: SessionCatalogPatch[] = [];
  /**
   * This window's current Session per project. The catalog's activeSessionId
   * is shared by every window (the last selection anywhere); it only seeds a
   * project the first time this window sees it, so another window's ordinary
   * selection never moves this one.
   */
  private readonly windowActive = new Map<string, string | null>();
  private readonly listeners = new Set<() => void>();
  private readonly errorListeners = new Set<(error: unknown) => void>();
  private initialization?: Promise<void>;
  private initialized = false;
  private unsubscribe?: () => void;
  private catalogWrite?: Promise<void>;
  constructor(
    private readonly bridge: SessionPersistenceBridge,
    private readonly storage?: Storage,
    private readonly onError: (error: unknown) => void = () => undefined,
  ) {
    this.canonical.indices = this.legacyIndices();
    this.projection = this.canonical.indices;
  }

  private legacyIndices(): Record<string, SessionIndex> {
    const indices: Record<string, SessionIndex> = {};
    if (!this.storage) return indices;
    for (let index = 0; index < this.storage.length; index += 1) {
      const key = this.storage.key(index);
      if (!key?.startsWith(LEGACY_INDEX_PREFIX)) continue;
      try {
        const parsed = JSON.parse(this.storage.getItem(key) ?? "null") as SessionIndex;
        if (Array.isArray(parsed?.sessions))
          indices[key.slice(LEGACY_INDEX_PREFIX.length)] = parsed;
      } catch {
        // Preserve unreadable entries for recovery; never acknowledge or remove them.
      }
    }
    return indices;
  }

  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.initialization) return this.initialization;
    this.unsubscribe ??= this.bridge.onChanged((snapshot) => this.acceptSnapshot(snapshot));
    const operation = async () => {
      const legacy = this.legacyIndices();
      const captured = new Map(
        Object.keys(legacy).map((projectKey) => {
          const key = `${LEGACY_INDEX_PREFIX}${projectKey}`;
          return [key, this.storage?.getItem(key)] as const;
        }),
      );
      // Even an empty installation needs the marker that fences stale legacy
      // browsers from later importing their old copy over a newer catalog.
      const snapshot = await this.bridge.importLegacy(legacy);
      this.acceptSnapshot(snapshot);
      for (const [key, value] of captured) {
        if (this.storage && this.storage.getItem(key) === value) this.storage.removeItem(key);
      }
      this.initialized = true;
      this.notify();
      this.scheduleCatalogWrite();
    };
    this.initialization = operation().catch((error) => {
      this.initialization = undefined;
      throw error;
    });
    return this.initialization;
  }

  getIndex(projectKey: string): SessionIndex {
    return this.projection[projectKey] ?? EMPTY_INDEX;
  }

  getIndices(): Record<string, SessionIndex> {
    return this.projection;
  }

  saveIndex(projectKey: string, next: SessionIndex): void {
    if (next.activeSessionId !== this.getIndex(projectKey).activeSessionId) {
      this.windowActive.set(projectKey, next.activeSessionId);
    }
    const patch = projectPatch(projectKey, this.getIndex(projectKey), next);
    if (!patch) return;
    this.pending.push(patch);
    this.reproject();
    this.scheduleCatalogWrite();
  }

  private acceptSnapshot(snapshot: SessionCatalogSnapshot): void {
    if (snapshot.revision < this.canonical.revision) return;
    this.canonical = snapshot;
    this.reproject();
  }

  private reproject(): void {
    const next = { ...this.canonical.indices };
    for (const patch of this.pending) {
      next[patch.projectKey] = projectPatchOn(next[patch.projectKey] ?? EMPTY_INDEX, patch);
    }
    for (const [projectKey, index] of Object.entries(next)) {
      if (!this.windowActive.has(projectKey)) {
        this.windowActive.set(projectKey, index.activeSessionId);
        continue;
      }
      const active = this.windowActive.get(projectKey) ?? null;
      const row = active ? index.sessions.find((session) => session.id === active) : undefined;
      // A deleted or archived current Session exits to a draft.
      const visible = row && !row.archived ? active : null;
      if (visible !== active) this.windowActive.set(projectKey, visible);
      if (index.activeSessionId !== visible)
        next[projectKey] = { ...index, activeSessionId: visible };
    }
    this.projection = next;
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        this.onError(error);
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeErrors(listener: (error: unknown) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  private reportError = (error: unknown): void => {
    try {
      this.onError(error);
    } catch {
      /* diagnostics cannot reject the write twice */
    }
    for (const listener of this.errorListeners) {
      try {
        listener(error);
      } catch {
        // UI notifications cannot discard a pending write or reject a second time.
      }
    }
  };

  private inlineFailures = new WeakSet<SessionCatalogPatch>();
  private scheduleCatalogWrite(): void {
    if (!this.initialized || this.catalogWrite || !this.pending.length) return;
    const write = async () => {
      while (this.pending.length) {
        const patch = this.pending[0]!;
        const snapshot = await this.bridge.apply(patch);
        this.pending.shift();
        this.acceptSnapshot(snapshot);
      }
    };
    this.catalogWrite = write().finally(() => {
      this.catalogWrite = undefined;
    });
    void this.catalogWrite.catch((error) => {
      const failed = this.pending[0];
      if (!failed || !this.inlineFailures.delete(failed)) this.reportError(error);
    });
  }

  /**
   * Stage every listener's pending edits, then drain the directory catalog.
   * A scope names the conversation whose send owns the flush.
   */
  async flush(scope?: FlushScope): Promise<void> {
    if (scope?.inlineFailure) {
      // Only a send that owns this exact edit reports its failure at the bubble.
      for (const patch of this.pending)
        if (
          !patch.deletedSessionIds &&
          patch.upserts?.length === 1 &&
          patch.projectKey + "::" + patch.upserts[0]!.id === scope.bucket
        )
          this.inlineFailures.add(patch);
    }
    await this.initialize();
    this.scheduleCatalogWrite();
    await this.catalogWrite;
  }

  dispose(): void {
    this.unsubscribe?.();
    this.listeners.clear();
    this.errorListeners.clear();
  }
}

let activeBridge: SessionPersistenceBridge | undefined;
let activePersistence: SessionPersistence | undefined;

export function getSessionPersistence(): SessionPersistence | undefined {
  const bridge =
    typeof window === "undefined"
      ? undefined
      : (window.codeshell as unknown as { sessionCatalog?: SessionPersistenceBridge })
          ?.sessionCatalog;
  if (!bridge) return undefined;
  if (bridge !== activeBridge) {
    activePersistence?.dispose();
    activeBridge = bridge;
    activePersistence = new SessionPersistence(
      bridge,
      typeof localStorage === "undefined" ? undefined : localStorage,
      (error) => {
        window.codeshell?.log?.("session.persistence_write_failed", { error: String(error) });
      },
    );
  }
  return activePersistence;
}

export async function initializeSessionPersistence(): Promise<void> {
  await getSessionPersistence()?.initialize();
}

export async function flushSessionPersistence(scope?: FlushScope): Promise<void> {
  await getSessionPersistence()?.flush(scope);
}

export function subscribeSessionPersistence(listener: () => void): () => void {
  return getSessionPersistence()?.subscribe(listener) ?? (() => undefined);
}

export function getSessionPersistenceIndices(): Record<string, SessionIndex> {
  return getSessionPersistence()?.getIndices() ?? {};
}

export function subscribeSessionPersistenceErrors(listener: (error: unknown) => void): () => void {
  return getSessionPersistence()?.subscribeErrors(listener) ?? (() => undefined);
}
