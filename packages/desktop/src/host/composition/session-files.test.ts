import { expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BusinessGrant } from "./business-calls.js";
import { changeSessionFiles, sessionFileOperations } from "./session-files.js";

test.each([false, true])(
  "deleting Session files cannot strand a write that was not confirmed (crash=%s)",
  async (crash) => {
    const { SessionManager, UsageLedger } = await import("@cjhyy/code-shell-core");
    const { HostRunOperations } = await import("./run-operations.js");
    const { RunOperationStorage } = await import("./run-operation-storage.js");
    const { HostBusinessCalls } = await import("./business-calls.js");
    const { SessionV2Directory } = await import("@cjhyy/code-shell-host/session-v2");
    const { sessionIdle } = await import("../../main/desktop-host/session-directory.js");
    const { preparedOperationCipher } = await import("./operation-key.js");
    const { createLinkOperationReviewStore } = await import("@cjhyy/code-shell-core/internal");
    const root = await mkdtemp(join(tmpdir(), "deletion-review-"));
    const sessionId = "owned",
      runId = "run";
    const key = { wrapped: "test", secret: "a".repeat(64) };
    const cipher = preparedOperationCipher(key);
    const directory = new SessionV2Directory(join(root, "v2"), root);
    const operations = new RunOperationStorage(root);
    const storage = Promise.resolve({
      async request(command: string, input: any) {
        if (command === "operations/run") return operations.run(input);
        if (command === "operations/endRun") return operations.end(input.token, input.seal);
        if (command === "sessions/deletionReview") return store.reviewDeletion(input.sessionId);
        if (command === "sessions/deleteFiles")
          return changeSessionFiles(root, command, input, directory);
        throw Error("unexpected command");
      },
    } as never);
    const runs = new HostRunOperations(
      storage,
      async () => key,
      () => ({ assertCurrent() {} }),
    );
    const store = createLinkOperationReviewStore(root, { ledgerCipher: cipher });
    const host = new HostBusinessCalls(
      sessionFileOperations(
        storage,
        async () => {},
        undefined,
        undefined,
        undefined,
        async () => key,
        (id: string) => sessionIdle(id, { runs }),
      ),
    );
    try {
      const manager = new SessionManager(root);
      const { state } = manager.create(root, "model", "provider", sessionId);
      manager.startSessionRun(state, runId);
      manager.updateSessionState(sessionId, {
        costState: new UsageLedger().sessionState(sessionId, root),
      });
      const run = runs.open(sessionId, runId, () => true);
      const plan = {
        sessionId,
        intentId: "intent",
        service: "github",
        action: "create_issue",
        channel: "local-link",
        account: { id: "a" },
        target: { owner: "test", repo: "repo" },
        parameters: { body: "test" },
        postcondition: { kind: "matches" },
      };
      const { id } = (await run.run({ sessionId, runId, method: "prepare", args: [plan] })) as {
        id: string;
      };
      await run.run({ sessionId, runId, method: "claim", args: [id] });
      const review = (await host.run("review", "sessions/deletionReview", { sessionId })) as {
        count: number;
        revision: string;
      };
      expect(review.count).toBe(1);
      const remove = (revision?: string) =>
        host.run("delete", "sessions/deleteFiles", { sessionId, revision });
      await expect(remove()).rejects.toThrow();
      expect(store.reviewDeletion(sessionId)).toEqual(review);
      // Confirming a precise review does not mean that an executor has stopped.
      expect(runs.isRunning(sessionId)).toBe(true);
      await expect(remove(review.revision)).rejects.toThrow(/running/);
      expect(manager.exists(sessionId)).toBe(true);
      expect(store.reviewDeletion(sessionId)).toEqual(review);
      if (crash) {
        runs.close();
        expect(new SessionManager(root).readSessionState(sessionId)?.status).toBe("active");
        // The storage worker cannot attest to Host idleness on its own.
        await expect(
          changeSessionFiles(
            root,
            "sessions/deleteFiles",
            {
              input: { sessionId, revision: review.revision },
              key,
              permit: new Int32Array(new SharedArrayBuffer(4)),
            },
            directory,
          ),
        ).rejects.toThrow(/running/);
        expect(store.reviewDeletion(sessionId)).toEqual(review);
      } else {
        run.close({ seal: true });
        await Promise.resolve();
        manager.updateSessionState(sessionId, { status: "unverified_write" });
      }
      expect(runs.isRunning(sessionId)).toBe(false);
      await remove(store.reviewDeletion(sessionId).revision);
      expect(manager.exists(sessionId)).toBe(false);
      expect(store.reviewDeletion(sessionId)).toEqual({ count: 0 });
    } finally {
      runs.close();
      directory.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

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
