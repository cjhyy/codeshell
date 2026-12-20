import { afterEach, expect, test } from "bun:test";
import type {
  SessionCatalogApi,
  SessionCatalogPatch,
  SessionCatalogSnapshot,
  SessionIndex,
  SessionSummary,
} from "../shared/session-catalog";
import { initializeSessionPersistence, SessionPersistence } from "./sessionPersistence";
import { loadSessionIndex, migrateProjectSessionBucket } from "./transcripts";

const live: SessionPersistence[] = [];
afterEach(() => {
  for (const persistence of live.splice(0)) persistence.dispose();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function memoryStorage(initial: Record<string, string> = {}): Storage {
  const values = new Map(Object.entries(initial));
  return {
    get length() {
      return values.size;
    },
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
  };
}

const row = (id: string, fields: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  title: id,
  createdAt: 1,
  updatedAt: 1,
  ...fields,
});
const index = (...sessions: SessionSummary[]): SessionIndex => ({
  sessions,
  activeSessionId: null,
});
const snapshot = (revision: number, project: SessionIndex): SessionCatalogSnapshot => ({
  revision,
  indices: { project },
});

function fixture(options: Partial<SessionCatalogApi> = {}, storage = memoryStorage()) {
  let listener: ((snapshot: SessionCatalogSnapshot) => void) | undefined;
  const errors: unknown[] = [];
  const calls: SessionCatalogPatch[] = [];
  const api: SessionCatalogApi = {
    load: async () => snapshot(0, index()),
    importLegacy: async (indices) =>
      Object.keys(indices).length ? { revision: 1, indices } : api.load(),
    apply: async (patch) => {
      calls.push(patch);
      return snapshot(1, index());
    },
    onChanged: (callback) => {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    ...options,
  };
  const persistence = new SessionPersistence(api, storage, (error) => errors.push(error));
  live.push(persistence);
  return {
    api,
    persistence,
    calls,
    errors,
    changed: (next: SessionCatalogSnapshot) => listener?.(next),
  };
}

test("imports all legacy indices before removing them, leaving every other key untouched", async () => {
  const first = index(row("session.with.dots", { engineSessionId: "engine" }));
  const removed = { ...index(row("archived", { archived: true })), deletedProjectLabel: "Removed" };
  const storage = memoryStorage({
    "codeshell.sessionIndex.project.with.dots": JSON.stringify(first),
    "codeshell.sessionIndex.removed": JSON.stringify(removed),
    "codeshell.preference": "keep preference",
  });
  const imported = deferred<SessionCatalogSnapshot>();
  let sentIndices: Record<string, SessionIndex> | undefined;
  const { persistence } = fixture(
    {
      importLegacy: (indices) => {
        sentIndices = indices;
        return imported.promise;
      },
    },
    storage,
  );
  const initialization = persistence.initialize();
  expect(sentIndices).toEqual({ "project.with.dots": first, removed });
  expect(storage.getItem("codeshell.sessionIndex.project.with.dots")).not.toBeNull();
  imported.resolve({ revision: 3, indices: sentIndices! });
  await initialization;
  expect(storage.getItem("codeshell.sessionIndex.project.with.dots")).toBeNull();
  expect(storage.getItem("codeshell.sessionIndex.removed")).toBeNull();
  expect(storage.getItem("codeshell.preference")).toBe("keep preference");
});

test("emits only changed row fields and retains local edits while another window adds and pins rows", async () => {
  const firstApply = deferred<SessionCatalogSnapshot>();
  const calls: SessionCatalogPatch[] = [];
  const old = row("one", { workspaceProfile: "profile" });
  const { persistence, changed } = fixture({
    load: async () => snapshot(1, index(old)),
    apply: async (patch) => {
      calls.push(patch);
      if (calls.length === 1) return firstApply.promise;
      return snapshot(4, index(row("one", { title: "Local", pinned: true }), row("remote")));
    },
  });
  await persistence.initialize();
  persistence.saveIndex("project", index({ ...old, title: "Local" }));
  expect(calls).toEqual([
    { projectKey: "project", upserts: [{ id: "one", values: { title: "Local" } }] },
  ]);
  changed(snapshot(2, index({ ...old, pinned: true }, row("remote"))));
  expect(persistence.getIndex("project").sessions).toContainEqual({
    ...old,
    title: "Local",
    pinned: true,
  });
  expect(persistence.getIndex("project").sessions).toContainEqual(row("remote"));
  const next = persistence.getIndex("project");
  persistence.saveIndex("project", {
    ...next,
    sessions: next.sessions.map(({ workspaceProfile: _profile, ...session }) => session),
  });
  expect(calls).toHaveLength(1);
  firstApply.resolve(snapshot(3, index({ ...old, title: "Local", pinned: true }, row("remote"))));
  await persistence.flush();
  expect(calls[1]).toEqual({
    projectKey: "project",
    upserts: [{ id: "one", values: {}, removeFields: ["workspaceProfile"] }],
  });
  expect(persistence.getIndex("project").sessions).toContainEqual(
    row("one", { title: "Local", pinned: true }),
  );
});

test("another window's selection updates the shared catalog without moving this window's Session", async () => {
  const calls: SessionCatalogPatch[] = [];
  const { persistence, changed } = fixture({
    load: async () => snapshot(1, { ...index(row("s1"), row("s2")), activeSessionId: "s1" }),
    apply: async (patch) => {
      calls.push(patch);
      return snapshot(10 + calls.length, {
        ...index(row("s1"), row("s2", { title: "Renamed elsewhere" }), row("s3")),
        activeSessionId: patch.activeSessionId ?? "s2",
      });
    },
  });
  await persistence.initialize();
  expect(persistence.getIndex("project").activeSessionId).toBe("s1");

  // Window B selects s2 and renames it; window A keeps viewing s1.
  changed(
    snapshot(2, {
      ...index(row("s1"), row("s2", { title: "Renamed elsewhere" })),
      activeSessionId: "s2",
    }),
  );
  expect(persistence.getIndex("project").activeSessionId).toBe("s1");
  expect(persistence.getIndex("project").sessions).toContainEqual(
    row("s2", { title: "Renamed elsewhere" }),
  );

  // A local edit keeps A's selection too.
  const current = persistence.getIndex("project");
  persistence.saveIndex("project", { ...current, sessions: [...current.sessions, row("s3")] });
  await persistence.flush();
  expect(persistence.getIndex("project").activeSessionId).toBe("s1");

  // This window's own selection still moves it.
  persistence.saveIndex("project", { ...persistence.getIndex("project"), activeSessionId: "s3" });
  expect(persistence.getIndex("project").activeSessionId).toBe("s3");
  await persistence.flush();
  expect(calls.at(-1)?.activeSessionId).toBe("s3");

  // A remote deletion of the current Session exits it.
  changed(snapshot(50, { ...index(row("s1"), row("s2")), activeSessionId: "s2" }));
  expect(persistence.getIndex("project").activeSessionId).toBeNull();
});

test("failed writes remain visible, notify errors, reject flush and retry without losing queued edits", async () => {
  let failed = true;
  const calls: SessionCatalogPatch[] = [];
  const { persistence } = fixture({
    apply: async (patch) => {
      calls.push(patch);
      if (failed) throw new Error("read-only disk");
      return snapshot(calls.length, {
        ...index(row("new", { title: calls.length > 1 ? "Renamed" : "new" })),
        activeSessionId: "new",
      });
    },
  });
  const notices: unknown[] = [];
  persistence.subscribeErrors((error) => notices.push(error));
  await persistence.initialize();
  persistence.saveIndex("project", { ...index(row("new")), activeSessionId: "new" });
  persistence.saveIndex("project", {
    ...index(row("new", { title: "Renamed" })),
    activeSessionId: "new",
  });
  await expect(persistence.flush()).rejects.toThrow("read-only disk");
  expect(notices.length).toBeGreaterThan(0);
  expect(persistence.getIndex("project")).toEqual({
    ...index(row("new", { title: "Renamed" })),
    activeSessionId: "new",
  });
  failed = false;
  await persistence.flush();
  expect(calls.at(-1)).toEqual({
    projectKey: "project",
    upserts: [{ id: "new", values: { title: "Renamed" } }],
  });
});

test("ignores stale catalog snapshots and explicitly deletes rows without replacing another row", async () => {
  const calls: SessionCatalogPatch[] = [];
  const { persistence, changed } = fixture({
    load: async () => snapshot(4, index(row("remove"), row("keep"))),
    apply: async (patch) => {
      calls.push(patch);
      return snapshot(5, index(row("keep")));
    },
  });
  await persistence.initialize();
  changed(snapshot(2, index(row("stale"))));
  persistence.saveIndex("project", index(row("keep")));
  await persistence.flush();
  expect(calls).toEqual([{ projectKey: "project", deletedSessionIds: ["remove"] }]);
  expect(persistence.getIndex("project")).toEqual(index(row("keep")));
});

test("an empty installation acknowledges legacy migration once instead of leaving stale import open", async () => {
  const imports: unknown[] = [];
  const { persistence } = fixture({
    importLegacy: async (indices) => {
      imports.push(indices);
      return snapshot(1, index());
    },
    load: async () => {
      throw new Error("empty migration was skipped");
    },
  });
  await persistence.initialize();
  await persistence.initialize();
  expect(imports).toEqual([{}]);
});

test("a remote deletion does not resurrect an incomplete row from a pending local field edit", async () => {
  const pending = deferred<SessionCatalogSnapshot>();
  const { persistence, changed } = fixture({
    load: async () => snapshot(1, index(row("gone"))),
    apply: () => pending.promise,
  });
  await persistence.initialize();
  persistence.saveIndex("project", index(row("gone", { pinned: true })));
  changed(snapshot(2, index()));
  expect(persistence.getIndex("project").sessions).toEqual([]);
  pending.resolve(snapshot(2, index()));
  await persistence.flush();
  expect(persistence.getIndex("project").sessions).toEqual([]);
});

test("project migration commits the destination catalog before emptying the source", async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const source = row("session", { engineSessionId: "engine" });
  const operations: string[] = [];
  let canonical: SessionCatalogSnapshot = { revision: 1, indices: { old: index(source) } };
  const storage = memoryStorage();
  const { api } = fixture(
    {
      load: async () => canonical,
      apply: async (patch) => {
        operations.push(`catalog:${patch.projectKey}`);
        canonical = {
          revision: canonical.revision + 1,
          indices: {
            ...canonical.indices,
            [patch.projectKey]: patch.projectKey === "new" ? index(source) : index(),
          },
        };
        return canonical;
      },
    },
    storage,
  );
  Object.defineProperty(globalThis, "window", {
    value: { codeshell: { sessionCatalog: api, log: () => undefined } },
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  try {
    await initializeSessionPersistence();
    await migrateProjectSessionBucket("old", "new");
    expect(operations).toEqual(["catalog:new", "catalog:old"]);
    expect(loadSessionIndex("old")).toEqual(index());
    expect(loadSessionIndex("new")).toEqual(index(source));
  } finally {
    if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
    else delete (globalThis as Record<string, unknown>).window;
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
});
