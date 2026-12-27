import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import type { SessionView } from "@cjhyy/code-shell-session-client";
import { SessionLiveConnection, type LiveNotice } from "@cjhyy/code-shell-host/session-v2";
import { getProjectStore } from "../project-store.js";
import { projectHost, until } from "./project-host.fixture.js";
import { historyPorts } from "./session-history-ports.fixture.js";

const ports = historyPorts();
const { fixture, storage } = ports;
const { host } = projectHost(ports);
type Fixture = Awaited<ReturnType<typeof fixture>>;

const text = (view?: SessionView) => JSON.stringify(view?.state.items ?? []);
const listed = (dir: { rows(id: string): { sessionId: string }[] }, f: Fixture) =>
  dir.rows(f.scope.projectId).map((row) => row.sessionId);

/** Another registered Session of the same project, on any of its folders. */
async function session(f: Fixture, cwd: string, mainRootId: string, archivedAt?: number) {
  const manager = new SessionManager();
  const { state } = manager.create(cwd, "fixture", "fixture");
  const { sessionId, startedAt: createdAt } = state;
  const { projectId } = f.scope;
  manager.saveStateOrUpdateFields(state, {
    project: { projectId, mainRootId },
    sessionV2CreatedAt: createdAt,
    ...(archivedAt !== undefined && { archivedAt }),
  });
  ports.cleanup.push(() =>
    rmSync(join(manager.getStorageDir(), sessionId), { recursive: true, force: true }),
  );
  expect(
    await storage().db.request<boolean>("session-v2/register", { sessionId, projectId, createdAt }),
  ).toBe(true);
  return sessionId;
}

/** Two projects in one window, each with its Session open and subscribed. */
async function twoProjects(hooks?: Parameters<typeof host>[1]) {
  const kept = await fixture();
  const changed = await fixture();
  kept.turn("one", "kept answer");
  changed.turn("one", "other answer");
  const h = await host([kept, changed], hooks);
  const { client } = await h.workbench();
  const dir = await client.directory([kept.scope.projectId, changed.scope.projectId], {
    global: true,
    includeArchived: true,
  });
  await client.watch(changed.scope.sessionId);
  const view = await client.open(kept.scope.sessionId);
  expect(text(view)).toContain("kept answer");
  /** The open Session was never interrupted and still receives its output. */
  const uninterrupted = async () => {
    expect(client.isRevoked(kept.scope.sessionId)).toBe(false);
    expect(client.current).toBe(view);
    expect(listed(dir, kept)).toEqual([kept.scope.sessionId]);
    kept.turn("two", "later answer");
    await h.committedState(kept.scope.sessionId);
    await until(() => text(view).includes("later answer"));
    expect(text(view)).toContain("later answer");
  };
  return { ...h, kept, changed, client, dir, view, uninterrupted };
}

test("removing a project ends reading for its own Sessions only", async () => {
  const w = await twoProjects();
  await w.change("projects/remove", { projectId: w.changed.scope.projectId });
  await until(() => w.client.isRevoked(w.changed.scope.sessionId));
  expect(w.client.isRevoked(w.changed.scope.sessionId)).toBe(true);
  expect(listed(w.dir, w.changed)).toEqual([]);
  await w.uninterrupted();
});

test("a view-only folder ends reading for the Sessions of that folder only", async () => {
  const w = await twoProjects();
  // A folder nobody decided about yet has no readable Session to lose.
  const unknown = join(w.kept.base, "unknown");
  mkdirSync(unknown);
  const added = await w.change("projects/createPicked", { pickedPath: unknown });
  ports.cleanup.push(() => getProjectStore().remove(added.id));
  await w.change("trust/set", { path: unknown, level: "untrusted" });
  expect(w.client.isRevoked(w.changed.scope.sessionId)).toBe(false);
  expect(listed(w.dir, w.changed)).toEqual([w.changed.scope.sessionId]);

  await w.change("trust/set", { path: w.changed.main, level: "untrusted" });
  await until(() => w.client.isRevoked(w.changed.scope.sessionId));
  expect(w.client.isRevoked(w.changed.scope.sessionId)).toBe(true);
  expect(listed(w.dir, w.changed)).toEqual([]);
  await w.uninterrupted();
});

