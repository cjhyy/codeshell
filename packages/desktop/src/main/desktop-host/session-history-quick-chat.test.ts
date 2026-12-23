import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome, estimateTokens, type StreamEvent } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { QuickChatService, quickChatSnapshots, type DirectorySnapshot } from "@cjhyy/code-shell-host/session-v2";
import { quickChatStorage } from "../../host/composition/quick-chat-storage.js";
import { SessionCreation } from "./session-creation.js";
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
      "quick_chat_links",
      "session_inputs",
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
  const peer = connect(server, 2);
  result(await peer("initialize", hello));
  expect(listed(result(await peer(list, { hostId, projectId })))).toEqual([f.address.sessionId]);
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

  // Ordinary deletion also clears its own rows and preserves unrelated views.
  await operations["sessions/deleteFiles"]({ sessionId: f.address.sessionId }, grant());
  expect(hostRows(f.address.sessionId)).toEqual({ directory: 0, history: 0 });
  expect(hostRows(forked).directory).toBeGreaterThan(0);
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

async function ownedQuickChat() {
  const f = await fixture();
  const { db } = storage();
  const owner = Promise.resolve(db);
  const store = quickChatStorage(owner);
  const creation = new SessionCreation(
    (input) => db.request("session-v2/commitCreation", input),
    f.manager,
  );
  const files = sessionFileOperations(owner, async () => {});
  const sessions = f.manager.getStorageDir();
  const create = quickChatSnapshots(
    new URL("./quick-chat-snapshot-worker.ts", import.meta.url),
    sessions,
    creation,
  );
  const service = new QuickChatService(store, {
    supports: () => true,
    async create(access, child) {
      const { sessionId } = child;
      cleanup.push(() => rmSync(join(sessions, sessionId), { recursive: true, force: true }));
      await create(access, child);
    },
    async stop(sessionId) {
      expect(sessionId).not.toBe(f.scope.sessionId);
    },
    async dispose(sessionId) {
      await files["sessions/deleteFiles"]({ sessionId }, grant());
    },
  });
  return { f, db, service, sessions };
}

async function openDraftChild() {
  const { f, db, service, sessions } = await ownedQuickChat();
  const root = { rootId: f.rootId, cwd: f.main, identity: "fixture" };
  const scope = { ...f.scope, sessionId: "s-test-" + randomUUID() };
  const draftId = await db.request<string>("session-v2/prepareDesktopDraft", [scope, root]);
  if (!draftId) throw Error("Expected a draft proof");
  const client = {
    ...scope,
    ...root,
    draftId,
    principal: "desktop",
    connection: new AbortController().signal,
  };
  const view = await service.open(client);
  if (view.kind !== "open") throw Error("Expected native draft view");
  return { f, db, service, sessions, root, scope, client, view };
}

test("startup completes a sealed draft discard interrupted before child cleanup", async () => {
  const { db, sessions, root, scope, client, view } = await openDraftChild();
  const proof = { ...scope, draftId: client.draftId };
  expect(await db.request("session-v2/discardDesktopDraft", [proof, root, "begin"])).toBe(true);
  const prepare = () => db.request<string | null>("session-v2/prepareDesktopDraft", [scope, root]);
  expect(await prepare()).toBeNull();
  expect(existsSync(join(sessions, view.sessionId))).toBe(true);
  const removed = await startupOperations(Promise.resolve(db))["startup/quickChats"]({}, grant());
  expect(removed).toContain(view.sessionId);
  expect(existsSync(join(sessions, view.sessionId))).toBe(false);
  expect(hostRows(view.sessionId)).toEqual({ directory: 0, history: 0 });
  const next = await prepare();
  expect(next).toBeTruthy();
  expect(next).not.toBe(client.draftId);
  expect(await db.request("session-v2/discardDesktopDraft", [proof, root, "finish"])).toBe(false);
  expect(await prepare()).toBe(next);
});

