import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCatalogArchive } from "./session-catalog-archive";
import { SessionCatalogStore } from "./session-catalog-store";
import type { SessionSummary } from "../shared/session-catalog";
import {
  FIXED_UUID,
  swapStagedFileAfterWrite,
  withFixedUuid,
} from "../../../../tests/helpers/staged-file-faults.js";

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-session-catalog-"));
  directories.push(directory);
  const file = join(directory, "session-catalog.json");
  return { directory, file, store: new SessionCatalogStore({ file, now: () => 1000 }) };
}
function row(id = "session.1", extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: "501058 看一下 这个基金后续变化", createdAt: 1, updatedAt: 2, ...extra };
}
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("SessionCatalogStore", () => {
  for (const persistent of [false, true])
    test(`a ${persistent ? "lasting" : "temporary"} Windows sharing violation keeps the previous catalog readable`, async () => {
      const { file, directory, store } = fixture();
      const first = await store.apply({
        projectKey: "p",
        upserts: [{ id: "s", values: row("s") }],
      });
      const previous = readFileSync(file);
      const revisions: number[] = [];
      store.onChanged((snapshot) => revisions.push(snapshot.revision));
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const original = fs.renameSync;
      const staged = new Set<fs.PathLike>();
      let attempts = 0;
      let claims = 0;
      const rename = spyOn(fs, "renameSync").mockImplementation((source, target) => {
        expect(target).toBe(file);
        expect(existsSync(directory + ".lock")).toBe(true);
        expect(readFileSync(file)).toEqual(previous);
        staged.add(source);
        attempts++;
        if (attempts === 1 || persistent)
          throw Object.assign(new Error("Sharing violation"), { code: "EPERM" });
        original(source, target);
      });
      try {
        Object.defineProperty(process, "platform", { ...platform, value: "win32" });
        const apply = store.commitPatch(
          { projectKey: "p", upserts: [{ id: "s", values: { title: "Second send" } }] },
          () => {
            claims++;
          },
        );
        if (persistent) {
          await expect(apply).rejects.toThrow("Sharing violation");
          expect(store.snapshotSync()).toEqual(first);
          expect(revisions).toEqual([]);
        } else {
          expect((await apply).indices.p.sessions[0].title).toBe("Second send");
          expect(store.snapshotSync().revision).toBe(first.revision + 1);
          expect(revisions).toEqual([first.revision + 1]);
        }
        expect(attempts).toBeGreaterThan(1);
        expect(claims).toBe(1);
        expect(staged.size).toBe(1);
        expect(fs.readdirSync(directory)).toEqual(["session-catalog.json"]);
      } finally {
        Object.defineProperty(process, "platform", platform);
        rename.mockRestore();
      }
    });

  test("snapshotSync does not create files and sees external commits and deletion", async () => {
    const { file, store } = fixture();
    expect(store.snapshotSync()).toEqual({ revision: 0, indices: {} });
    expect(existsSync(file)).toBe(false);
    const writer = new SessionCatalogStore({ file });
    await writer.apply({ projectKey: "p", upserts: [{ id: "s", values: row("s") }] });
    const first = store.snapshotSync();
    first.indices.p.sessions[0].title = "Caller mutation";
    expect(store.snapshotSync().indices.p.sessions[0].title).toBe(row().title);
    await writer.apply({ projectKey: "p", upserts: [{ id: "s", values: { title: "External" } }] });
    expect(store.snapshotSync().indices.p.sessions[0].title).toBe("External");
    rmSync(file);
    expect(store.snapshotSync()).toEqual({ revision: 0, indices: {} });
    expect(existsSync(file)).toBe(false);
  });

  test("snapshotSync rejects corrupt, oversized and symbolic files without overwriting", () => {
    const { file, directory, store } = fixture();
    writeFileSync(file, "not json");
    expect(() => store.snapshotSync()).toThrow();
    expect(readFileSync(file, "utf8")).toBe("not json");
    truncateSync(file, 64 * 1024 * 1024 + 1);
    expect(() => store.snapshotSync()).toThrow("invalid session catalog file");
    rmSync(file);
    const target = join(directory, "target.json");
    writeFileSync(target, "untouched");
    symlinkSync(target, file);
    expect(() => store.snapshotSync()).toThrow();
    expect(readFileSync(target, "utf8")).toBe("untouched");
  });

  test("preserves an explicit first-run marker across reload and removes it on engine binding", async () => {
    const { file, store } = fixture();
    await store.apply({
      projectKey: "p",
      upserts: [{ id: "draft", values: row("draft", { pendingFirstRun: true }) }],
    });
    const reopened = new SessionCatalogStore({ file });
    expect((await reopened.load()).indices.p.sessions[0].pendingFirstRun).toBe(true);
    await reopened.apply({
      projectKey: "p",
      upserts: [
        {
          id: "draft",
          values: { engineSessionId: "engine-session" },
          removeFields: ["pendingFirstRun"],
        },
      ],
    });
    expect((await store.load()).indices.p.sessions[0]).not.toHaveProperty("pendingFirstRun");
  });

  test("migrates every legacy project once, backs it up, and preserves canonical choices", async () => {
    const { file, store } = fixture();
    await store.apply({
      projectKey: "investment",
      upserts: [
        { id: "session.1", values: row("session.1", { title: "manual", titleManual: true }) },
      ],
      activeSessionId: null,
    });
    const legacy = {
      investment: {
        sessions: [row("session.1", { pinned: true }), row("session.2")],
        activeSessionId: "session.1",
      },
      __no_repo__: { sessions: [row("loose")], activeSessionId: "loose" },
      removed: {
        sessions: [row("archived", { archived: true })],
        activeSessionId: "archived",
        deletedProjectLabel: "Old project",
      },
    };
    const migrated = await store.importLegacy(legacy);
    expect(migrated.revision).toBe(2);
    expect(migrated.indices.investment.sessions).toEqual([
      row("session.1", { title: "manual", titleManual: true }),
      row("session.2"),
    ]);
    expect(migrated.indices.investment.activeSessionId).toBeNull();
    expect(migrated.indices.removed.activeSessionId).toBeNull();
    const committed = JSON.parse(readFileSync(file, "utf8"));
    expect(committed.legacyMigration.completedAt).toBe(1000);
    const backup = JSON.parse(readFileSync(committed.legacyMigration.backupFile, "utf8"));
    expect(backup.indices.investment.sessions[0].pinned).toBe(true);
    await store.apply({ projectKey: "investment", deletedSessionIds: ["session.2"] });
    const reopened = new SessionCatalogStore({ file });
    const after = await reopened.importLegacy(legacy);
    expect(after.revision).toBe(3);
    expect(after.indices.investment.sessions.map((entry) => entry.id)).toEqual(["session.1"]);
  });

  test("merges concurrent windows field by field, reloads other writers, and persists drafts", async () => {
    const { file, store } = fixture();
    const otherWindow = new SessionCatalogStore({ file });
    await store.apply({ projectKey: "p", upserts: [{ id: "s", values: row("s") }] });
    await Promise.all([
      store.apply({
        projectKey: "p",
        upserts: [{ id: "s", values: { title: "renamed", titleManual: true } }],
      }),
      otherWindow.apply({
        projectKey: "p",
        upserts: [{ id: "s", values: { pinned: true, engineSessionId: "engine.s" } }],
      }),
      store.apply({
        projectKey: "p",
        upserts: [{ id: "second", values: row("second", { updatedAt: 10 }) }],
        activeSessionId: "second",
      }),
    ]);
    const loaded = await store.load();
    expect(loaded.indices.p.sessions[0].id).toBe("second");
    expect(loaded.indices.p.sessions[1]).toMatchObject({
      title: "renamed",
      titleManual: true,
      pinned: true,
      engineSessionId: "engine.s",
    });
    await otherWindow.apply({
      projectKey: "p",
      activeSessionId: null,
      upserts: [{ id: "s", values: {}, removeFields: ["pinned"] }],
    });
    expect((await store.load()).indices.p.activeSessionId).toBeNull();
    expect((await store.load()).indices.p.sessions[1]).not.toHaveProperty("pinned");
  });

  test("tombstones fence late patches and pre-migration stale rows", async () => {
    const { file, store } = fixture();
    await store.apply({
      projectKey: "p",
      upserts: [{ id: "s", values: row("s") }],
      activeSessionId: "s",
    });
    await store.apply({ projectKey: "p", deletedSessionIds: ["s"] });
    const after = await store.apply({
      projectKey: "p",
      upserts: [{ id: "s", values: { pinned: true } }],
    });
    expect(after.indices.p).toEqual({ sessions: [], activeSessionId: null });
    const imported = await new SessionCatalogStore({ file }).importLegacy({
      p: { sessions: [row("s")], activeSessionId: "s" },
    });
    expect(imported.indices.p.sessions).toEqual([]);
  });

  test("failed writes never publish success and leave the queue usable", async () => {
    const { file, store } = fixture();
    await store.importLegacy({ p: { sessions: [row()], activeSessionId: null } });
    const original = readFileSync(file, "utf8");
    const published: number[] = [];
    store.onChanged((snapshot) => published.push(snapshot.revision));
    rmSync(file);
    mkdirSync(file);
    await expect(
      store.apply({ projectKey: "p", upserts: [{ id: "session.1", values: { pinned: true } }] }),
    ).rejects.toThrow();
    expect(published).toEqual([]);
    rmSync(file, { recursive: true });
    writeFileSync(file, original);
    expect((await store.load()).indices.p.sessions[0].pinned).toBeUndefined();
    await store.apply({
      projectKey: "p",
      upserts: [{ id: "session.1", values: { title: "recovered" } }],
    });
    expect(published).toEqual([2]);
    expect((await new SessionCatalogStore({ file }).load()).indices.p.sessions[0].title).toBe(
      "recovered",
    );
  });

  test("isolates subscriber/returned objects and does not report no-op changes", async () => {
    const { store } = fixture();
    store.onChanged(() => {
      throw new Error("window closed");
    });
    store.onChanged((snapshot) => {
      snapshot.indices.p.sessions[0].title = "mutated listener";
    });
    const revisions: number[] = [];
    const off = store.onChanged((snapshot) => revisions.push(snapshot.revision));
    const result = await store.apply({ projectKey: "p", upserts: [{ id: "s", values: row("s") }] });
    result.indices.p.sessions[0].title = "mutated return";
    await store.apply({ projectKey: "p", upserts: [{ id: "s", values: { title: row().title } }] });
    expect(revisions).toEqual([1]);
    expect((await store.load()).indices.p.sessions[0].title).toBe(row().title);
    off();
    await store.apply({ projectKey: "p", upserts: [{ id: "s", values: { pinned: true } }] });
    expect(revisions).toEqual([1]);
  });

  test("rejects unsafe ids, payloads, corrupt files and symbolic links without overwriting", async () => {
    const { directory, file, store } = fixture();
    for (const projectKey of [
      "__proto__",
      "prototype",
      "constructor",
      "../outside",
      "a/b",
      "a\\b",
      "..",
    ]) {
      await expect(store.apply({ projectKey })).rejects.toThrow();
    }
    await expect(
      store.importLegacy(JSON.parse('{"__proto__":{"sessions":[],"activeSessionId":null}}')),
    ).rejects.toThrow();
    await expect(
      store.apply({ projectKey: "p", upserts: [{ id: "s", values: { id: "another" } }] }),
    ).rejects.toThrow();
    await expect(
      store.apply({
        projectKey: "p",
        upserts: [{ id: "s", values: row("s"), removeFields: ["title"] }],
      }),
    ).rejects.toThrow();
    writeFileSync(file, "{broken");
    await expect(store.apply({ projectKey: "p" })).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe("{broken");
    rmSync(file);
    const outside = join(directory, "outside.json");
    writeFileSync(outside, "private");
    symlinkSync(outside, file);
    await expect(store.load()).rejects.toThrow();
    expect(readFileSync(outside, "utf8")).toBe("private");
  });
});