test("removing one folder of a project keeps the Sessions of its other folders", async () => {
  const f = await fixture();
  f.turn("one", "main answer");
  const h = await host([f]);
  const { projectId, sessionId } = f.scope;
  const extra = join(f.base, "extra");
  mkdirSync(extra);
  const { project } = await h.change("projects/addPickedRoot", { projectId, pickedPath: extra });
  const root = project.roots.find((r) => r.id !== f.rootId)!;
  await h.change("trust/set", { path: extra, level: "trusted" });
  const archived = await session(f, extra, root.id, Date.now());
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true, includeArchived: true });
  expect(listed(dir, f).sort()).toEqual([sessionId, archived].sort());
  await client.watch(archived);
  const view = await client.open(sessionId);

  await h.change("projects/removeRoot", {
    projectId,
    rootId: root.id,
    path: root.path,
    observedIds: [],
  });
  await until(() => client.isRevoked(archived));
  expect(client.isRevoked(archived)).toBe(true);
  expect(client.isRevoked(sessionId)).toBe(false);
  expect(client.current).toBe(view);
  expect(listed(dir, f)).toEqual([sessionId]);
});

test("a project added again in the same window lists and opens its Session", async () => {
  const w = await twoProjects();
  const { projectId, sessionId } = w.changed.scope;
  await w.change("projects/remove", { projectId });
  await until(() => w.client.isRevoked(sessionId));
  await expect(w.client.open(sessionId)).rejects.toThrow();
  expect((await w.client.projects()).map((p) => p.projectId)).not.toContain(projectId);

  const again = await w.change("projects/createPicked", { pickedPath: w.changed.main });
  expect(again.id).toBe(projectId);
  const projects = (await w.client.projects()).map((p) => p.projectId);
  expect(projects).toContain(projectId);
  const dir = await w.client.directory(projects, { global: true });
  expect(listed(dir, w.changed)).toEqual([sessionId]);
  expect(text(await w.client.open(sessionId))).toContain("other answer");
});

test("a phone keeps the live Session of a project that did not change", async () => {
  const kept = await fixture();
  const changed = await fixture();
  kept.turn("one", "kept answer");
  changed.turn("one", "other answer");
  const h = await host([kept, changed]);
  const notices: LiveNotice[] = [];
  const live = new SessionLiveConnection({
    hostId: kept.scope.hostId,
    source: h.methods.liveSource!,
    remote: true,
    read: (params, refresh) => h.methods.liveRead(h.phone(), params, refresh),
    send: (notice) => !!notices.push(notice),
  });
  ports.cleanup.push(() => live.close());
  const ids: Record<string, string> = {};
  for (const { address } of [kept, changed]) {
    const opened = await h.methods.mobileRead("session-v2/sessions/open", address, h.phone());
    if (!("result" in opened)) throw Error("open refused");
    const { incarnation, watermark } = opened.result as { incarnation: string; watermark: number };
    const answer = await live.request("session-v2/sessions/subscribe", {
      ...address,
      incarnation,
      since: watermark,
    });
    if ("error" in answer || !("subscriptionId" in answer.result)) throw Error("watch refused");
    ids[address.sessionId] = answer.result.subscriptionId;
    answer.delivered();
  }

  await h.change("projects/remove", { projectId: changed.scope.projectId });
  const ended = () => notices.filter((n) => n.method === "session-v2/session/unsubscribed");
  await until(() => ended().length > 0);
  expect(ended()).toEqual([
    expect.objectContaining({
      params: expect.objectContaining({
        subscriptionId: ids[changed.scope.sessionId],
        reason: "revoked",
      }),
    }),
  ]);
  const list = "session-v2/sessions/list" as const;
  const { hostId, projectId } = changed.scope;
  expect(await h.methods.mobileRead(list, { hostId, projectId }, h.phone())).toMatchObject({
    error: { code: -32010 },
  });
  kept.turn("two", "later answer");
  await h.committedState(kept.scope.sessionId);
  await until(() => JSON.stringify(notices).includes("later answer"));
  expect(JSON.stringify(notices)).toContain("later answer");
});

