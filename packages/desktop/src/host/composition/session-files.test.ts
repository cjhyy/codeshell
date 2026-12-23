import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BusinessGrant } from "./business-calls.js";
import { changeSessionFiles, sessionFileOperations } from "./session-files.js";

test("revoked deletion leaves Session bytes intact; archiving and deleting retain legacy semantics", async () => {
  const { SessionV2Directory } = await import("@cjhyy/code-shell-host/session-v2");
  const root = await mkdtemp(join(tmpdir(), "codeshell-session-files-owner-"));
  const directory = new SessionV2Directory(join(root, "v2"), root);
  const dir = join(root, "owned");
  const state = join(dir, "state.json");
  const permit = () => new Int32Array(new SharedArrayBuffer(4));
  const command = (archivedAt?: number) => ({
    input: { sessionId: "owned", archivedAt },
    permit: permit(),
  });
  try {
    await mkdir(dir);
    await writeFile(
      state,
      JSON.stringify({ sessionId: "owned", cwd: root, startedAt: 1, title: "原会话" }),
    );
    await writeFile(join(root, "owned.jsonl"), "legacy");
    const stale = command();
    Atomics.store(stale.permit, 0, -1);
    await expect(changeSessionFiles(root, "sessions/deleteFiles", stale, directory)).rejects.toThrow(
      /revoked/,
    );
    await changeSessionFiles(root, "sessions/archive", command(90), directory);
    expect(JSON.parse(await readFile(state, "utf8"))).toMatchObject({
      title: "原会话",
      archivedAt: 90,
    });
    await changeSessionFiles(root, "sessions/archive", command(), directory);
    expect(JSON.parse(await readFile(state, "utf8")).archivedAt).toBeUndefined();
    await changeSessionFiles(root, "sessions/deleteFiles", command(), directory);
    expect(await Bun.file(state).exists()).toBe(false);
    expect(await Bun.file(join(root, "owned.jsonl")).exists()).toBe(false);
  } finally {
    directory.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("session file changes wait for in-flight output on the separate lane", async () => {
  const order: string[] = [];
  let release!: () => void;
  const drained = new Promise<void>((resolve) => (release = resolve));
  const storage = {
    request: async (command: string) => (order.push(command), true),
  };
  const operations = sessionFileOperations(
    Promise.resolve(storage as never),
    async (id) => void order.push(`changed:${id}`),
    async () => (order.push("drain"), drained),
  );
  const grant = { assertCurrent() {}, permit: new Int32Array(new SharedArrayBuffer(4)) };
  const pending = operations["sessions/deleteFiles"](
    { sessionId: "s1" },
    grant as unknown as BusinessGrant,
  );
  await Bun.sleep(5);
  expect(order).toEqual(["drain"]);
  release();
  await pending;
  expect(order).toEqual(["drain", "sessions/deleteFiles", "changed:s1"]);
});

test("ordinary desktop deletion removes registration and projected text before returning", async () => {
  const { SessionV2Directory, createSessionHistoryWorker } = await import("@cjhyy/code-shell-host/session-v2");
  const { SessionManager } = await import("@cjhyy/code-shell-core");
  const { SessionOutputJournal } = await import("@cjhyy/code-shell-core/internal");
  const { sqliteDriver } = await import("@cjhyy/code-shell-core/internal/storage");
  const cwd = await mkdtemp(join(tmpdir(), "session-owner-"));
  const root = join(cwd, "sessions"), path = join(cwd, "v2");
  const directory = new SessionV2Directory(path, root);
  const manager = new SessionManager(root);
  const worker = createSessionHistoryWorker(path, root);
  const sessionId = "ordinary";
  try {
    const { state } = manager.create(cwd, "model", "provider", sessionId);
    manager.saveStateOrUpdateFields(state, { project: { projectId: "p", mainRootId: "r" } });
    expect(directory.register({ sessionId, projectId: "p", createdAt: state.startedAt })).toBe(true);
    manager.startSessionRun(manager.readSessionState(sessionId)!, "run");
    const journal = new SessionOutputJournal(root, sessionId, "run");
    journal.append({ type: "session_started", sessionId, promptTokens: 0, runId: "run" });
    journal.append({ type: "session_user_message", sessionId, text: "private", clientMessageId: "msg",
      timestamp: 123, runId: "run" });
    worker.project(sessionId);
    const history = sqliteDriver()!(join(path, "history-2.sqlite"), true);
    const items = () => history.all("SELECT sessionId FROM items WHERE sessionId=?", [sessionId]);
    try {
      expect(items().length).toBeGreaterThan(0);
      const command = () => ({ input: { sessionId }, permit: new Int32Array(new SharedArrayBuffer(4)) });
      const revoked = command();
      Atomics.store(revoked.permit, 0, -1);
      await expect(changeSessionFiles(root, "sessions/deleteFiles", revoked, directory)).rejects.toThrow();
      expect(items().length).toBeGreaterThan(0);
      await changeSessionFiles(root, "sessions/deleteFiles", command(), directory);
      expect(items()).toHaveLength(0);
      expect(directory.registeredProject(sessionId)).toBeUndefined();
    } finally {
      history.close();
    }
  } finally {
    worker.close();
    directory.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
