import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { createSessionIndex } from "../session-index.js";
import { listHubSessionEntries } from "./indexed-session-list.js";

test("Hub index matches SDK pages, workspace scope, live search and late publications", async () => {
  const home = await mkdtemp(join(tmpdir(), "hub-index-"));
  const root = join(home, "sessions");
  const cwd = join(home, "project");
  const options = { cwd, archived: false, rootsOnly: true };
  const write = async (id: string, extra: Record<string, unknown> = {}) => {
    const dir = join(root, id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "state.json"),
      JSON.stringify({ sessionId: id, cwd, title: id, ...extra }),
    );
    await utimes(join(dir, "state.json"), 100, 100);
  };
  const manager = new SessionManager(root);
  for (const [id, extra] of Object.entries({
    alpha: {},
    beta: {},
    archived: { archivedAt: 10 },
    child: { parentSessionId: "beta" },
    foreign: { cwd: home },
    secret: { ephemeral: true },
    "qchat-old": {},
    ".pending-alpha": {},
    "panel-task-persisted": {},
  }))
    await write(id, extra);
  const transcript = join(root, "beta", "transcript.jsonl");
  await writeFile(
    transcript,
    JSON.stringify({ type: "message", data: { role: "user", content: "visible preview" } }) +
      "\n",
  );
  await utimes(transcript, 101, 101);
  const index = createSessionIndex(root);
  try {
    await index.reconcile();
    expect((await index.hubCandidates())?.map((row) => row.dir)).toContain("alpha");
    const page = await listHubSessionEntries(root, 1, options, index);
    expect(page).toEqual(manager.list(1, options));
    expect(page[0]?.sessionId).toBe("beta");
    expect(page[0]?.preview).toBe("visible preview");
    const filters = {
      ...options,
      before: { lastActiveAt: page[0]!.lastActiveAt, sessionId: "beta" },
    };
    expect(await listHubSessionEntries(root, 10, filters, index)).toEqual(
      manager.list(10, filters),
    );
    await write("alpha", { title: "renamed" });
    const search = { ...options, filter: (entry: { title?: string }) => entry.title === "renamed" };
    expect(
      (await listHubSessionEntries(root, 2, search, index)).map((row) => row.sessionId),
    ).toEqual(["alpha"]);
    await utimes(transcript, 51, 51);
    const results = await listHubSessionEntries(root, 5, options, index);
    expect(results).toEqual(manager.list(5, options));
    await write("beta", { cwd: home });
    await index.changed("beta");
    await mkdir(join(root, "late"));
    await index.changed("late");
    await write("late");
    expect(
      (await listHubSessionEntries(root, 10, options, index)).map((row) => row.sessionId),
    ).toEqual(["alpha", "late", "panel-task-persisted"]);
    const busy = {
      hubCandidates: async () => {
        throw new Error("busy");
      },
      changed: async () => {},
    };
    expect(await listHubSessionEntries(root, 10, options, busy)).toEqual(manager.list(10, options));
    if (process.platform !== "win32") {
      await rename(root, join(home, "moved"));
      await symlink(join(home, "moved"), root);
      expect(await listHubSessionEntries(root, 10, options, index)).toEqual([]);
    }
  } finally {
    await index.close();
    await rm(home, { recursive: true, force: true });
  }
});