test("a read in progress survives the removal of another project", async () => {
  const kept = await fixture();
  const changed = await fixture();
  kept.turn("one", "kept answer");
  let during: (() => Promise<unknown>) | undefined;
  const h = await host([kept, changed], {
    async history(command) {
      if (command.read !== "sessions/open") return;
      const run = during;
      during = undefined;
      await run?.();
    },
  });
  const { client } = await h.workbench();
  await client.directory([kept.scope.projectId], { global: true });
  during = () => h.change("projects/remove", { projectId: changed.scope.projectId });
  expect(text(await client.open(kept.scope.sessionId))).toContain("kept answer");
  expect(during).toBeUndefined();
});

for (const [what, apply] of [
  ["a new project name", (f: Fixture) => getProjectStore().rename(f.scope.projectId, "Renamed")],
  ["a pinned project", (f: Fixture) => getProjectStore().setPinned(f.scope.projectId, true)],
  ["a switch to a worktree", async (f: Fixture) => f.switchWorkspace()],
] as const)
  test(`${what} keeps an open Session readable, live or while it is being opened`, async () => {
    const f = await fixture();
    f.turn("one", "first answer");
    const { projectId, sessionId } = f.scope;
    let during: (() => Promise<unknown>) | undefined;
    const h = await host([f], {
      async history(command) {
        if (command.read !== "sessions/open") return;
        const run = during;
        during = undefined;
        await run?.();
      },
    });
    const { client } = await h.workbench();
    const dir = await client.directory([projectId], { global: true });
    const view = await client.open(sessionId);
    await apply(f);
    f.turn("two", "second answer");
    await h.committedState(sessionId);
    await until(() => text(client.current).includes("second answer"));
    expect(text(client.current)).toContain("second answer");
    expect(client.current).toBe(view);
    expect(client.isRevoked(sessionId)).toBe(false);
    expect(listed(dir, f)).toEqual([sessionId]);

    const other = await h.workbench();
    if (what === "a switch to a worktree")
      f.manager.setSessionWorkspace(sessionId, { root: f.main, kind: "main" });
    else await getProjectStore().rename(projectId, "Before");
    during = () => apply(f);
    expect(text(await other.client.open(sessionId))).toContain("second answer");
    expect(during).toBeUndefined();
    expect(other.client.isRevoked(sessionId)).toBe(false);
  });

test("a change of owner elsewhere does not end a list or an open in progress", async () => {
  const f = await fixture();
  f.turn("one", "answer");
  const { projectId, sessionId } = f.scope;
  let owner = 900;
  let armed = false;
  const elsewhere = () => {
    if (!armed) return;
    armed = false;
    h.server.setOwner("another-session", ++owner);
  };
  const h = await host([f], {
    directory: (command) => command.kind === "rows" && elsewhere(),
    history: (command) => command.read === "sessions/open" && elsewhere(),
  });
  const { client } = await h.workbench();
  armed = true;
  const dir = await client.directory([projectId], { global: true });
  expect(armed).toBe(false);
  expect(listed(dir, f)).toEqual([sessionId]);
  armed = true;
  await dir.refresh();
  expect(listed(dir, f)).toEqual([sessionId]);
  armed = true;
  expect(text(await client.open(sessionId))).toContain("answer");
  expect(armed).toBe(false);
  expect(client.isRevoked(sessionId)).toBe(false);
});

test("a project renamed while projects are listed does not refuse the list", async () => {
  const f = await fixture();
  let names = 0;
  let armed = false;
  const h = await host([f], {
    async projects(id) {
      if (armed && id === undefined)
        await getProjectStore().rename(f.scope.projectId, `Name ${++names}`);
    },
  });
  const { client } = await h.workbench();
  armed = true;
  expect((await client.projects()).map((p) => p.projectId)).toContain(f.scope.projectId);
  expect(names).toBeGreaterThan(0);
});

