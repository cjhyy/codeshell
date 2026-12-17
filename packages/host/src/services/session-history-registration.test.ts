import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core";
import { readPublishedOutputStream, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { SessionHistoryIndex, type SessionHistoryOptions } from "./session-history-index.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";
import { SessionV2Directory } from "./session-v2-directory.js";

// Synthetic Sessions in a private temporary directory only. Two different
// Sessions share one id, run id, project and root, and trade places on disk.
const sessionId = "same-name";
const runId = "same-run";
const projectId = "project-a";
const rootId = "root-a";
const MISMATCH = "Session output does not belong to the verified registration";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function fixture(options?: SessionHistoryOptions) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codeshell-history-registration-")));
  const sessions = join(dir, "sessions");
  const cwd = join(dir, "workspace");
  const v2 = join(dir, "v2");
  mkdirSync(sessions);
  mkdirSync(cwd);
  const directory = new SessionV2Directory(v2, sessions);
  const index = new SessionHistoryIndex(v2, sessions, options);
  cleanups.push(() => {
    index.close();
    directory.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scope = { hostId: directory.hostId, projectId, sessionId };
  const live = join(sessions, sessionId);
  let turns = 0;

  /** A valid Session through the real manager that has not published any output yet. */
  function quiet(id = sessionId) {
    const manager = new SessionManager(sessions);
    const created = manager.create(cwd, "fixture-model", "fixture", id);
    manager.saveStateOrUpdateFields(created.state, { project: { projectId, mainRootId: rootId } });
    /** Its first output through the real writer: one finished turn. */
    const publish = (body: string) => {
      manager.startSessionRun(manager.readSessionState(id)!, runId);
      const journal = new SessionOutputJournal(sessions, id, runId);
      const say = (text: string) => {
        const messageId = `message-${turns}`;
        for (const event of [
          { type: "stream_request_start", turnNumber: turns++, messageId, runId },
          { type: "text_delta", text, runId },
          { type: "assistant_message", messageId, message: { role: "assistant", content: text } },
          { type: "turn_complete", reason: "completed", text, runId },
        ])
          journal.append({ ...event, runId } as unknown as StreamEvent);
      };
      journal.append({ type: "session_started", sessionId: id, promptTokens: 0, runId } as never);
      say(body);
      return say;
    };
    return { createdAt: created.state.startedAt, publish };
  }

  /** A whole Session through the real manager and writer, with one finished turn. */
  function create(body: string, id = sessionId) {
    const made = quiet(id);
    return { createdAt: made.createdAt, say: made.publish(body) };
  }

  /** The registration identity another Host directory verifies for what is on disk now. */
  function registeredElsewhere(createdAt: number) {
    const other = new SessionV2Directory(join(dir, `v2-other-${cleanups.length}`), sessions);
    cleanups.push(() => other.close());
    if (!other.register({ sessionId, projectId, createdAt })) throw new Error("not registered");
    return other.historyIdentity({ hostId: other.hostId, projectId, sessionId }, [rootId], cwd)!;
  }

  /** What the journal on disk verifies as, read without any index. */
  function source(id = sessionId) {
    let events = 0;
    const read = readPublishedOutputStream(sessions, id, {}, () => void events++);
    if (read.status !== "ok") throw new Error(`source ${read.status}`);
    return { events, coverageIdentity: read.coverageIdentity, watermark: read.next.sequence };
  }

  /** Every row the index holds for the id, through a separate read-only connection. */
  function rows() {
    const db = sqliteDriver()!(join(v2, SESSION_HISTORY_FILE), true);
    try {
      return Object.fromEntries(
        ["turns", "items", "removed_items", "projection_state"].map((table) => [
          table,
          db.all(`SELECT * FROM ${table} WHERE sessionId = ? ORDER BY rowid`, [sessionId]),
        ]),
      );
    } finally {
      db.close();
    }
  }

  return {
    dir,
    cwd,
    sessions,
    directory,
    index,
    scope,
    create,
    quiet,
    registeredElsewhere,
    source,
    rows,
    identity: (roots: readonly string[] = [rootId], at: string | undefined = cwd) =>
      directory.historyIdentity(scope, roots, at),
    register: (createdAt: number) => directory.register({ sessionId, projectId, createdAt }),
    park: (name: string) => renameSync(live, join(dir, name)),
    restore: (name: string) => renameSync(join(dir, name), live),
  };
}

function refused(result: unknown, ...secrets: string[]) {
  expect(result).toEqual({ status: "unavailable", sessionId, reason: MISMATCH });
  for (const secret of secrets) expect(JSON.stringify(result)).not.toContain(secret);
}

test("historyIdentity returns only the verified registration's coverage identity", () => {
  const f = fixture();
  const a = f.create("body of A");
  // Not registered yet: nothing to return, and asking registers nothing.
  expect(f.identity()).toBeNull();
  expect(f.directory.registeredProject(sessionId)).toBeUndefined();
  expect(f.register(a.createdAt)).toBe(true);

  const identity = f.identity();
  expect(identity).toBe(f.source().coverageIdentity);
  expect(identity).toMatch(/^[a-f0-9]{64}$/);
  expect(f.directory.historyIdentity(f.scope, ["other-root", rootId])).toBe(identity);
  expect(f.directory.canRead(f.scope, [rootId], f.cwd)).toBe(true);

  // Wrong Host, project, root or working directory; no root grant at all.
  expect(f.directory.historyIdentity({ ...f.scope, hostId: "other-host" }, [rootId])).toBeNull();
  expect(f.directory.historyIdentity({ ...f.scope, projectId: "other" }, [rootId])).toBeNull();
  expect(f.identity(["other-root"])).toBeNull();
  expect(f.identity([])).toBeNull();
  expect(f.directory.historyIdentity(f.scope, undefined as never)).toBeNull();
  expect(f.directory.historyIdentity(f.scope, undefined as never, f.cwd)).toBeNull();
  expect(f.identity([rootId], f.dir)).toBeNull();
  expect(f.identity([rootId], join(f.dir, "missing"))).toBeNull();
  expect(f.directory.canRead(f.scope, [], f.cwd)).toBe(false);
  expect(f.directory.canRead(f.scope, [rootId], f.dir)).toBe(false);
  expect(f.directory.canRead({ ...f.scope, hostId: "other-host" }, [rootId], f.cwd)).toBe(false);

  // A Session that could be recovered or registered is not registered by a read.
  const other = f.create("unregistered body", "recoverable");
  const manager = new SessionManager(f.sessions);
  manager.saveStateOrUpdateFields(manager.readSessionState("recoverable")!, {
    sessionV2CreatedAt: other.createdAt,
  });
  const recoverable = { ...f.scope, sessionId: "recoverable" };
  expect(f.directory.historyIdentity(recoverable, [rootId], f.cwd)).toBeNull();
  expect(f.directory.registeredProject("recoverable")).toBeUndefined();

  // A pending first-input draft is owned by v2 but is not a registration.
  const draft = { ...f.scope, sessionId: "draft-only" };
  const root = { rootId, identity: "mount-a" };
  const reserved = f.directory.inputReservation(
    { ...draft, operationId: "op", inputId: "input" },
    [rootId],
    "mobile:device-a",
    "digest",
    true,
    root,
    [root],
  );
  expect(reserved?.kind).toBe("reserved");
  expect(f.directory.ownsSession("draft-only")).toBe(true);
  expect(f.directory.historyIdentity(draft, [rootId])).toBeNull();
  expect(f.directory.historyIdentity(draft, [rootId], f.cwd)).toBeNull();
  expect(f.directory.registeredProject("draft-only")).toBeUndefined();
  expect(f.identity()).toBe(identity);
});

test("a cold index is not built from another Session standing in for the registered one", () => {
  const f = fixture();
  const a = f.create("body of A");
  expect(f.register(a.createdAt)).toBe(true);
  const identityA = f.identity()!;
  expect(f.directory.canRead(f.scope, [rootId], f.cwd)).toBe(true);

  f.park("parked-a");
  f.create("body of B");
  const identityB = f.source().coverageIdentity;
  expect(identityB).not.toBe(identityA);
  // The registration is void while B stands in A's place.
  expect(f.identity()).toBeNull();
  expect(f.directory.canRead(f.scope, [rootId], f.cwd)).toBe(false);

  const empty = f.rows();
  expect(empty.projection_state).toEqual([]);
  refused(f.index.project(sessionId, identityA), identityA, identityB, f.dir, "body of");
  expect(f.rows()).toEqual(empty);

  f.park("parked-b");
  f.restore("parked-a");
  // Checking the registration before and after would both pass.
  expect(f.identity()).toBe(identityA);
  expect(f.directory.canRead(f.scope, [rootId], f.cwd)).toBe(true);
  const projection = f.index.project(sessionId, identityA);
  expect(projection).toMatchObject({ status: "ok", rebuilt: true, events: f.source().events });
  expect(JSON.stringify(f.rows().items)).toContain("body of A");
  refused(f.index.project(sessionId, identityB), identityA, identityB, f.dir, "body of");
});

for (const options of [undefined, { batchEvents: 1 }] as const) {
  const mode = options ? "one event per batch" : "default batches";
  test(`a warm index keeps A's rows and never answers for B under A's identity (${mode})`, () => {
    const f = fixture(options);
    const a = f.create("body of A");
    expect(f.register(a.createdAt)).toBe(true);
    const identityA = f.identity()!;
    const first = f.index.project(sessionId, identityA);
    if (first.status !== "ok") throw new Error(`Expected A to project: ${first.reason}`);
    expect(first).toMatchObject({ rebuilt: true, watermark: f.source().watermark });
    const rowsOfA = f.rows();
    expect(JSON.stringify(rowsOfA.items)).toContain("body of A");

    f.park("parked-a");
    const b = f.create("body of B");
    const identityB = f.source().coverageIdentity;
    expect(f.identity()).toBeNull();
    // Stopped before A's valid rows are dropped or an archive rebuild starts.
    refused(f.index.project(sessionId, identityA), identityA, identityB, f.dir, "body of");
    expect(f.rows()).toEqual(rowsOfA);
    refused(f.index.project(sessionId, identityA), identityA, identityB, f.dir, "body of");
    expect(f.rows()).toEqual(rowsOfA);

    // The internal continuation (no identity) is unchanged: it projects what is on disk.
    const second = f.index.project(sessionId);
    if (second.status !== "ok") throw new Error(`Expected B to project: ${second.reason}`);
    expect(second.rebuilt).toBe(true);
    expect(second.incarnation).not.toBe(first.incarnation);
    const rowsOfB = f.rows();
    expect(JSON.stringify(rowsOfB.items)).toContain("body of B");
    expect(JSON.stringify(rowsOfB.items)).not.toContain("body of A");
    // B's rows exist and are current, and A's identity still cannot read them.
    refused(f.index.project(sessionId, identityA), identityA, identityB, f.dir, "body of");
    expect(f.rows()).toEqual(rowsOfB);
    expect(f.index.project(sessionId, identityB)).toMatchObject({ status: "ok", events: 0 });

    // Nor after B grows: the refusal holds on the continuing path too.
    b.say("more of B");
    refused(f.index.project(sessionId, identityA), identityA, identityB, f.dir, "of B");
    const grown = f.index.project(sessionId);
    expect(grown).toMatchObject({
      status: "ok",
      rebuilt: false,
      incarnation: second.incarnation,
      watermark: f.source().watermark,
    });
    expect(JSON.stringify(f.rows().items)).toContain("more of B");

    f.park("parked-b");
    f.restore("parked-a");
    expect(f.identity()).toBe(identityA);
    const back = f.index.project(sessionId, identityA);
    expect(back).toMatchObject({
      status: "ok",
      rebuilt: true,
      incarnation: first.incarnation,
      watermark: first.watermark,
      events: first.events,
    });
    const restored = f.rows();
    expect(restored.items).toEqual(rowsOfA.items);
    expect(restored.turns).toEqual(rowsOfA.turns);
    expect(restored.projection_state).toEqual(rowsOfA.projection_state);
    refused(f.index.project(sessionId, identityB), identityA, identityB, f.dir, "body of");
    expect(f.rows()).toEqual(restored);
  });
}

test("the registered Session keeps projecting incrementally under its identity", () => {
  const f = fixture();
  const a = f.create("body of A");
  expect(f.register(a.createdAt)).toBe(true);
  const identityA = f.identity()!;
  const before = f.source();
  const first = f.index.project(sessionId, identityA);
  expect(first).toMatchObject({ status: "ok", rebuilt: true, events: before.events, batches: 1 });

  a.say("second turn of A");
  a.say("third turn of A");
  const after = f.source();
  expect(after.events).toBeGreaterThan(before.events);
  expect(f.identity()).toBe(identityA);
  const next = f.index.project(sessionId, identityA);
  expect(next).toMatchObject({
    status: "ok",
    rebuilt: false,
    events: after.events - before.events,
    batches: 1,
    watermark: after.watermark,
  });
  if (first.status !== "ok" || next.status !== "ok") throw new Error("Expected projections");
  expect(next.incarnation).toBe(first.incarnation);
  expect(f.index.project(sessionId, identityA)).toMatchObject({ status: "ok", events: 0 });
  expect(f.index.project(sessionId)).toMatchObject({ status: "ok", events: 0, rebuilt: false });
  const items = JSON.stringify(f.rows().items);
  for (const text of ["body of A", "second turn of A", "third turn of A"])
    expect(items).toContain(text);
});

for (const warm of [true, false]) {
  const mode = warm ? "warm index" : "cold index";
  test(`an unpublished Session standing in for A is refused under A's identity (${mode})`, () => {
    const f = fixture();
    const a = f.create("body of A");
    expect(f.register(a.createdAt)).toBe(true);
    const identityA = f.identity()!;
    if (warm) {
      const first = f.index.project(sessionId, identityA);
      expect(first).toMatchObject({ status: "ok", rebuilt: true, events: f.source().events });
      expect(f.rows().items).toHaveLength(1);
      expect(JSON.stringify(f.rows().items)).toContain("body of A");
    }
    const rowsOfA = f.rows();
    expect(rowsOfA.projection_state).toHaveLength(warm ? 1 : 0);

    // B: same name, valid, registered nowhere here, and it never published output.
    f.park("parked-a");
    const b = f.quiet();
    const identityB = f.registeredElsewhere(b.createdAt);
    expect(identityB).toMatch(/^[a-f0-9]{64}$/);
    expect(identityB).not.toBe(identityA);
    expect(f.identity()).toBeNull();
    // Not "empty": nothing of A is dropped, replaced or marked, and no body is returned.
    for (let attempt = 0; attempt < 2; attempt++) {
      refused(f.index.project(sessionId, identityA), identityA, identityB, f.dir, "body of");
      expect(f.rows()).toEqual(rowsOfA);
    }

    // A is back under its still valid registration: nothing has to be read again.
    f.park("parked-b");
    f.restore("parked-a");
    expect(f.identity()).toBe(identityA);
    const back = f.index.project(sessionId, identityA);
    if (warm) {
      expect(back).toMatchObject({ status: "ok", rebuilt: false, events: 0, bytesRead: 0 });
      expect(back).toMatchObject({ batches: 0, archiveBatches: 0 });
      expect(f.rows()).toEqual(rowsOfA);
    } else {
      expect(back).toMatchObject({ status: "ok", rebuilt: true, events: f.source().events });
      expect(JSON.stringify(f.rows().items)).toContain("body of A");
    }
    const kept = f.rows();
    refused(f.index.project(sessionId, identityB), identityA, identityB, f.dir, "body of");
    expect(f.rows()).toEqual(kept);

    // The real B under its own registration identity is an empty Session, as before.
    f.park("parked-a");
    f.restore("parked-b");
    const empty = f.index.project(sessionId, identityB);
    expect(empty).toEqual({ status: "empty", sessionId, reason: expect.any(String) });
    expect(JSON.stringify(empty)).not.toContain("body of");
    const rowsOfB = f.rows();
    expect(rowsOfB).toEqual({ turns: [], items: [], removed_items: [], projection_state: [] });
    // The internal continuation (no identity) is unchanged.
    expect(f.index.project(sessionId)).toEqual(empty);
    refused(f.index.project(sessionId, identityA), identityA, identityB, f.dir, "body of");
    expect(f.rows()).toEqual(rowsOfB);
  });
}

test("a registration made before the first output still admits the Session after it", () => {
  const f = fixture();
  const quiet = f.quiet();
  expect(f.register(quiet.createdAt)).toBe(true);
  const identity = f.identity()!;
  expect(identity).toMatch(/^[a-f0-9]{64}$/);
  const plain = f.index.project(sessionId);
  expect(plain.status).toBe("empty");
  expect(f.index.project(sessionId, identity)).toEqual(plain);
  expect(f.rows().projection_state).toEqual([]);

  const say = quiet.publish("first body");
  expect(f.identity()).toBe(identity);
  expect(f.source().coverageIdentity).toBe(identity);
  const first = f.index.project(sessionId, identity);
  expect(first).toMatchObject({ status: "ok", rebuilt: true, events: f.source().events });
  say("second body");
  expect(f.index.project(sessionId, identity)).toMatchObject({ status: "ok", rebuilt: false });
  const items = JSON.stringify(f.rows().items);
  for (const text of ["first body", "second body"]) expect(items).toContain(text);
  refused(f.index.project(sessionId, "f".repeat(64)), identity, f.dir, "body");
});

test("an unpublished Session is empty only under its own identity; unknown stays unavailable", () => {
  const f = fixture();
  const quiet = f.quiet();
  expect(f.register(quiet.createdAt)).toBe(true);
  const identity = f.identity()!;
  expect(identity).toMatch(/^[a-f0-9]{64}$/);
  const plain = f.index.project(sessionId);
  expect(plain.status).toBe("empty");
  expect(f.index.project(sessionId, identity)).toEqual(plain);
  const none = f.rows();
  refused(f.index.project(sessionId, "f".repeat(64)), identity, f.dir);
  expect(f.rows()).toEqual(none);
  expect(f.index.project("never-created", identity)).toEqual(f.index.project("never-created"));
  expect(f.index.project("never-created").status).toBe("unavailable");
});
