import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome, type StreamEvent } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import type { DirectorySnapshot } from "@cjhyy/code-shell-host/session-v2";
import { sessionFileOperations } from "../../host/composition/session-files.js";
import { startupOperations } from "../../host/composition/startup.js";
import type { BusinessGrant } from "../../host/composition/business-calls.js";
import { historyPorts, hello, result } from "./session-history-ports.fixture.js";

const { fixture, cleanup, connect, storage } = historyPorts();
const open = "session-v2/sessions/open";
const items = "session-v2/items/list";
const list = "session-v2/sessions/list";
const subscribe = "session-v2/sessions/subscribeDirectory";

function grant(): BusinessGrant {
  return {
    requestId: randomUUID(),
    permit: new Int32Array(new SharedArrayBuffer(4)),
    signal: new AbortController().signal,
    assertCurrent() {},
  };
}

/** Rows a Quick Chat may leave in either Host database. */
function hostRows(sessionId: string) {
  const dir = join(codeShellHome(), "session-v2");
  const count = (file: string, tables: string[]) => {
    const db = sqliteDriver()!(join(dir, file), true);
    try {
      return tables.reduce(
        (sum, table) =>
          sum +
          db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE sessionId=?`, [
            sessionId,
          ])!.n,
        0,
      );
    } finally {
      db.close();
    }
  };
  return {
    directory: count("directory.sqlite", [
      "registered_sessions",
      "session_sources",
      "session_settings",
      "session_creation_receipts",
    ]),
    history: count("history-2.sqlite", ["items", "turns", "projection_state"]),
  };
}

async function quickChats() {
  const f = await fixture();
  const { db } = storage();
  const sessions = f.manager.getStorageDir();
  const project = { projectId: f.scope.projectId, mainRootId: f.rootId };
  const write = (sessionId: string, runId: string, text: string) => {
    const state = f.manager.resume(sessionId).state;
    f.manager.startSessionRun(state, runId);
    const journal = new SessionOutputJournal(sessions, sessionId, runId);
    const events: StreamEvent[] = [
      { type: "session_started", sessionId, promptTokens: 0 },
      { type: "session_user_message", sessionId, clientMessageId: "ask-" + runId, text: "问" },
      { type: "text_delta", text },
      { type: "turn_complete", reason: "completed", text },
    ];
    for (const event of events) journal.append({ ...event, runId });
  };
  const commit = async (sessionId: string) => {
    const state = f.manager.readSessionState(sessionId)!;
    const proof = state.sessionV2Creation!;
    return db.request<string>("session-v2/commitCreation", {
      sessionId,
      projectId: project.projectId,
      createdAt: state.startedAt,
      proofId: proof.id,
      incarnation: proof.coverage,
      cwd: state.cwd,
      rootId: project.mainRootId,
      source: { origin: "desktop", runtime: "native" },
    });
  };

  // A blank quick chat: the first run creates it with a creation proof.
  const blank = "qchat-blank-" + randomUUID();
  const forked = "qchat-fork-" + randomUUID();
  for (const id of [blank, forked])
    cleanup.push(() => rmSync(join(sessions, id), { recursive: true, force: true }));
  f.manager.create(f.main, "fixture", "fixture", blank, null, undefined, "work", false, undefined, {
    project,
    capture: true,
    proof: { id: "proof-" + blank, origin: "desktop", runtime: "native" },
  });
  expect(await commit(blank)).toBe("created");
  write(blank, "b1", "空白快聊的回答");

  // A side fork: agent/forkSession writes the proof, Main commits it.
  f.turn("p1", "原会话的回答");
  f.manager.fork(f.address.sessionId, {
    targetSessionId: forked,
    snapshotMode: "completed",
    ephemeral: true,
    creationProofId: "proof-" + forked,
  });
  expect(await commit(forked)).toBe("created");
  write(forked, "f1", "分叉快聊的回答");
  return { f, db, blank, forked };
}

test("blank and forked quick chats are readable through Host v3 but never listed", async () => {
  const { f, blank, forked } = await quickChats();
  const { server, desktop, methods } = f.endpoints(f.adapter, true, true);
  const snapshot = methods.desktopSnapshot!;
  const snapshots: DirectorySnapshot[] = [];
  methods.desktopSnapshot = async (ctx, id) => {
    const value = await snapshot(ctx, id);
    snapshots.push(value);
    return value;
  };
  result(await desktop("initialize", hello));
  for (const [sessionId, runId, text] of [
    [blank, "b1", "空白快聊的回答"],
    [forked, "f1", "分叉快聊的回答"],
  ] as const) {
    const address = { hostId: f.address.hostId, sessionId };
    const page = sessionV3[open].result.parse(result(await desktop(open, address)));
    expect(page.session).toMatchObject({ sessionId, projectId: f.scope.projectId });
    expect(page.turns.map((turn) => turn.turnId)).toContain(runId);
    // Like Codex /side: the parent's history stays in the child's model context
    // only; the side chat shows its own turns.
    expect(page.turns.map((turn) => turn.turnId)).not.toContain("p1");
    const turnItems = sessionV3[items].result.parse(
      result(await desktop(items, { ...address, turnId: runId })),
    );
    expect(JSON.stringify(turnItems.data)).toContain(text);
  }

  const { hostId, projectId } = f.scope;
  const listed = (reply: unknown) =>
    (reply as { sessions: { sessionId: string }[] }).sessions.map((row) => row.sessionId);
  expect(listed(result(await desktop(list, { hostId, projectId })))).toEqual([f.address.sessionId]);
  const legacy = connect(server, 2);
  result(await legacy("initialize", { sessionVersions: [2] }));
  expect(listed(result(await legacy(list, { hostId, projectId })))).toEqual([f.address.sessionId]);
  result(await desktop(subscribe, { hostId, projectId }));
  expect(snapshots.length).toBeGreaterThan(0);
  for (const value of snapshots)
    expect(value.sessions.map((row) => row.sessionId)).toEqual([f.address.sessionId]);
});

test("closing a quick chat removes its directory, output journal and every Host row", async () => {
  const { f, db, blank, forked } = await quickChats();
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  // Project both chats so their history rows exist before the delete.
  for (const sessionId of [blank, forked])
    result(await desktop(open, { hostId: f.address.hostId, sessionId }));
  expect(hostRows(blank).directory).toBeGreaterThan(0);
  expect(hostRows(blank).history).toBeGreaterThan(0);
  const sessions = f.manager.getStorageDir();
  expect(existsSync(join(sessions, blank, "output-journal.jsonl"))).toBe(true);

  const operations = sessionFileOperations(
    Promise.resolve(db),
    async () => {},
    async () => {},
  );
  await operations["sessions/deleteFiles"]({ sessionId: blank }, grant());
  expect(existsSync(join(sessions, blank))).toBe(false);
  expect(hostRows(blank)).toEqual({ directory: 0, history: 0 });
  expect(await db.request("session-v2/registeredProject", blank)).toEqual({ projectId: null });
  // The other chat and the ordinary Session are untouched.
  expect(hostRows(forked).directory).toBeGreaterThan(0);
  expect(await db.request("session-v2/registeredProject", f.address.sessionId)).toEqual({
    projectId: f.scope.projectId,
  });

  // An ordinary Session keeps its Host rows on delete (TODO B-41).
  await operations["sessions/deleteFiles"]({ sessionId: f.address.sessionId }, grant());
  expect(hostRows(f.address.sessionId).directory).toBeGreaterThan(0);
});

test("the startup sweep removes leftover quick chats with their Host rows", async () => {
  const { f, db, blank, forked } = await quickChats();
  const { desktop } = f.endpoints(f.adapter, true, true);
  result(await desktop("initialize", hello));
  result(await desktop(open, { hostId: f.address.hostId, sessionId: forked }));
  const sessions = f.manager.getStorageDir();
  const removed = await startupOperations(Promise.resolve(db))["startup/quickChats"]({}, grant());
  expect(removed).toEqual(expect.arrayContaining([blank, forked]));
  for (const sessionId of [blank, forked]) {
    expect(existsSync(join(sessions, sessionId))).toBe(false);
    expect(hostRows(sessionId)).toEqual({ directory: 0, history: 0 });
  }
  expect(existsSync(join(sessions, f.address.sessionId))).toBe(true);
  expect(hostRows(f.address.sessionId).directory).toBeGreaterThan(0);
});