test("a Session whose worktree folder is missing stays listed and shows its history", async () => {
  const f = await fixture();
  f.turn("one", "old answer");
  f.switchWorkspace();
  const { projectId, sessionId } = f.scope;
  const h = await host([f]);
  await h.committedState(sessionId);
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true });
  const worktree = join(f.base, "worktree");
  rmSync(worktree, { recursive: true });

  const view = await client.open(sessionId);
  expect(text(view)).toContain("old answer");
  await dir.refresh();
  expect(listed(dir, f)).toEqual([sessionId]);

  // Running needs the folder. The refusal says so and keeps the Session.
  const error = await client
    .submitInput({
      ...f.scope,
      operationId: "send",
      inputId: "send",
      channel: "native",
      input: { task: "continue" },
    })
    .catch((e) => e);
  expect(error).toMatchObject({ code: -32603 });
  expect(client.isRevoked(sessionId)).toBe(false);
  expect(listed(dir, f)).toEqual([sessionId]);

  mkdirSync(worktree);
  f.turn("two", "new answer");
  await h.committedState(sessionId);
  await until(() => text(client.current).includes("new answer"));
  expect(text(client.current)).toContain("new answer");
  const fresh = await h.workbench();
  expect(text(await fresh.client.open(sessionId))).toContain("new answer");
});

test("a folder Git cannot answer for refuses a write and keeps the Session", async () => {
  const f = await fixture();
  f.turn("one", "answer");
  const { hostId, projectId, sessionId } = f.scope;
  const h = await host([f]);
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true });
  const view = await client.open(sessionId);
  const unreadable = join(f.main, ".git");
  writeFileSync(unreadable, "unreadable");
  const rename = { hostId, sessionId, operationId: "rename", customTitle: "Renamed" };
  const input = { operationId: "send", inputId: "send", input: { task: "continue" } } as const;
  for (const write of [
    () => client.updateMeta(rename),
    () => client.submitInput({ ...f.scope, ...input, channel: "native" }),
  ]) {
    const refused = await write().catch((error) => error);
    expect(refused.code).toBe(-32603);
    expect(client.isRevoked(sessionId)).toBe(false);
    expect(client.current).toBe(view);
    expect(listed(dir, f)).toEqual([sessionId]);
  }
  expect(
    await h.methods.mobileRead("session-v2/sessions/open", f.address, h.phone()),
  ).toMatchObject({ error: { code: -32603 } });

  rmSync(unreadable);
  await client.updateMeta(rename);
  expect(dir.rows(projectId).map((row) => row.title)).toEqual(["Renamed"]);
});

test("a Session archived elsewhere refuses a message and stays in the archive", async () => {
  const f = await fixture();
  f.turn("one", "answer");
  const { projectId, sessionId } = f.scope;
  const h = await host([f]);
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true, includeArchived: true });
  const view = await client.open(sessionId);
  // This window has not heard of it yet.
  f.manager.setSessionArchived(sessionId, Date.now());
  const input = { operationId: "send", inputId: "send", input: { task: "continue" } } as const;
  const refused = await client
    .submitInput({ ...f.scope, ...input, channel: "native" })
    .catch((error) => error);
  expect(refused.code).toBe(-32603);
  expect(client.isRevoked(sessionId)).toBe(false);
  expect(client.current).toBe(view);
  expect(listed(dir, f)).toEqual([sessionId]);
});

test("a Session that leaves a deleted worktree during a call is asked for again, not refused", async () => {
  const f = await fixture();
  f.turn("one", "old answer");
  const { hostId, projectId, sessionId } = f.scope;
  const worktree = join(f.base, "worktree");
  let at = "";
  const leave = (step: string) => {
    if (at !== step) return;
    at = "";
    f.manager.setSessionWorkspace(sessionId, { root: f.main, kind: "main" });
    rmSync(worktree, { recursive: true });
  };
  const h = await host([f], {
    directory: ({ kind }) => leave(kind),
    history: ({ read }) => leave(read),
  });
  const enter = async () => {
    mkdirSync(worktree, { recursive: true });
    f.switchWorkspace();
    await h.committedState(sessionId);
  };
  await enter();
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true });

  at = "inventory";
  const rename = { hostId, sessionId, operationId: "rename", customTitle: "Renamed" };
  const refused = await client.updateMeta(rename).catch((error) => error);
  expect(at).toBe("");
  expect(refused.code).toBe(-32021);

  await enter();
  at = "sessions/open";
  expect(text(await client.open(sessionId))).toContain("old answer");
  expect(at).toBe("");
  expect(client.isRevoked(sessionId)).toBe(false);
  expect(listed(dir, f)).toEqual([sessionId]);
});

