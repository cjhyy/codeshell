import { describe, expect, test } from "bun:test";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  sessionAccessRevoked,
  sessionDirectoryChanged,
  sessionReadMethods,
  sessionUpgradeRequired,
  sessionVersion,
} from "@cjhyy/code-shell-core/session-v2";
import { MobileSessionReads, type WorkSessionSnapshot } from "./mobileSessionReads";

const hostId = "00000000-0000-4000-8000-000000000001";
const deviceId = "dev-1";
const CHECKPOINTS_KEY = "cs.sessionReadCheckpoints";
const busy = { code: -32012, message: "Session reader is busy" };
const changed = {
  code: sessionDirectoryChanged,
  message: "Session directory changed. Start a new listing.",
};

type Reply = { result: unknown } | { error: { code: number; message: string } };
type Row = {
  hostId: string;
  projectId: string;
  sessionId: string;
  title: string;
  source: "native";
  createdAt: number;
};
type Params = { hostId: string; projectId?: string; after?: string; sessionId?: string };
/** Returning undefined answers from the synthetic Host directory; "hold" parks the reply. */
type Hook = (params: Params, call: number) => Reply | "hold" | undefined;

const row = (projectId: string, sessionId: string, title = sessionId, createdAt = 1): Row => ({
  hostId,
  projectId,
  sessionId,
  title,
  source: "native",
  createdAt,
});