test("a reserved draft opens an empty hidden child without materializing the parent", async () => {
  const { f, service, sessions, scope, client, view } = await openDraftChild();
  expect(f.manager.readSessionState(view.sessionId)).toMatchObject({
    ephemeral: true,
    kind: "work",
    turnCount: 0,
    parentSessionId: null,
    project: { projectId: f.scope.projectId, mainRootId: f.rootId },
    sessionV2Creation: { origin: "desktop", runtime: "native" },
  });
  expect(f.manager.readSessionState(view.sessionId)?.forkedFrom).toBeUndefined();
  expect(existsSync(join(sessions, scope.sessionId))).toBe(false);
  await service.close(client, view);
  expect(hostRows(view.sessionId)).toEqual({ directory: 0, history: 0 });
});

test("explicit draft discard removes a shared child only after validating the original proof", async () => {
  const { f, db, service, sessions } = await ownedQuickChat();
  const unexpected = async (): Promise<never> => { throw Error("unexpected dispatch"); };
  const { server, desktop } = f.endpoints({
    ...f.adapter,
    prepareDesktopDraft: (...args) => db.request("session-v2/prepareDesktopDraft", args),
    discardDesktopDraft: (...args) => db.request("session-v2/discardDesktopDraft", args),
    stageDraftSettings: unexpected,
    quickChat: { service, dispatch: unexpected, stop: unexpected },
  }, true, true, unexpected);
  const other = connect(server, 2);
  for (const port of [desktop, other]) result(await port("initialize", hello));
  const scope = { ...f.scope, sessionId: "s-test-" + randomUUID() };
  const prepare = "session-v2/sessions/prepareDraft";
  const discard = "session-v2/sessions/discardDraft";
  const side = "session-v2/sessions/openQuickChat";
  const grant = sessionV3[prepare].result.parse(result(await desktop(prepare, scope)));
  const view = sessionV3[side].result.parse(result(await desktop(side, grant)));
  if (view.kind !== "open") throw Error("missing view");
  const child = { hostId: scope.hostId, sessionId: view.childSessionId };
  expect(await desktop(discard, { ...grant, draftId: "forged" }))
    .toMatchObject({ error: { code: -32025 } });
  expect(result(await other(side, grant))).toMatchObject({ childSessionId: child.sessionId });
  expect(existsSync(join(sessions, child.sessionId))).toBe(true);
  expect(result(await desktop(discard, grant))).toEqual({ discarded: true });
  expect(existsSync(join(sessions, child.sessionId))).toBe(false);
  expect(hostRows(child.sessionId)).toEqual({ directory: 0, history: 0 });
  expect(await other(open, child)).toHaveProperty("error");
  expect(await other(side, grant)).toHaveProperty("error");
  expect(result(await desktop(prepare, scope))).not.toMatchObject(grant);
});

test("failed snapshot creation leaves no blank view and permits a later verified fork", async () => {
  const { f, service, sessions } = await ownedQuickChat();
  const { state, transcript } = f.manager.resume(f.scope.sessionId);
  const client = {
    ...f.scope, rootId: f.rootId, cwd: f.main, identity: "fixture",
    principal: "desktop", connection: new AbortController().signal,
  };
  transcript.appendMessage("user", "question");
  Object.assign(state, { status: "completed", completedSnapshotVersion: 1 });
  expect(f.manager.saveState(state)).toBe(true);
  const failure = await service.open(client).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toMatch(/completed snapshot/i);
  transcript.appendMessage("assistant", "verified answer");
  state.completedThroughEventId = transcript.appendTurnBoundary().id;
  expect(f.manager.saveState(state)).toBe(true);
  const view = await service.open(client);
  if (view.kind !== "open") throw Error("Expected a verified snapshot");
  expect(f.manager.resume(view.sessionId).transcript.toMessages().map((m) => m.content))
    .toEqual(["question", "verified answer"]);
  await service.close(client, view);
  expect(existsSync(join(sessions, view.sessionId))).toBe(false);
});

