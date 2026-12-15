import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionCatalogStore } from "./session-catalog-store";
import type { SessionSummary } from "../shared/session-catalog";
import {
  FIXED_UUID,
  swapStagedFileAfterWrite,
  withFixedUuid,
} from "../../../../tests/helpers/staged-file-faults.js";

// v0.12 readers reject any row carrying these fields; see session-catalog-store.ts.
const NEW_FIELD_CASES: Array<[string, Partial<SessionSummary>]> = [
  ["default model", { modelSource: "default" }],
  ["no digital human", { profileChoice: { kind: "none" } }],
  [
    "named digital human",
    {
      profileChoice: { kind: "profile", name: "pm" },
      workspaceProfile: "pm",
      modelSource: "profile",
    },
  ],
  ["inherited digital human", { profileChoice: { kind: "inherit" } }],
];
const SNAPSHOT_PREFIX = "session-catalog.v0.12-readable.";

const directories: string[] = [];
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-catalog-old-reader-"));
  directories.push(directory);
  const file = join(directory, "session-catalog.json");
  return { directory, file };
}
function row(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: id, createdAt: 1, updatedAt: 2, ...extra };
}
function snapshots(directory: string): string[] {
  return readdirSync(directory)
    .filter((name) => name.startsWith(SNAPSHOT_PREFIX))
    .sort();
}
/** Mirrors the only difference between the v0.12 and current row validators. */
function oldReaderAccepts(text: string): boolean {
  const file = JSON.parse(text);
  return Object.values(file.indices as Record<string, { sessions: object[] }>).every((index) =>
    index.sessions.every((entry) => !("profileChoice" in entry) && !("modelSource" in entry)),
  );
}
/**
 * Writes the catalog exactly as an existing v0.12 installation leaves it: two
 * projects, a tombstone and a completed legacy migration, with no creation stamp.
 */