test("restores sidebar archive state from disk across projects and preserves drafts and missing data", async () => {
  const { directory, file, store } = fixture();
  const root = join(directory, "sessions");
  const state = (id: string, data: unknown) => {
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(join(root, id, "state.json"), JSON.stringify(data));
  };
  state("engine", { sessionId: "engine", archivedAt: 450 });
  state("old", { cwd: "/legacy" });
  state("broken", { sessionId: "another", archivedAt: 130 });
  state("draft", { sessionId: "draft", archivedAt: 300 });
  await store.importLegacy({
    one: {
      activeSessionId: "local",
      sessions: [
        row("local", { engineSessionId: "engine", pinned: true }),
        row("old", { archived: true }),
        row("broken", { archived: true }),
        row("missing", { archived: true }),
        row("draft", { pendingFirstRun: true }),
      ],
    },
    removed: {
      activeSessionId: "alias",
      deletedProjectLabel: "Removed workspace",
      sessions: [row("alias", { engineSessionId: "engine" })],
    },
  });
  const read = (id: string) => readCatalogArchive(root, id);
  const restarted = new SessionCatalogStore({ file });
  const snapshot = await restarted.reconcileArchives(
    ["engine", "old", "broken", "missing", "draft"],
    read,
  );
  const match = (key: string, id: string) =>
    snapshot.indices[key]?.sessions.find((r) => r.id === id);
  expect(snapshot.indices.one?.activeSessionId).toBeNull();
  expect(match("one", "local")).toMatchObject({ archived: true, pinned: true });
  expect(match("removed", "alias")?.archived).toBe(true);
  expect(snapshot.indices.removed?.deletedProjectLabel).toBe("Removed workspace");
  expect(match("one", "old")?.archived).toBe(false);
  expect(match("one", "broken")?.archived).toBe(true);
  expect(match("one", "missing")?.archived).toBe(true);
  expect(match("one", "draft")?.archived).toBeUndefined();
  const stale = await restarted.commitPatch(
    {
      projectKey: "one",
      upserts: [{ id: "local", values: { archived: false, title: "New title" } }],
    },
    undefined,
    read,
  );
  expect(stale.indices.one?.sessions.find((r) => r.id === "local")).toMatchObject({
    archived: true,
    title: "New title",
  });
  await restarted.apply({ projectKey: "removed", deletedSessionIds: ["alias"] });
  state("engine", { sessionId: "engine" });
  const restored = await restarted.reconcileArchives(["engine"], read);
  expect(restored.indices.one?.sessions.find((r) => r.id === "local")?.archived).toBe(false);
  expect(restored.indices.one?.activeSessionId).toBeNull();
  expect(restored.indices.removed?.sessions).toEqual([]);
  expect((await restarted.reconcileArchives(["engine"], read)).revision).toBe(restored.revision);
});