test("a long completed prefix is inherited once and excludes a running turn", async () => {
  const { f, service, sessions } = await ownedQuickChat();
  const { state, transcript } = f.manager.resume(f.scope.sessionId);
  const client = {
    ...f.scope, rootId: f.rootId, cwd: f.main, identity: "fixture",
    principal: "desktop", connection: new AbortController().signal,
  };
  const turns = 64;
  const answer = "会话历史记录。".repeat(384);
  for (let i = 0; i < turns; i++) {
    transcript.appendMessage("user", "question-" + i);
    transcript.appendMessage("assistant", answer + i);
    state.completedThroughEventId = transcript.appendTurnBoundary().id;
  }
  state.completedSnapshotVersion = 1;
  expect(f.manager.saveState(state)).toBe(true);
  const messages = transcript.toMessages();
  transcript.appendMessage("user", "still running");
  const file = (id: string) => join(sessions, id, "transcript.jsonl");
  const before = readFileSync(file(state.sessionId));
  const started = performance.now();
  const view = await service.open(client);
  const elapsedMs = Math.round(performance.now() - started);
  if (view.kind !== "open") throw Error("Expected a snapshot");
  const other = { ...client, connection: new AbortController().signal };
  const another = await service.open(other);
  if (another.kind !== "open") throw Error("Expected a shared snapshot");
  expect(another.sessionId).toBe(view.sessionId);
  const child = f.manager.resume(view.sessionId);
  expect(child.state.forkedFrom?.throughEventId).toBe(state.completedThroughEventId);
  const inherited = child.transcript.toMessages();
  expect(inherited).toHaveLength(2 * turns);
  expect(inherited.map((m) => m.content)).toEqual(messages.map((m) => m.content));
  expect(readFileSync(file(state.sessionId)).equals(before)).toBe(true);
  console.log("Quick Chat snapshot", JSON.stringify({
    parentBytes: before.length, childBytes: statSync(file(view.sessionId)).size,
    elapsedMs, estimatedTokens: estimateTokens(inherited),
  }));
  await service.close(client, view);
  expect(existsSync(file(view.sessionId))).toBe(true);
  await service.close(other, another);
  expect(existsSync(file(view.sessionId))).toBe(false);
});

test("the storage worker admits only a live parent grant and purges child receipts on last close", async () => {
  const { f, db, service, sessions } = await ownedQuickChat();
  const root = { rootId: f.rootId, cwd: f.main, identity: "fixture" };
  const desktop = {
    ...f.scope,
    ...root,
    principal: "desktop",
    connection: new AbortController().signal,
  };
  const phone = { ...desktop, principal: "mobile:a", connection: new AbortController().signal };
  const [a, b] = await Promise.all([service.open(desktop), service.open(phone)]);
  if (a.kind !== "open" || b.kind !== "open") throw Error("expected shared view");
  expect(a.ref).toBe(b.ref);
  const sessionId = a.sessionId;
  const key = { ...f.scope, sessionId, inputId: "question", operationId: "op" };
  const scope = [key, [root.rootId], f.main];
  expect(await db.request("session-v2/historyIdentity", scope)).toBeNull();
  const receipt = await service.withView(phone, b, "submit", async ({ target, grant }) => {
    expect(await db.request("session-v2/historyIdentity", [...scope, grant])).toBe(
      target.incarnation,
    );
    return db.request("session-v2/inputReservation", [
      key,
      [root.rootId],
      phone.principal,
      "digest",
      true,
      undefined,
      [root],
      undefined,
      grant,
    ]);
  });
  expect(receipt).toMatchObject({ kind: "reserved" });
  await service.close(desktop, a);
  expect(hostRows(sessionId).directory).toBeGreaterThan(0);
  await service.close(phone, b);
  expect(hostRows(sessionId)).toEqual({ directory: 0, history: 0 });
  expect(existsSync(join(sessions, sessionId))).toBe(false);
  expect(existsSync(join(sessions, f.address.sessionId))).toBe(true);
});