test("a missing worktree folder does not empty the list of a project that runs external models", async () => {
  const f = await fixture();
  f.turn("one", "old answer");
  f.switchWorkspace();
  const { projectId, sessionId } = f.scope;
  const inMain = await session(f, f.main, f.rootId);
  mkdirSync(join(f.main, ".code-shell"));
  writeFileSync(join(f.main, ".code-shell", "settings.json"), '{"model":"codex/fixture"}');
  const h = await host([f]);
  await h.committedState(sessionId);
  rmSync(join(f.base, "worktree"), { recursive: true });
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true });
  expect(listed(dir, f).sort()).toEqual([sessionId, inMain].sort());
  expect(text(await client.open(sessionId))).toContain("old answer");
});

test("a missing folder of the project leaves the Sessions of its other folders readable", async () => {
  const f = await fixture();
  f.turn("one", "main answer");
  const { projectId, sessionId } = f.scope;
  const h = await host([f]);
  const extra = join(f.base, "extra");
  mkdirSync(extra);
  await h.change("projects/addPickedRoot", { projectId, pickedPath: extra });
  rmSync(extra, { recursive: true });
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true });
  expect(text(await client.open(sessionId))).toContain("main answer");
  expect(client.isRevoked(sessionId)).toBe(false);
  expect(listed(dir, f)).toEqual([sessionId]);
});

test("moving a Session to another folder of its project keeps it listed and open", async () => {
  const f = await fixture();
  f.turn("one", "first answer");
  const { projectId, sessionId } = f.scope;
  let during: (() => Promise<unknown>) | undefined;
  const h = await host([f], {
    async input() {
      const run = during;
      during = undefined;
      await run?.();
    },
  });
  const extra = join(f.base, "extra");
  mkdirSync(extra);
  const { project } = await h.change("projects/addPickedRoot", { projectId, pickedPath: extra });
  const root = project.roots.find((r) => r.id !== f.rootId)!;
  await h.change("trust/set", { path: extra, level: "trusted" });
  const { client } = await h.workbench();
  const dir = await client.directory([projectId], { global: true });
  await client.open(sessionId);

  const move = async (targetRootId: string) => {
    const ticket = crypto.randomUUID();
    const target = await h.change("projects/prepareMigration", { ticket, sessionId, targetRootId });
    const moved = await h.change("projects/settleMigration", {
      ticket,
      outcome: { status: "not-resident", ownershipToken: "fixture" },
    });
    await h.change("projects/releaseMigration", { ticket });
    expect(moved.mainRoot).toBe(target.mainRoot);
  };
  await move(root.id);
  f.turn("two", "second answer");
  h.methods.liveSource!.invalidate(sessionId);
  await until(() => text(client.current).includes("second answer"));
  expect(client.isRevoked(sessionId)).toBe(false);
  expect(text(client.current)).toContain("second answer");
  await until(() => dir.rows(projectId)[0]?.workspace.root === extra);
  expect(dir.rows(projectId).map((r) => [r.sessionId, r.workspace.root])).toEqual([
    [sessionId, extra],
  ]);

  // A message that crosses with a move is refused. The Session is not.
  during = () => move(f.rootId);
  const input = { operationId: "send", inputId: "send", input: { task: "continue" } } as const;
  const refused = await client
    .submitInput({ ...f.scope, ...input, channel: "native" })
    .catch((error) => error);
  expect(during).toBeUndefined();
  expect(refused.code).toBe(-32021);
  expect(client.isRevoked(sessionId)).toBe(false);
  expect(listed(dir, f)).toEqual([sessionId]);
});