describe("legacy backup staged writes", () => {
  const legacy = { investment: { sessions: [row("session.1")], activeSessionId: "session.1" } };
  function names(file: string) {
    const backup = join(join(file, ".."), `session-catalog.legacy-${FIXED_UUID}.json`);
    return { backup, staged: `${backup}.${FIXED_UUID}.tmp` };
  }

  test("an occupied temporary name fails the import without deleting it", async () => {
    const { file, store } = fixture();
    await store.apply({ projectKey: "investment", upserts: [{ id: "a", values: row("a") }] });
    const before = readFileSync(file, "utf8");
    const { staged } = names(file);
    writeFileSync(staged, "foreign");
    await expect(withFixedUuid(() => store.importLegacy(legacy))).rejects.toThrow(/EEXIST|exists/);
    expect(readFileSync(staged, "utf8")).toBe("foreign");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a backup staged file replaced before publication is not published", async () => {
    const { file, store } = fixture();
    await store.apply({ projectKey: "investment", upserts: [{ id: "a", values: row("a") }] });
    const before = readFileSync(file, "utf8");
    const { backup, staged } = names(file);
    const outcome = await withFixedUuid(() =>
      swapStagedFileAfterWrite(
        (path) => path === staged,
        "foreign",
        () => store.importLegacy(legacy),
      ),
    );
    expect(outcome.swapped).toBe(true);
    expect(String(outcome.error)).toMatch(/staged file was replaced/);
    expect(existsSync(backup)).toBe(false);
    expect(readFileSync(staged, "utf8")).toBe("foreign");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("the published backup leaves a reused temporary name alone", async () => {
    const { file, store } = fixture();
    await store.apply({ projectKey: "investment", upserts: [{ id: "a", values: row("a") }] });
    const { backup, staged } = names(file);
    const original = fs.renameSync;
    const reuse = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      original(from, to);
      if (String(from) === staged) writeFileSync(staged, "later");
    });
    try {
      await withFixedUuid(() => store.importLegacy(legacy));
    } finally {
      reuse.mockRestore();
    }
    expect(JSON.parse(readFileSync(backup, "utf8")).indices.investment).toBeDefined();
    expect(readFileSync(staged, "utf8")).toBe("later");
  });
});