test("the v3 port resolves its own view for history, receipt and exact stop, never another port's", async () => {
  const { f, db, service, sessions } = await ownedQuickChat();
  const dispatched: string[] = [];
  const stops: string[] = [];
  const { desktop, server } = f.endpoints(
    {
      ...f.adapter,
      inputReservation: (...args) => db.request("session-v2/inputReservation", args),
      inputEvidence: (key, token) => db.request("session-v2/inputEvidence", { ...key, token }),
      rejectInput: (...args) => db.request("session-v2/rejectInput", args),
      quickChat: {
        service,
        async dispatch(context, operation, params) {
          context.assertCurrent();
          const id = operation.target.sessionId;
          expect(operation.grant.access.sessionId).toBe(f.scope.sessionId);
          expect(params.sessionId).toBe(id);
          expect(params).not.toHaveProperty("target");
          dispatched.push(id);
          context.progress!.handedOff();
          appendFileSync(
            join(sessions, id, "transcript.jsonl"),
            JSON.stringify({
              id: "physical",
              type: "message",
              timestamp: Date.now(),
              data: {
                role: "user",
                content: "hi",
                clientMessageId: params.clientMessageId,
                sessionInputToken: params.sessionInputToken,
              },
            }) + "\n",
          );
          context.progress!.accepted();
          return {};
        },
        async stop(ctx, id, expected) {
          ctx.assertCurrent();
          stops.push(id);
          return { stopped: expected === "physical" };
        },
      },
    },
    true,
    true,
    async () => {
      throw Error("ordinary route must not run");
    },
  );
  const peer = connect(server, 2);
  for (const port of [desktop, peer]) result(await port("initialize", hello));
  const method = "session-v2/sessions/openQuickChat";
  const close = "session-v2/sessions/closeQuickChat";
  const stop = "session-v2/sessions/stop";
  const submit = "session-v2/sessions/submitInput";
  const lookup = "session-v2/sessions/getInputReceipt";
  const parse = (reply: Parameters<typeof result>[0]) => {
    const view = sessionV3[method].result.parse(result(reply));
    if (view.kind !== "open") throw Error("missing view");
    return view;
  };
  const a = parse(await desktop(method, f.scope));
  const { childSessionId: sessionId, ref } = a;
  const scope = { ...f.scope, sessionId };
  const address = { hostId: f.address.hostId, sessionId };
  const key = { ...scope, inputId: "input", operationId: "op" };
  const target = { kind: "quickChat", ref };
  const send = { ...key, channel: "session", input: { text: "hi", target } };
  const cancel = { ...scope, expectedRunId: "physical", target };
  for (const [call, args] of [
    [open, address],
    [submit, send],
    [stop, cancel],
    [lookup, key],
  ] as const)
    expect(await peer(call, args)).toHaveProperty("error");
  expect(
    await desktop(submit, { ...send, channel: "native", input: { task: "bypass" } }),
  ).toHaveProperty("error");
  expect(
    await desktop(submit, { ...send, input: { text: "hi", target: { ...target, ref: "bad" } } }),
  ).toHaveProperty("error");
  expect(dispatched).toEqual([]);
  expect(stops).toEqual([]);
  const b = parse(await peer(method, f.scope));
  expect(b.childSessionId).toBe(sessionId);
  expect(result(await desktop(open, address))).toMatchObject({ session: scope });
  for (const port of [desktop, peer])
    expect(result(await port(submit, send))).toMatchObject({
      receipt: { status: "accepted", turnId: "physical" },
    });
  expect(dispatched).toEqual([sessionId]);
  expect(result(await peer(lookup, key))).toMatchObject({ status: "accepted", turnId: "physical" });
  expect(result(await desktop(stop, cancel))).toEqual({ stopped: true });
  expect(stops).toEqual([sessionId]);
  result(await desktop(close, { ...f.scope, ref, viewId: a.viewId }));
  expect(await desktop(lookup, key)).toHaveProperty("error");
  expect(result(await peer(open, address))).toMatchObject({ session: scope });
  result(await peer(close, { ...f.scope, ref, viewId: b.viewId }));
  expect(await peer(method, { ...f.scope, ref })).toMatchObject({ error: { code: -32010 } });
  expect(hostRows(sessionId)).toEqual({ directory: 0, history: 0 });
});
