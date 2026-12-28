import { afterEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { openStateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { SessionDirectoryService, type DirectoryAnswer } from "@cjhyy/code-shell-host/session-v2";
import { directoryStorage } from "./session-directory.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

/** The Desktop's own storage threads, on a data directory of this test. */
async function desktop() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "desktop-directory-")));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const previous = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = home;
  cleanup.push(() => {
    if (previous === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previous;
  });
  const [workspace, taskInboxDirectory, historyDirectory] = ["work", "tasks", "session-v2"].map(
    (name) => join(home, name),
  );
  for (const directory of [workspace, taskInboxDirectory, historyDirectory]) mkdirSync(directory);
  const manager = new SessionManager(join(home, "sessions"));
  const root = manager.getStorageDir();
  const sessionId = "kept";
  const projectId = "project";
  const { state } = manager.create(
    workspace,
    "model",
    "provider",
    sessionId,
    null,
    "desktop",
    "work",
    false,
    undefined,
    { project: { projectId, mainRootId: "root" }, capture: true },
  );
  manager.startSessionRun(state, "turn");
  const journal = new SessionOutputJournal(root, sessionId, "turn");
  journal.append({ type: "text_delta", text: "answer", runId: "turn" });

  const start = async () => {
    const storage = openStateStorage(root, {
      workerUrl: new URL("../task-inbox/task-storage-worker.ts", import.meta.url),
      readerUrl: new URL("./storage-reader.ts", import.meta.url),
      workerConfig: { taskInboxDirectory, historyDirectory },
      readerConfig: { historyDirectory, unassignedRoot: join(home, "no-repo") },
    });
    const db = await storage;
    cleanup.push(() => db.close());
    const directory = directoryStorage(storage, async () => {
      const id = await db.request<string>("session-v2/hostId");
      if (!id) throw Error("Unknown Host");
      return id;
    });
    const service = new SessionDirectoryService({ ...directory, repair: async () => {} });
    const listed = (answer: DirectoryAnswer | null) =>
      answer?.kind === "rows" ? answer.rows.map((row) => row.candidate.sessionId) : answer;
    const rows = { kind: "rows", projects: [projectId] } as const;
    return {
      db,
      service,
      hostId: directory.hostId,
      list: async () => listed(await directory.request(rows)),
      /** Only what the read thread says by itself. */
      read: async () => ({
        hostId: await db.query<string>("session-v2/directoryRows", null),
        rows: listed(await db.query<DirectoryAnswer>("session-v2/directoryRows", rows)),
      }),
    };
  };
  return {
    ledger: join(historyDirectory, "directory.sqlite"),
    historyDirectory,
    sessionId,
    registration: { sessionId, projectId, createdAt: state.startedAt },
    start,
  };
}

test("a ledger that cannot be opened for now takes nothing else down, and opens once it can", async () => {
  const f = await desktop();
  mkdirSync(f.ledger); // no file can be opened here
  const host = await f.start();
  await rejects(host.hostId(), /unable to open/);
  await rejects(host.service.reconcile(), /unable to open/);
  expect(host.db.mode).toBe("sqlite");
  expect(await host.db.query("tasks/get", { taskKey: "none" })).not.toBeNull();
  rmdirSync(f.ledger);
  await host.service.reconcile();
  expect(await host.list()).toEqual([f.sessionId]);
  expect(await host.read()).toEqual({ hostId: await host.hostId(), rows: [f.sessionId] });
});

test("a ledger damaged while the Desktop runs is replaced under the same Host id", async () => {
  const f = await desktop();
  const host = await f.start();
  expect(await host.db.request<boolean>("session-v2/register", f.registration)).toBe(true);
  await host.service.reconcile();
  const hostId = await host.hostId();
  expect(await host.read()).toEqual({ hostId, rows: [f.sessionId] });

  const damaged = Buffer.alloc(statSync(f.ledger).size, "damaged");
  writeFileSync(f.ledger, damaged);
  await rejects(host.list(), /not a database/);
  // The next request replaces it. A list that finds Sessions missing asks for them.
  await host.service.reconcile();
  expect(await host.list()).toEqual([f.sessionId]);
  expect(await host.read()).toEqual({ hostId, rows: [f.sessionId] });
  expect(host.db.mode).toBe("sqlite");
  const [kept] = readdirSync(f.historyDirectory).filter((name) => name.startsWith("quarantine-"));
  expect(readFileSync(join(f.historyDirectory, kept!, "directory.sqlite"))).toEqual(damaged);
});
