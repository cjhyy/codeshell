import { createNativeQuickChatSnapshot } from "./native-quick-chat.js";
import { QuickChatService } from "./session-quick-chat-service.js";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionV2Directory } from "./session-v2-directory.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function fixture(draft = false) {
  const cwd = mkdtempSync(join(tmpdir(), "session-quick-"));
  const sessions = join(cwd, "sessions");
  const directory = new SessionV2Directory(join(cwd, "v2"), sessions);
  cleanup.push(() => {
    directory.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const manager = new SessionManager(sessions);
  const sessionId = "s-1-" + randomUUID();
  const projectId = "p";
  const rootId = "root";
  const root = { rootId, cwd, identity: "mount" };
  const project = { projectId, mainRootId: rootId };
  const address = { hostId: directory.hostId, sessionId, projectId };
  const source = { origin: "desktop", runtime: "native" } as const;
  const draftId = draft ? directory.prepareDesktopDraft(address, root)! : undefined;
  const access = { ...address, ...root, principal: "desktop", draftId };
  const create = (id: string, proofId: string, ephemeral: boolean) =>
    manager.create(cwd, "model", "provider", id, null, "desktop", "work", ephemeral, undefined, {
      project,
      capture: true,
      proof: { ...source, id: proofId },
    });
  const commit = (id: string) => {
    const state = manager.readSessionState(id)!;
    const proof = state.sessionV2Creation!;
    expect(
      directory.commitCreation({
        sessionId: id,
        projectId,
        createdAt: state.startedAt,
        proofId: proof.id,
        incarnation: proof.coverage,
        cwd,
        rootId,
        source,
      }),
    ).toBe("created");
  };
  let cursor: string | undefined;
  if (!draft) {
    const parent = create(sessionId, randomUUID(), false);
    parent.transcript.appendMessage("user", "question");
    parent.transcript.appendMessage("assistant", "answer");
    cursor = parent.transcript.appendTurnBoundary().id;
    parent.state.completedThroughEventId = cursor;
    manager.saveState(parent.state);
    commit(sessionId);
  }
  const chats = directory.quickChats;
  const begin = () => {
    const parent = chats.inspect(access)!;
    const opened = chats.begin(access, parent.incarnation);
    if (opened?.kind !== "create") throw Error("No creation right");
    return opened;
  };
  const materialize = (child: { sessionId: string; proofId: string }, blank = draft) => {
    if (blank) create(child.sessionId, child.proofId, true);
    else
      manager.fork(sessionId, {
        targetSessionId: child.sessionId,
        snapshotMode: "completed",
        ephemeral: true,
        creationProofId: child.proofId,
      });
    commit(child.sessionId);
  };
  return {
    cwd,
    manager,
    sessions,
    directory,
    chats,
    access,
    begin,
    materialize,
    commit,
    create,
    cursor,
    root,
    source,
    address,
  };
}

test.skipIf(process.platform !== "darwin")("Quick Chat can open after renumbering the original volume only", () => {
  const { access, manager, chats, begin } = fixture();
  const state = manager.readSessionState(access.sessionId)!;
  const proof = state.sessionV2Creation!;
  const parts = JSON.parse(proof.mount) as string[];
  parts[1] = String(Number(parts[1]) + 1);
  proof.mount = JSON.stringify(parts);
  manager.saveState(state);
  const opened = begin();
  expect(opened.kind).toBe("create");
  chats.retire(opened.ref);
  parts[0] = parts[0] + "-moved";
  proof.mount = JSON.stringify(parts);
  manager.saveState(state);
  expect(chats.inspect(access)).toBeNull();
});

test("a running parent and its side conversation append to separate transcripts", () => {
  const { manager, access, sessions, begin, chats } = fixture();
  const parent = manager.resume(access.sessionId);
  manager.startSessionRun(parent.state, "main-active");
  parent.transcript.appendMessage("user", "main in progress");
  const child = begin();
  createNativeQuickChatSnapshot({ sessionsRoot: sessions, access, ...child });
  expect(chats.publish(access, child.ref)).toBeNull();
  const side = manager.resume(child.sessionId);
  side.transcript.appendMessage("assistant", "private answer");
  parent.transcript.appendMessage("assistant", "later reply");
  const events = JSON.stringify(manager.resume(child.sessionId).transcript.getEvents());
  expect(events).toContain("question");
  expect(events).not.toContain("main in progress");
  expect(events).not.toContain("later reply");
  expect(manager.readSessionState(access.sessionId)?.runId).toBe("main-active");
  expect(JSON.stringify(manager.resume(access.sessionId).transcript.getEvents())).not.toContain(
    "private answer",
  );
});

test("the native writer copies just the last completed boundary and refuses a changed parent", () => {
  const { sessions, manager, access, chats, begin, cursor } = fixture();
  const child = begin();
  const source = manager.resume(access.sessionId);
  source.transcript.appendMessage("user", "unfinished tail");
  const snapshot = { sessionsRoot: sessions, access, ...child };
  expect(() =>
    createNativeQuickChatSnapshot({
      ...snapshot,
      parent: { ...child.parent, incarnation: "stale" },
    }),
  ).toThrow("parent changed");
  expect(manager.readSessionState(child.sessionId)).toBeFalsy();
  createNativeQuickChatSnapshot(snapshot);
  const fork = manager.resume(child.sessionId);
  expect(fork.state.forkedFrom?.throughEventId).toBe(cursor);
  const events = JSON.stringify(fork.transcript.getEvents());
  expect(events).toContain("question");
  expect(events).toContain("answer");
  expect(events).not.toContain("unfinished tail");
  fork.transcript.appendMessage("user", "side only");
  expect(JSON.stringify(manager.resume(access.sessionId).transcript.getEvents())).not.toContain(
    "side only",
  );
  expect(chats.publish(access, child.ref)).toBeNull();
});

test("one creation right per parent, with independent proof of a hidden side fork", () => {
  const { access, chats, begin, materialize, cursor, directory, root } = fixture();
  const child = begin();
  const phone = { ...access, principal: "mobile:phone" };
  const parent = chats.inspect(phone)!;
  expect(chats.begin(phone, parent.incarnation)).toMatchObject({ kind: "pending", ref: child.ref });
  expect(chats.publish(access, child.ref)).toBeNull();
  materialize(child);
  expect(chats.resolve(phone, child.ref)).toBeNull();
  expect(chats.publish(access, child.ref)).toMatchObject({
    sessionId: child.sessionId,
    ref: child.ref,
    throughEventId: cursor,
  });
  expect(chats.begin(phone, parent.incarnation)).toMatchObject({ kind: "open", ref: child.ref });
  const key = { ...access, sessionId: child.sessionId, operationId: "operation", inputId: "input" };
  const grant = { access, ref: child.ref };
  expect(directory.historyIdentity(key, [root.rootId], root.cwd)).toBeNull();
  expect(directory.historyIdentity(key, [root.rootId], root.cwd, grant)).toBeTruthy();
  expect(directory.inputReservation(key, [root.rootId], "desktop", "digest")).toBeNull();
  const reserve = (ref: string, principal = "desktop") =>
    directory.inputReservation(
      key,
      [root.rootId],
      principal,
      "digest",
      true,
      undefined,
      [root],
      undefined,
      { access, ref },
    );
  expect(reserve("invented")).toBeNull();
  expect(reserve(child.ref, phone.principal)).toBeNull();
  expect(reserve(child.ref)?.kind).toBe("reserved");
  for (const change of [
    { identity: "remounted" },
    { rootId: "elsewhere" },
    { projectId: "other" },
    { hostId: "other" },
    { sessionId: child.sessionId },
  ])
    expect(chats.resolve({ ...phone, ...change }, child.ref)).toBeNull();
  expect(chats.resolve(phone, child.ref)?.sessionId).toBe(child.sessionId);
  directory.beginArchiveRelease(access.sessionId);
  expect(chats.resolve(phone, child.ref)).toBeNull();
  expect(reserve(child.ref)).toBeNull();
  expect(directory.historyIdentity(key, [root.rootId], root.cwd, grant)).toBeNull();
});

test("an unrelated creation or blank child cannot substitute for the requested fork", () => {
  const { access, chats, begin, materialize } = fixture();
  const first = begin();
  materialize({ ...first, proofId: randomUUID() });
  expect(chats.publish(access, first.ref)).toBeNull();
  chats.retire(first.ref);
  const second = begin();
  materialize(second, true);
  expect(chats.publish(access, second.ref)).toBeNull();
});

test("Hub recovery seals only the current project and mount, keeping failed cleanup retryable", () => {
  const { chats, begin, access } = fixture();
  const child = begin();
  expect(chats.retireWorkspace({ ...access, identity: "other" })).toEqual([]);
  expect(chats.retireWorkspace({ ...access, projectId: "other" })).toEqual([]);
  expect(chats.retireWorkspace(access)).toEqual([child.sessionId]);
  expect(chats.retireWorkspace(access)).toEqual([child.sessionId]);
  expect(chats.publish(access, child.ref)).toBeNull();
});

test("retirement fences late forks and duplicates without closing the replacement", () => {
  const { directory, access, chats, begin, materialize } = fixture();
  const old = begin();
  expect(chats.retireParent(access.sessionId)).toEqual([old.sessionId]);
  materialize(old);
  expect(chats.publish(access, old.ref)).toBeNull();
  const current = begin();
  materialize(current);
  expect(chats.publish(access, current.ref)).toBeTruthy();
  expect(chats.retire(old.ref)).toBe(old.sessionId);
  directory.purgeQuickChats(old.sessionId);
  expect(chats.retire(old.ref)).toBeNull();
  expect(chats.resolve(access, current.ref)).toBeTruthy();
  expect(directory.purgeQuickChats()).toEqual([current.sessionId]);
  expect(chats.resolve(access, current.ref)).toBeNull();
  expect(chats.retireParent(access.sessionId)).toEqual([]);
});

test("discard requires the current draft and mount, and never races a first input", () => {
  const { directory, chats, access, root, address, begin, materialize } = fixture(true);
  const proof = { ...address, draftId: access.draftId! };
  const child = begin();
  materialize(child);
  expect(chats.publish(access, child.ref)).toBeTruthy();
  expect(directory.discardDesktopDraft({ ...proof, draftId: "other" }, root, "begin")).toBe(false);
  expect(directory.discardDesktopDraft(proof, { ...root, identity: "other" }, "begin")).toBe(false);
  expect(directory.discardDesktopDraft(proof, root, "finish")).toBe(false);
  const key = { ...address, operationId: "first", inputId: "first" };
  const reserve = () => directory.inputReservation(
    key, [root.rootId], "desktop", "digest", true, { ...root, draftId: proof.draftId }, [root],
  );
  const pending = reserve();
  if (pending?.kind !== "reserved") throw Error("Missing draft reservation");
  expect(directory.discardDesktopDraft(proof, root, "begin")).toBe(false);
  expect(chats.resolve(access, child.ref)).toBeTruthy();
  directory.rejectInput(key, pending.token, "not accepted");
  expect(directory.discardDesktopDraft(proof, root, "begin")).toBe(true);
  expect(chats.resolve(access, child.ref)).toBeNull();
  expect(directory.prepareDesktopDraft(address, root)).toBeNull();
  expect(reserve()).toBeNull();
  expect(directory.discardDesktopDraft(proof, root, "begin")).toBe(true);
  expect(directory.discardDesktopDraft(proof, root, "finish")).toBe(false);
  directory.purgeQuickChats(child.sessionId);
  expect(directory.discardDesktopDraft(proof, root, "finish")).toBe(true);
  expect(directory.ownsSession(address.sessionId)).toBe(false);
  expect(directory.prepareDesktopDraft(address, root)).not.toBe(proof.draftId);
  expect(directory.discardDesktopDraft(proof, root, "begin")).toBe(false);
});

test("a private draft can publish a no-context fork during promotion, inheriting the saved settings", () => {
  const { directory, access, chats, begin, materialize, root, source, create, commit, address } =
    fixture(true);
  expect(chats.inspect({ ...access, principal: "mobile:b" })).toBeNull();
  expect(chats.inspect({ ...access, draftId: "stolen" })).toBeNull();
  const child = begin();
  materialize(child);
  const key = { ...address, operationId: "first", inputId: "first" };
  const pending = directory.inputReservation(
    key,
    [root.rootId],
    "desktop",
    "first",
    true,
    { ...root, draftId: access.draftId },
    [root],
  );
  if (pending?.kind !== "reserved") throw Error("First input refused");
  const proofId = randomUUID();
  const settings = { permission: "acceptEdits", model: "chosen" };
  expect(
    directory.stageDraftSettings(address.sessionId, pending.token, settings, {
      ...root,
      projectId: address.projectId,
      proofId,
      runtime: source.runtime,
    }),
  ).toBe(true);
  create(address.sessionId, proofId, false);
  commit(address.sessionId);
  expect(chats.publish(access, child.ref)).toMatchObject({ throughEventId: null });
  const phone = { ...access, principal: "mobile:b", draftId: undefined };
  expect(chats.resolve(phone, child.ref)).toMatchObject({
    sessionId: child.sessionId,
    parent: { settings },
  });
  expect(chats.begin(phone, chats.inspect(phone)!.incarnation)).toMatchObject({
    kind: "open",
    ref: child.ref,
  });
  expect(chats.begin(phone, access.draftId!)).toBeNull();
});

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function host(retireInterrupted?: () => Promise<string[]>) {
  const f = fixture();
  const desktop = { ...f.access, connection: new AbortController().signal };
  const mobile = new AbortController();
  const phone = { ...f.access, principal: "mobile:device", connection: mobile.signal };
  const created: string[] = [];
  const disposed: string[] = [];
  const stopped: string[] = [];
  const detached: [string, string][] = [];
  const hooks = {
    supported: true,
    async beforeFork() {},
    async beforeCleanup() {},
  };
  const service = new QuickChatService(f.chats, {
    supports: () => hooks.supported,
    async create(access, child) {
      expect(access.sessionId).toBe(f.address.sessionId);
      created.push(child.sessionId);
      await hooks.beforeFork();
      f.materialize(child);
    },
    async stop(id) {
      stopped.push(id);
    },
    async dispose(id) {
      await hooks.beforeCleanup();
      disposed.push(id);
      f.directory.purgeQuickChats(id);
    },
  }, retireInterrupted, (id, principal) => detached.push([id, principal]));
  const open = async (client = desktop, ref?: string) => {
    const result = await service.open(client, ref);
    if (result.kind !== "open") throw Error("Expected quick chat");
    return result;
  };
  return { ...f, desktop, phone, mobile, created, disposed, stopped, hooks, service, open, detached };
}

test("recovery blocks forks until sealed, retries storage failure and never sweeps a live writer", async () => {
  const entered = deferred();
  const release = deferred();
  let starts = 0;
  const f = host(async () => {
    if (++starts === 1) throw Error("storage offline");
    entered.release();
    await release.promise;
    return f.chats.retireInterrupted();
  });
  const child = f.begin();
  f.materialize(child);
  await expect(f.open()).rejects.toThrow("storage offline");
  expect(f.created).toEqual([]);
  const both = Promise.all([f.open(), f.open(f.phone)]);
  await entered.promise;
  expect(f.created).toEqual([]);
  release.release();
  const [first, second] = await both;
  expect(starts).toBe(2);
  expect(first.ref).toBe(second.ref);
  expect(first.ref).not.toBe(child.ref);
  expect(f.stopped).toEqual([child.sessionId]);
  expect(f.disposed).toEqual([child.sessionId]);
  expect(f.created).toEqual([first.sessionId]);
  expect(await f.chats.publish(f.access, child.ref)).toBeNull();
});

test("only the last connection per principal ends private interaction, including a disconnect", async () => {
  const f = host();
  const port = new AbortController();
  const second = { ...f.desktop, connection: port.signal };
  const [one, two, phone] = await Promise.all([f.open(), f.open(second), f.open(f.phone)]);
  await f.service.close(f.desktop, one);
  expect(f.detached).toEqual([]);
  port.abort();
  await f.service.close(second, two);
  expect(f.detached).toEqual([[one.sessionId, f.desktop.principal]]);
  expect(f.stopped).toEqual([]);
  expect(await f.service.withView(f.phone, phone, "read", async () => true)).toBe(true);
  await f.service.close(f.phone, phone);
  expect(f.detached.at(-1)).toEqual([one.sessionId, f.phone.principal]);
  expect(f.disposed).toEqual([one.sessionId]);
});

test("two clients share one fork, disconnect detaches and stale close cannot touch a newer view", async () => {
  const f = host();
  const [a, b] = await Promise.all([f.open(), f.open(f.phone)]);
  expect(a.ref).toBe(b.ref);
  expect(a.viewId).not.toBe(b.viewId);
  expect(f.created).toEqual([a.sessionId]);
  const foreign = { ...f.desktop, connection: new AbortController().signal };
  await expect(f.service.withView(foreign, a, "read", async () => true)).rejects.toThrow();
  await f.service.close(foreign, a);
  await f.service.close(f.desktop, a);
  expect(f.stopped).toEqual([]);
  f.mobile.abort();
  expect(f.disposed).toEqual([]);
  const reconnected = { ...f.phone, connection: new AbortController().signal };
  const c = await f.open(reconnected, b.ref);
  await f.service.close(reconnected, b);
  expect(c.sessionId).toBe(b.sessionId);
  expect(f.disposed).toEqual([]);
  await f.service.close(reconnected, c);
  expect(f.stopped).toEqual([c.sessionId]);
  expect(f.disposed).toEqual([c.sessionId]);
  await expect(f.open(reconnected, c.ref)).rejects.toThrow();
  expect(f.created).toHaveLength(1);
  const d = await f.open();
  await f.service.close(f.desktop, a);
  expect(d.ref).not.toBe(c.ref);
  expect(f.disposed).toEqual([c.sessionId]);
});

test("unsupported settings block new views and submissions but preserve reads, stops and reattachment", async () => {
  const f = host();
  f.hooks.supported = false;
  expect(await f.service.open(f.desktop)).toEqual({ kind: "unsupported", operation: "quickChat" });
  expect(f.created).toHaveLength(0);
  f.hooks.supported = true;
  const view = await f.open();
  const read = () =>
    f.service.withView(f.desktop, view, "read", async ({ target }) => target.parent.settings);
  expect(await read()).toEqual({});
  const choices = { permission: "acceptEdits", model: "switched" };
  const update = (sessionId: string) =>
    f.directory.updateSettings({ ...f.address, operationId: randomUUID(), sessionId }, choices, {
      principal: "desktop",
      rootIds: [f.root.rootId],
      cwd: f.cwd,
    });
  expect(update(view.sessionId)).toBeNull();
  expect(update(f.address.sessionId)?.kind).toBe("committed");
  expect(await read()).toMatchObject(choices);
  f.hooks.supported = false;
  expect(await read()).toMatchObject(choices);
  const replacement = { ...f.desktop, connection: new AbortController().signal };
  const restored = await f.open(replacement, view.ref);
  expect(restored.sessionId).toBe(view.sessionId);
  expect(await f.service.withView(replacement, restored, "stop", async () => true)).toBe(true);
  expect(await f.service.withView(replacement, restored, "submit", async () => {
    throw Error("unsupported turn dispatched");
  })).toEqual({ kind: "unsupported", operation: "quickChat" });
  await expect(f.open(replacement, "stale")).rejects.toThrow();
  expect(f.created).toHaveLength(1);
});

test("deleting the parent while a fork is in flight cannot publish or strand the child", async () => {
  const f = host();
  const entered = deferred();
  const finish = deferred();
  f.hooks.beforeFork = async () => {
    entered.release();
    await finish.promise;
  };
  const opening = f.open();
  await entered.promise;
  const removing = f.service.deleteParent(f.access.sessionId, async () => {
    expect(f.disposed).toEqual(f.created);
    expect(f.chats.retireParent(f.access.sessionId)).toEqual([]);
  });
  const lateOpening = f.open(f.phone);
  finish.release();
  const [first, late] = await Promise.allSettled([opening, lateOpening]);
  await removing;
  expect(late.status).toBe("rejected");
  expect(first.status).toBe("rejected");
  expect(f.stopped).toEqual(f.created);
  expect(f.disposed).toEqual(f.created);
});

test("last close revokes reads, stops only the child and drains in-flight work before deleting", async () => {
  const f = host();
  const view = await f.open();
  const entered = deferred();
  const stopped = deferred();
  const finish = deferred();
  const reading = f.service.withView(f.desktop, view, "read", async ({ signal }) => {
    entered.release();
    signal.addEventListener("abort", stopped.release, { once: true });
    await finish.promise;
    return "must not deliver";
  });
  await entered.promise;
  const closing = f.service.close(f.desktop, view);
  await stopped.promise;
  expect(f.disposed).toEqual([]);
  finish.release();
  await expect(reading).rejects.toThrow();
  await closing;
  expect(f.stopped).toEqual([view.sessionId]);
  expect(f.disposed).toEqual([view.sessionId]);
});

test("a failed physical cleanup stays sealed and a later parent deletion retries it", async () => {
  const f = host();
  const view = await f.open();
  f.hooks.beforeCleanup = async () => {
    throw Error("Storage offline");
  };
  await expect(f.service.close(f.desktop, view)).rejects.toThrow("Storage offline");
  expect(f.chats.resolve(f.access, view.ref)).toBeNull();
  f.hooks.beforeCleanup = async () => {};
  await f.service.deleteParent(f.access.sessionId, async () => {});
  expect(f.disposed).toEqual([view.sessionId]);
});