function writeOldInstallation(file: string): Buffer {
  const catalog = {
    version: 1,
    revision: 7,
    indices: {
      stable: { sessions: [row("stable")], activeSessionId: "stable" },
      changed: { sessions: [row("changed"), row("gone-later")], activeSessionId: null },
    },
    deletedSessionIds: { changed: ["deleted-before"] },
    legacyMigration: { completedAt: 5, backupFile: "/synthetic/legacy.json" },
  };
  writeFileSync(file, `${JSON.stringify(catalog, null, 2)}\n`, { mode: 0o600 });
  return readFileSync(file);
}
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("SessionCatalogStore v0.12-readable snapshot", () => {
  for (const [name, fields] of NEW_FIELD_CASES)
    test(`keeps the old index bytes before the first ${name} write`, async () => {
      const { directory, file } = fixture();
      const original = writeOldInstallation(file);
      const store = new SessionCatalogStore({ file });
      await store.load();
      store.snapshotSync();
      await store.apply({
        projectKey: "changed",
        upserts: [{ id: "changed", values: { title: "compatible rename" } }],
      });
      expect(snapshots(directory)).toEqual([]);
      const beforeNewFields = readFileSync(file);
      expect(beforeNewFields).not.toEqual(original);

      const after = await store.apply({
        projectKey: "changed",
        upserts: [{ id: "changed", values: fields }],
      });
      expect(after.indices.changed.sessions.find((s) => s.id === "changed")).toMatchObject(fields);
      expect(oldReaderAccepts(readFileSync(file, "utf8"))).toBe(false);
      const [snapshot, ...extra] = snapshots(directory);
      expect(extra).toEqual([]);
      expect(snapshot).toMatch(/^session-catalog\.v0\.12-readable\.r8\.[0-9a-f]{16}\.json$/);
      const saved = readFileSync(join(directory, snapshot));
      expect(saved).toEqual(beforeNewFields);
      expect(oldReaderAccepts(saved.toString("utf8"))).toBe(true);
      const parsed = JSON.parse(saved.toString("utf8"));
      expect(Object.keys(parsed.indices).sort()).toEqual(["changed", "stable"]);
      expect(parsed.deletedSessionIds).toEqual({ changed: ["deleted-before"] });
      expect(parsed.legacyMigration).toEqual({
        completedAt: 5,
        backupFile: "/synthetic/legacy.json",
      });
      expect(statSync(join(directory, snapshot)).mode & 0o777).toBe(0o600);

      // Later new-field and compatible writes, including after a restart, add nothing.
      const restarted = new SessionCatalogStore({ file });
      await restarted.apply({
        projectKey: "stable",
        upserts: [{ id: "stable", values: { modelSource: "session", title: "x" } }],
      });
      await restarted.apply({ projectKey: "changed", deletedSessionIds: ["gone-later"] });
      expect(snapshots(directory)).toEqual([snapshot]);
      expect(readFileSync(join(directory, snapshot))).toEqual(beforeNewFields);
    });

  test("reads, compatible writes and fresh installs never create a snapshot", async () => {
    const { directory, file } = fixture();
    const store = new SessionCatalogStore({ file });
    await store.load();
    expect(store.snapshotSync()).toEqual({ revision: 0, indices: {} });
    await store.importLegacy({});
    await store.apply({
      projectKey: "p",
      upserts: [{ id: "draft", values: row("draft", { pendingFirstRun: true }) }],
    });
    await store.apply({
      projectKey: "p",
      upserts: [{ id: "draft", values: { modelSource: "default" } }],
    });
    await new SessionCatalogStore({ file }).apply({
      projectKey: "q",
      upserts: [{ id: "n", values: row("n", { profileChoice: { kind: "none" } }) }],
    });
    expect(snapshots(directory)).toEqual([]);

    const { directory: oldDirectory, file: oldFile } = fixture();
    writeOldInstallation(oldFile);
    const old = new SessionCatalogStore({ file: oldFile });
    await old.load();
    old.snapshotSync();
    await old.apply({
      projectKey: "stable",
      upserts: [{ id: "stable", values: { pinned: true } }],
    });
    await old.apply({ projectKey: "stable", activeSessionId: null });
    expect(snapshots(oldDirectory)).toEqual([]);
  });

  test("a file rewritten by an old writer loses the fresh-install stamp and is protected", async () => {
    const { directory, file } = fixture();
    const store = new SessionCatalogStore({ file });
    await store.apply({ projectKey: "p", upserts: [{ id: "s", values: row("s") }] });
    // An old writer re-serializes only the fields it knows.
    const rewritten = JSON.parse(readFileSync(file, "utf8"));
    const { version, revision, indices, deletedSessionIds } = rewritten;
    writeFileSync(
      file,
      `${JSON.stringify({ version, revision: revision + 1, indices, deletedSessionIds }, null, 2)}\n`,
    );
    const oldBytes = readFileSync(file);
    await store.apply({
      projectKey: "p",
      upserts: [{ id: "s", values: { modelSource: "default" } }],
    });
    const [snapshot] = snapshots(directory);
    expect(readFileSync(join(directory, snapshot))).toEqual(oldBytes);
  });

  test("importing legacy rows into a fresh catalog keeps them protectable", async () => {
    const { directory, file } = fixture();
    const store = new SessionCatalogStore({ file, now: () => 9 });
    await store.importLegacy({ p: { sessions: [row("old")], activeSessionId: null } });
    const imported = readFileSync(file);
    const marker = JSON.parse(imported.toString("utf8")).legacyMigration;
    const legacyBackup = readFileSync(marker.backupFile);
    await store.apply({
      projectKey: "p",
      upserts: [{ id: "old", values: { modelSource: "default" } }],
    });
    const [snapshot] = snapshots(directory);
    expect(readFileSync(join(directory, snapshot))).toEqual(imported);
    expect(readFileSync(marker.backupFile)).toEqual(legacyBackup);
  });

  test("legacy rows that already carry new fields are protected through commitLegacy", async () => {
    const { directory, file } = fixture();
    const original = writeOldInstallation(file);
    const raw = JSON.parse(original.toString("utf8"));
    delete raw.legacyMigration;
    writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    const withoutMarker = readFileSync(file);
    const store = new SessionCatalogStore({ file, now: () => 9 });
    await store.commitLegacy({
      other: { sessions: [row("x", { modelSource: "default" })], activeSessionId: null },
    });
    const [snapshot] = snapshots(directory);
    expect(readFileSync(join(directory, snapshot))).toEqual(withoutMarker);
  });

  test("an index that is already unreadable by v0.12 is never labelled readable", async () => {
    const { directory, file } = fixture();
    writeOldInstallation(file);
    const raw = JSON.parse(readFileSync(file, "utf8"));
    raw.indices.stable.sessions[0].modelSource = "default";
    writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`);
    const store = new SessionCatalogStore({ file });
    await store.apply({
      projectKey: "changed",
      upserts: [{ id: "changed", values: { profileChoice: { kind: "none" } } }],
    });
    expect(snapshots(directory)).toEqual([]);
  });

  test("a failed snapshot leaves the old index untouched, publishes nothing and can be retried", async () => {
    const { directory, file } = fixture();
    const original = writeOldInstallation(file);
    const store = new SessionCatalogStore({ file });
    const published: number[] = [];
    store.onChanged((snapshot) => published.push(snapshot.revision));
    let claims = 0;
    const link = spyOn(fs, "linkSync").mockImplementation(() => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    try {
      await expect(
        store.commitPatch(
          {
            projectKey: "changed",
            upserts: [{ id: "changed", values: { modelSource: "default" } }],
          },
          () => {
            claims++;
          },
        ),
      ).rejects.toThrow("disk full");
    } finally {
      link.mockRestore();
    }
    expect(claims).toBe(1);
    expect(published).toEqual([]);
    expect(readFileSync(file)).toEqual(original);
    expect(readdirSync(directory)).toEqual(["session-catalog.json"]);

    await store.apply({
      projectKey: "changed",
      upserts: [{ id: "changed", values: { modelSource: "default" } }],
    });
    expect(published).toEqual([8]);
    const [snapshot] = snapshots(directory);
    expect(readFileSync(join(directory, snapshot))).toEqual(original);
  });

  test("a failed catalog write after the snapshot reuses that snapshot on retry", async () => {
    const { directory, file } = fixture();
    const original = writeOldInstallation(file);
    const store = new SessionCatalogStore({ file });
    const rename = spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("catalog write failed"), { code: "EIO" });
    });
    try {
      await expect(
        store.apply({
          projectKey: "changed",
          upserts: [{ id: "changed", values: { modelSource: "default" } }],
        }),
      ).rejects.toThrow("catalog write failed");
    } finally {
      rename.mockRestore();
    }
    expect(readFileSync(file)).toEqual(original);
    const first = snapshots(directory);
    expect(first).toHaveLength(1);
    const kept = statSync(join(directory, first[0])).ino;

    await new SessionCatalogStore({ file }).apply({
      projectKey: "changed",
      upserts: [{ id: "changed", values: { modelSource: "default" } }],
    });
    expect(snapshots(directory)).toEqual(first);
    expect(statSync(join(directory, first[0])).ino).toBe(kept);
    expect(readFileSync(join(directory, first[0]))).toEqual(original);
  });

  test("an unrelated file at the snapshot name is not overwritten", async () => {
    const { directory, file } = fixture();
    const original = writeOldInstallation(file);
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(original).digest("hex").slice(0, 16);
    const occupied = join(directory, `${SNAPSHOT_PREFIX}r7.${hash}.json`);
    writeFileSync(occupied, "someone else's file");
    await new SessionCatalogStore({ file }).apply({
      projectKey: "changed",
      upserts: [{ id: "changed", values: { modelSource: "default" } }],
    });
    expect(readFileSync(occupied, "utf8")).toBe("someone else's file");
    const created = snapshots(directory).filter((name) => join(directory, name) !== occupied);
    expect(created).toHaveLength(1);
    expect(readFileSync(join(directory, created[0]))).toEqual(original);
  });

  test("concurrent instances create exactly one snapshot of the last old-readable state", async () => {
    const { directory, file } = fixture();
    const original = writeOldInstallation(file);
    const stores = [0, 1, 2].map(() => new SessionCatalogStore({ file }));
    await Promise.all(
      stores.map((store, n) =>
        store.apply({
          projectKey: n === 0 ? "stable" : "changed",
          upserts: [
            {
              id: n === 0 ? "stable" : "changed",
              values: n === 2 ? { profileChoice: { kind: "none" } } : { modelSource: "default" },
            },
          ],
        }),
      ),
    );
    const [snapshot, ...extra] = snapshots(directory);
    expect(extra).toEqual([]);
    expect(readFileSync(join(directory, snapshot))).toEqual(original);
  });
});

describe("v0.12-readable snapshot staging", () => {
  const isStaged = (path: string) =>
    path.includes(`/${SNAPSHOT_PREFIX}`) && path.endsWith(`.${FIXED_UUID}.tmp`);

  test("a snapshot staged file replaced before linking is neither kept nor deleted", async () => {
    const { directory, file } = fixture();
    const before = writeOldInstallation(file);
    const store = new SessionCatalogStore({ file, now: () => 1000 });
    let stagedName: string | undefined;
    const outcome = await withFixedUuid(() =>
      swapStagedFileAfterWrite(
        (path) => {
          if (!isStaged(path)) return false;
          stagedName = path;
          return true;
        },
        "foreign",
        () =>
          store.apply({
            projectKey: "changed",
            upserts: [{ id: "changed", values: { modelSource: "default" } }],
          }),
      ),
    );
    expect(outcome.swapped).toBe(true);
    expect(String(outcome.error)).toMatch(/staged file was replaced/);
    expect(snapshots(directory).filter((name) => name.endsWith(".json"))).toEqual([]);
    expect(readFileSync(stagedName!, "utf8")).toBe("foreign");
    expect(readFileSync(file)).toEqual(before);
  });

  test("an occupied snapshot temporary name fails without deleting it", async () => {
    const { directory, file } = fixture();
    const before = writeOldInstallation(file);
    const store = new SessionCatalogStore({ file, now: () => 1000 });
    // Learn the deterministic staged name from a first, swapped-free attempt.
    let stagedName: string | undefined;
    const original = fs.openSync;
    const probe = spyOn(fs, "openSync").mockImplementation(((
      path: fs.PathLike,
      ...rest: never[]
    ) => {
      if (isStaged(String(path)) && stagedName === undefined) {
        stagedName = String(path);
        writeFileSync(stagedName, "foreign");
      }
      return original(path, ...rest);
    }) as typeof fs.openSync);
    try {
      await expect(
        withFixedUuid(() =>
          store.apply({
            projectKey: "changed",
            upserts: [{ id: "changed", values: { modelSource: "default" } }],
          }),
        ),
      ).rejects.toThrow(/EEXIST|exists/);
    } finally {
      probe.mockRestore();
    }
    expect(readFileSync(stagedName!, "utf8")).toBe("foreign");
    expect(snapshots(directory).filter((name) => name.endsWith(".json"))).toEqual([]);
    expect(readFileSync(file)).toEqual(before);
  });
});