/** A synthetic Host transport around the real MobileSessionReads. */
function fixture() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  const reads = new MobileSessionReads(() => storage);
  const host = {
    projects: [{ projectId: "p1", name: "One" }] as { projectId: string; name: string }[],
    sessions: { p1: [row("p1", "a"), row("p1", "b")] } as Record<string, Row[]>,
    versions: {} as Record<string, number>,
    pageSize: 64,
  };
  const log: { connection: number; method: string; params: Params }[] = [];
  const held: {
    method: string;
    params: Params;
    requestId: string;
    connection: number;
    reply(reply: Reply): void;
  }[] = [];
  const hooks: { projects?: Hook; sessions?: Hook; resolve?: Hook } = {};
  let calls = { projects: 0, sessions: 0, resolve: 0 };
  let generation = 0;

  const directory = (params: Params): Reply => {
    const projectId = params.projectId!;
    const version = host.versions[projectId] ?? 1;
    let start = 0;
    if (params.after) {
      const [cursorProject, index, cursorVersion] = JSON.parse(params.after);
      // Like the desktop Host: an outdated cursor is a changed directory.
      if (cursorProject !== projectId || cursorVersion !== version) return { error: changed };
      start = index;
    }
    const rows = (host.sessions[projectId] ?? [])
      .slice()
      .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1));
    const end = start + host.pageSize;
    return {
      result: {
        hostId,
        projectId,
        directoryVersion: version,
        sessions: rows.slice(start, end),
        ...(end < rows.length ? { next: JSON.stringify([projectId, end, version]) } : {}),
      },
    };
  };

  const connect = () => {
    const connection = ++generation;
    const reply = (requestId: string, answer: Reply) =>
      reads.observe({ type: "session.v2.reply", requestId, ...answer } as MobileServerEvent);
    const send = (event: MobileClientEvent) => {
      if (event.type !== "session.v2.read") return false;
      const { method, requestId } = event;
      const params = event.params as Params;
      log.push({ connection, method, params });
      let answer: Reply | "hold" | undefined;
      if (method === "initialize")
        answer = {
          result: {
            sessionVersion,
            hostId,
            capabilities: {
              methods: sessionReadMethods,
              maxPageFrames: 64,
              ordinaryInput: true,
              inputReceipts: true,
            },
          },
        };
      else if (method === "session-v2/projects/list")
        answer = hooks.projects?.(params, ++calls.projects) ?? {
          result: { hostId, projects: host.projects },
        };
      else if (method === "session-v2/sessions/list")
        answer = hooks.sessions?.(params, ++calls.sessions) ?? directory(params);
      else if (method === "session-v2/resolve")
        answer = hooks.resolve?.(params, ++calls.resolve) ?? {
          result: { kind: "fresh", projectId: "p1" },
        };
      else throw new Error("unexpected method " + method);
      if (answer === "hold")
        held.push({
          method,
          params,
          requestId,
          connection,
          reply: (value) => reply(requestId, value),
        });
      else reply(requestId, answer);
      return true;
    };
    reads.connect(
      {
        type: "auth.ok",
        device: { id: deviceId, name: "Phone" },
        sessionReadHostId: hostId,
        workAttachmentUploads: 1,
      } as Extract<MobileServerEvent, { type: "auth.ok" }>,
      send,
    );
    return connection;
  };

  const snapshots: WorkSessionSnapshot[] = [];
  reads.subscribe(() => snapshots.push(reads.getSnapshot()));
  const ids = (snapshot = reads.getSnapshot()) =>
    snapshot.sessions.map(({ sessionId }) => sessionId);
  return {
    reads,
    host,
    hooks,
    log,
    held,
    store,
    snapshots,
    ids,
    connect,
    methods: () => log.map(({ method }) => method.replace("session-v2/", "")),
    resetLog() {
      log.length = 0;
      snapshots.length = 0;
      calls = { projects: 0, sessions: 0, resolve: 0 };
    },
    async ready() {
      connect();
      await reads.refreshCatalog();
      this.resetLog();
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("MobileSessionReads catalog refresh", () => {
  test("an unchanged directory keeps the snapshot and row references without publishing", async () => {
    const f = fixture();
    await f.ready();
    const before = f.reads.getSnapshot();
    await f.reads.refreshCatalog();
    expect(f.methods()).toEqual(["projects/list", "sessions/list"]);
    expect(f.snapshots).toHaveLength(0);
    expect(f.reads.getSnapshot()).toBe(before);
  });

  test("field, order and project updates publish once and reuse unchanged rows", async () => {
    const f = fixture();
    f.host.projects.push({ projectId: "p2", name: "Two" });
    f.host.sessions.p2 = [row("p2", "c")];
    await f.ready();
    const before = f.reads.getSnapshot();
    const [a, b] = before.sessions;
    f.host.sessions.p1 = [row("p1", "a"), row("p1", "b", "renamed", 9)];
    await f.reads.refreshCatalog();
    expect(f.snapshots).toHaveLength(1);
    let after = f.reads.getSnapshot();
    expect(after.sessions[0]).toBe(a);
    expect(after.sessions[1]).not.toBe(b);
    expect(after.sessions[1]).toMatchObject({ title: "renamed", createdAt: 9 });
    expect(after.projects).toBe(before.projects);

    // Project order is session order; a rename alone is still published.
    f.host.projects.reverse();
    f.host.projects[0] = { projectId: "p2", name: "Second" };
    await f.reads.refreshCatalog();
    after = f.reads.getSnapshot();
    expect(f.snapshots).toHaveLength(2);
    expect(f.ids()).toEqual(["c", "a", "b"]);
    expect(after.projects.map(({ name }) => name)).toEqual(["Second", "One"]);
    expect(after.sessions[1]).toBe(a);
  });

  test("a complete multi-project, multi-page directory replaces rows in one publish", async () => {
    const f = fixture();
    f.host.pageSize = 2;
    await f.ready();
    f.host.projects.push({ projectId: "p2", name: "Two" });
    f.host.sessions.p1 = ["a", "b", "c", "d", "e"].map((id) => row("p1", id));
    f.host.sessions.p2 = ["x", "y", "z"].map((id) => row("p2", id));
    await f.reads.refreshCatalog();
    expect(f.methods()).toEqual(["projects/list", ...Array(5).fill("sessions/list")]);
    expect(f.snapshots.map((snapshot) => f.ids(snapshot))).toEqual([
      ["a", "b", "c", "d", "e", "x", "y", "z"],
    ]);
  });

  for (const kind of ["version", "error"] as const)
    test(`later-page ${kind} drift restarts once from projects without partial publishes`, async () => {
      const f = fixture();
      f.host.pageSize = 1;
      f.host.projects.push({ projectId: "p2", name: "Two" });
      f.host.sessions.p2 = [row("p2", "x"), row("p2", "y")];
      await f.ready();
      f.hooks.sessions = (params, call) => {
        if (call !== 4 || params.projectId !== "p2") return undefined;
        // The second project changes between its pages.
        f.host.sessions.p2 = [row("p2", "y"), row("p2", "z")];
        f.host.versions.p2 = 2;
        if (kind === "error") return undefined;
        return {
          result: { hostId, projectId: "p2", directoryVersion: 2, sessions: [row("p2", "z")] },
        };
      };
      await f.reads.refreshCatalog();
      expect(f.methods()).toEqual([
        "projects/list",
        "sessions/list",
        "sessions/list",
        "sessions/list",
        "sessions/list",
        "projects/list",
        "sessions/list",
        "sessions/list",
        "sessions/list",
        "sessions/list",
      ]);
      expect(f.snapshots.map((snapshot) => f.ids(snapshot))).toEqual([["a", "b", "y", "z"]]);
      expect(f.reads.getSnapshot().status).toBeUndefined();
    });

  test("a drifting directory is retried at most once and then fails closed", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.sessions = () => ({ error: changed });
    await f.reads.refreshCatalog();
    expect(f.methods()).toEqual([
      "projects/list",
      "sessions/list",
      "projects/list",
      "sessions/list",
    ]);
    expect(f.snapshots).toHaveLength(1);
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [], status: "error" });
    await flush();
    expect(f.log).toHaveLength(4);
  });

  test("directory change on the project list is not retried", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.projects = () => ({ error: changed });
    await f.reads.refreshCatalog();
    expect(f.methods()).toEqual(["projects/list"]);
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [], status: "error" });
  });

  test("a repeated cursor fails closed without a retry", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.sessions = (params) => ({
      result: {
        hostId,
        projectId: "p1",
        directoryVersion: 1,
        sessions: [],
        next: params.after === "one" ? "two" : "one",
      },
    });
    await f.reads.refreshCatalog();
    expect(f.methods()).toEqual([
      "projects/list",
      "sessions/list",
      "sessions/list",
      "sessions/list",
    ]);
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [], status: "error" });
  });

  test("Host busy keeps the last complete rows, marks error, and the next success clears it", async () => {
    const f = fixture();
    await f.ready();
    const before = f.reads.getSnapshot();
    f.hooks.sessions = () => ({ error: busy });
    await f.reads.refreshCatalog();
    expect(f.methods()).toEqual(["projects/list", "sessions/list"]);
    expect(f.snapshots).toHaveLength(1);
    let snapshot = f.reads.getSnapshot();
    expect(snapshot.status).toBe("error");
    expect(snapshot.sessions).toBe(before.sessions);
    expect(snapshot.projects).toBe(before.projects);

    f.hooks.sessions = undefined;
    f.hooks.projects = () => ({ error: busy });
    await f.reads.refreshCatalog();
    expect(f.ids()).toEqual(["a", "b"]);
    expect(f.snapshots).toHaveLength(1);

    f.hooks.projects = undefined;
    f.host.sessions.p1.push(row("p1", "c"));
    await f.reads.refreshCatalog();
    snapshot = f.reads.getSnapshot();
    expect(snapshot.status).toBeUndefined();
    expect(f.ids()).toEqual(["a", "b", "c"]);
    expect(f.snapshots.some((value) => value.sessions.length === 0)).toBe(false);
  });

  test("busy keeps only rows still allowed by the newest project list", async () => {
    const f = fixture();
    f.host.projects.push({ projectId: "p2", name: "Two" });
    f.host.sessions.p2 = [row("p2", "x")];
    await f.ready();
    f.host.projects = [{ projectId: "p2", name: "Two" }];
    f.hooks.sessions = () => ({ error: busy });
    await f.reads.refreshCatalog();
    expect(f.ids()).toEqual(["x"]);
    expect(f.reads.getSnapshot().projects.map(({ projectId }) => projectId)).toEqual(["p2"]);
    expect(f.reads.getSnapshot().status).toBe("error");
  });

  test("busy without a complete directory on this connection does not show old rows", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.sessions = () => ({ error: busy });
    f.connect();
    await f.reads.refreshCatalog();
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [], status: "error" });
  });

  for (const [name, reply, status] of [
    ["generic Host failure", { error: { code: -32603, message: "Internal error" } }, "error"],
    ["revoked access", { error: { code: sessionAccessRevoked, message: "revoked" } }, "denied"],
    ["upgrade", { error: { code: sessionUpgradeRequired, message: "upgrade" } }, "upgrade"],
    [
      "wrong project identity",
      { result: { hostId, projectId: "p9", directoryVersion: 1, sessions: [] } },
      "error",
    ],
    ["malformed response", { result: { hostId, projectId: "p1", sessions: "nope" } }, "error"],
  ] as const)
    test(`${name} fails closed instead of keeping old rows`, async () => {
      const f = fixture();
      await f.ready();
      f.hooks.sessions = () => reply;
      await f.reads.refreshCatalog();
      expect(f.methods()).toEqual(["projects/list", "sessions/list"]);
      expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [], status });
    });

  test("an authoritative empty directory clears rows", async () => {
    const f = fixture();
    await f.ready();
    f.host.sessions.p1 = [];
    await f.reads.refreshCatalog();
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [{ projectId: "p1" }] });
    f.host.projects = [];
    await f.reads.refreshCatalog();
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [] });
    expect(f.reads.getSnapshot().status).toBeUndefined();
  });

  test("a shrunk project scope removes rows, selection and checkpoints before session pages arrive", async () => {
    const f = fixture();
    f.host.projects.push({ projectId: "p2", name: "Two" });
    f.host.sessions.p2 = [row("p2", "x")];
    await f.ready();
    f.hooks.resolve = () => ({ result: { kind: "fresh", projectId: "p2" } });
    await f.reads.select(
      "x",
      () => {},
      () => true,
    );
    expect(f.reads.getSnapshot().selection).toMatchObject({ sessionId: "x", phase: "v2" });
    f.store.set(
      CHECKPOINTS_KEY,
      JSON.stringify([
        [JSON.stringify([hostId, deviceId, "p1", "a"]), "c1"],
        [JSON.stringify([hostId, deviceId, "p2", "x"]), "c2"],
      ]),
    );
    f.host.projects = [{ projectId: "p1", name: "One" }];
    f.hooks.sessions = () => "hold";
    const read = f.reads.refreshCatalog();
    await flush();
    expect(f.held).toHaveLength(1);
    const snapshot = f.reads.getSnapshot();
    expect(f.ids()).toEqual(["a", "b"]);
    expect(snapshot.projects.map(({ projectId }) => projectId)).toEqual(["p1"]);
    expect(snapshot.selection).toEqual({ sessionId: "x", phase: "denied" });
    expect(JSON.parse(f.store.get(CHECKPOINTS_KEY)!).map(([, cursor]: string[]) => cursor)).toEqual(
      ["c1"],
    );
    f.hooks.sessions = undefined;
    f.held[0].reply({
      result: {
        hostId,
        projectId: "p1",
        directoryVersion: 1,
        sessions: [row("p1", "a"), row("p1", "b")],
      },
    });
    await read;
    expect(f.reads.getSnapshot()).toBe(snapshot);
  });

  test("a retry that loses a project never resurrects its rows", async () => {
    const f = fixture();
    f.host.projects.push({ projectId: "p2", name: "Two" });
    f.host.sessions.p2 = [row("p2", "x")];
    await f.ready();
    f.hooks.sessions = (params, call) => {
      if (call !== 2) return undefined;
      f.host.projects = [{ projectId: "p1", name: "One" }];
      return { error: changed };
    };
    await f.reads.refreshCatalog();
    expect(f.snapshots.map((snapshot) => f.ids(snapshot))).toEqual([["a", "b"]]);
    expect(f.reads.getSnapshot().projects.map(({ projectId }) => projectId)).toEqual(["p1"]);
  });

  test("selection and draft changes during a catalog read survive its publish", async () => {
    const f = fixture();
    await f.ready();
    f.host.sessions.p1.push(row("p1", "c"));
    f.hooks.sessions = () => "hold";
    const read = f.reads.refreshCatalog();
    await flush();
    f.reads.pinDraftTarget("draft-1", { projectId: "p1", cwd: "/work" });
    await f.reads.select(
      "b",
      () => {},
      () => true,
    );
    const { selection, draftTarget } = f.reads.getSnapshot();
    expect(selection).toMatchObject({ sessionId: "b", phase: "v2" });
    f.hooks.sessions = undefined;
    f.held[0].reply({
      result: { hostId, projectId: "p1", directoryVersion: 1, sessions: f.host.sessions.p1 },
    });
    await read;
    expect(f.ids()).toEqual(["a", "b", "c"]);
    expect(f.reads.getSnapshot().selection).toBe(selection);
    expect(f.reads.getSnapshot().draftTarget).toBe(draftTarget);
  });

  test("concurrent refreshes share one directory read", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.sessions = () => "hold";
    const first = f.reads.refreshCatalog();
    const second = f.reads.refreshCatalog();
    expect(second).toBe(first);
    await flush();
    expect(f.methods()).toEqual(["projects/list", "sessions/list"]);
    f.held[0].reply({
      result: { hostId, projectId: "p1", directoryVersion: 1, sessions: [row("p1", "a")] },
    });
    await Promise.all([first, second]);
    expect(f.methods()).toEqual(["projects/list", "sessions/list"]);
    expect(f.ids()).toEqual(["a"]);
    f.hooks.sessions = undefined;
    await f.reads.refreshCatalog();
    expect(f.methods()).toHaveLength(4);
  });

  test("a late reply from a replaced connection cannot publish or block the new read", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.sessions = (_params, call) => (call === 1 ? "hold" : undefined);
    const stale = f.reads.refreshCatalog();
    await flush();
    const late = f.held[0];
    f.host.sessions.p1 = [row("p1", "fresh")];
    const second = f.connect();
    await f.reads.refreshCatalog();
    await stale;
    expect(f.ids()).toEqual(["fresh"]);
    expect(
      f.log.filter(({ connection }) => connection === second).map(({ method }) => method),
    ).toContain("session-v2/sessions/list");
    const settled = f.reads.getSnapshot();
    late.reply({
      result: { hostId, projectId: "p1", directoryVersion: 1, sessions: [row("p1", "old")] },
    });
    await flush();
    expect(f.reads.getSnapshot()).toBe(settled);
  });

  test("disconnect during a read drops rows and the read never publishes them", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.sessions = () => "hold";
    const read = f.reads.refreshCatalog();
    await flush();
    f.reads.disconnect();
    await read;
    f.held[0].reply({
      result: { hostId, projectId: "p1", directoryVersion: 1, sessions: [row("p1", "a")] },
    });
    await flush();
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [] });
    expect(f.reads.refreshCatalog()).toBeUndefined();
  });

  test("revocation after busy does not reuse the retained rows", async () => {
    const f = fixture();
    await f.ready();
    f.hooks.sessions = () => ({ error: busy });
    await f.reads.refreshCatalog();
    expect(f.ids()).toEqual(["a", "b"]);
    f.hooks.sessions = () => ({ error: { code: sessionAccessRevoked, message: "revoked" } });
    await f.reads.refreshCatalog();
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], status: "denied" });
    f.hooks.sessions = () => ({ error: busy });
    await f.reads.refreshCatalog();
    expect(f.reads.getSnapshot()).toMatchObject({ sessions: [], projects: [], status: "error" });
  });
});
