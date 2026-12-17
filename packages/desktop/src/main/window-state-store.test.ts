import { afterEach, describe, test, expect, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __setWindowStateFileForTest,
  cleanupOrphanedWindowWrites,
  loadWindowState,
  sanitizeWindowState,
  saveWindowState,
} from "./window-state-store.js";

const roots: string[] = [];

afterEach(async () => {
  __setWindowStateFileForTest(null);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Regression: loadWindowState spread the parsed file over DEFAULT with no
// validation, so a corrupt window.json (NaN/negative/wrong-typed dims) flowed
// straight into BrowserWindow (review-2026-05-30).

describe("sanitizeWindowState", () => {
  test("keeps valid values", () => {
    expect(sanitizeWindowState({ width: 1000, height: 700, x: 10, y: 20, maximized: true })).toEqual({
      width: 1000,
      height: 700,
      x: 10,
      y: 20,
      maximized: true,
    });
  });

  test("falls back to defaults for non-numeric / NaN / out-of-range dims", () => {
    expect(sanitizeWindowState({ width: "big", height: NaN })).toEqual({ width: 1180, height: 800 });
    expect(sanitizeWindowState({ width: -5, height: 999999 })).toEqual({ width: 1180, height: 800 });
  });

  test("drops invalid optional fields", () => {
    const s = sanitizeWindowState({ width: 1000, height: 700, x: "left", maximized: "yes" });
    expect(s).toEqual({ width: 1000, height: 700 });
  });

  test("handles non-object input", () => {
    expect(sanitizeWindowState(null)).toEqual({ width: 1180, height: 800 });
    expect(sanitizeWindowState("garbage")).toEqual({ width: 1180, height: 800 });
  });
});

describe("window-state persistence", () => {
  test("serializes rapid snapshots and leaves one private valid JSON file", async () => {
    const root = await mkdtemp(join(tmpdir(), "codeshell-window-state-"));
    roots.push(root);
    const file = join(root, "desktop", "window.json");
    __setWindowStateFileForTest(file);

    await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        saveWindowState({ width: 1_000 + index, height: 700 + index }),
      ),
    );
    expect(await loadWindowState()).toEqual({ width: 1_029, height: 729 });
    const raw = await readFile(file, "utf8");
    expect(() => JSON.parse(raw)).not.toThrow();
    expect((await readdir(join(root, "desktop"))).some((name) => name.endsWith(".tmp"))).toBe(
      false,
    );
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});

async function windowFixture() {
  // Startup cleanup rejects linked ancestors, and macOS tmpdir() sits under /var -> /private/var.
  const root = await mkdtemp(join(realpathSync(tmpdir()), "window-write-"));
  roots.push(root);
  const file = join(root, "window.json");
  __setWindowStateFileForTest(file);
  const initial = { width: 1024, height: 768 };
  await saveWindowState(initial);
  const next = { width: 1280, height: 720 };
  return { root, file, initial, next };
}

test("an interrupted process leaves the prior commit readable; later saves preserve its evidence", async () => {
  const { root, file, initial, next } = await windowFixture();
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import * as fs from "node:fs/promises";
    import { __setWindowStateFileForTest, saveWindowState } from ${JSON.stringify(join(import.meta.dir, "window-state-store.ts"))};
    __setWindowStateFileForTest(${JSON.stringify(file)});
    import { spyOn } from "bun:test";
    spyOn(fs, "rename").mockImplementation(async () => process.exit(77));
    await saveWindowState(${JSON.stringify(next)});
    `,
    ],
    { stderr: "pipe" },
  );
  expect(await child.exited).toBe(77);
  expect(await loadWindowState()).toEqual(initial);
  const interrupted = (await readdir(root)).filter((name) => name.endsWith(".tmp"));
  expect(interrupted).toHaveLength(1);
  const path = join(root, interrupted[0]!);
  const before = await readFile(path, "utf8");
  expect(JSON.parse(before)).toEqual(next);
  await saveWindowState({ ...next, width: 1440 });
  expect((await loadWindowState()).width).toBe(1440);
  expect(await readFile(path, "utf8")).toBe(before);
});

test("failed commit removes its own temp, preserves the old target and unblocks a queued save", async () => {
  const { root, file, initial, next } = await windowFixture();
  const other = file + ".other.tmp";
  await fs.writeFile(other, "other writer");
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const original = fs.rename;
  const rename = spyOn(fs, "rename")
    .mockImplementationOnce(async (from) => {
      entered.resolve(String(from));
      await release.promise;
      throw Error("commit failed");
    })
    .mockImplementation(original);
  try {
    const first = saveWindowState(next);
    const pending = await entered.promise;
    const second = saveWindowState({ width: 1400, height: 810 });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(initial);
    expect(JSON.parse(await readFile(pending, "utf8"))).toEqual(next);
    expect(await readFile(other, "utf8")).toBe("other writer");
    release.resolve();
    await Promise.all([first, second]);
    expect(await loadWindowState()).toEqual({ width: 1400, height: 810 });
    expect((await readdir(root)).sort()).toEqual(["window.json", "window.json.other.tmp"]);
  } finally {
    release.resolve();
    rename.mockRestore();
  }
});

test("exclusive-create collision must never remove the other writer's file", async () => {
  const { file, initial, next } = await windowFixture();
  const id = crypto.randomUUID();
  const other = `${file}.${process.pid}.${id}.tmp`;
  await fs.writeFile(other, "held");
  const uuid = spyOn(crypto, "randomUUID").mockReturnValue(id);
  try {
    await saveWindowState(next);
    expect(await loadWindowState()).toEqual(initial);
    expect(await readFile(other, "utf8")).toBe("held");
  } finally {
    uuid.mockRestore();
  }
});

test.each([false, true])(
  "a replaced temp path is no longer ours (committed %s)",
  async (commit) => {
    const { file, initial, next } = await windowFixture();
    const original = fs.rename;
    let replaced = "";
    const rename = spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      replaced = String(from);
      await original(from, commit ? to : file + ".moved");
      await fs.writeFile(from, "different owner", { flag: "wx" });
      if (!commit) throw Error("commit lost the temp");
    });
    try {
      await saveWindowState(next);
      expect(await loadWindowState()).toEqual(commit ? next : initial);
      expect(await readFile(replaced, "utf8")).toBe("different owner");
    } finally {
      rename.mockRestore();
    }
  },
);

test("a transient cleanup failure after rename fails does not strand our own temp", async () => {
  const { root, initial, next } = await windowFixture();
  const rename = spyOn(fs, "rename").mockRejectedValueOnce(Error("cannot commit"));
  const original = fs.rm;
  const remove = spyOn(fs, "rm")
    .mockRejectedValueOnce(Object.assign(Error("busy"), { code: "EBUSY" }))
    .mockImplementation(original);
  try {
    await saveWindowState(next);
    expect(await loadWindowState()).toEqual(initial);
    expect(await readdir(root)).toEqual(["window.json"]);
  } finally {
    remove.mockRestore();
    rename.mockRestore();
  }
});

test("a partial write closes its handle and discards only its own temporary file", async () => {
  const { root, initial, next } = await windowFixture();
  const open = fs.open;
  let partial = false;
  const probe = spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    handle.writeFile = async () => {
      await handle.write("{");
      partial = true;
      throw Object.assign(Error("full"), { code: "ENOSPC" });
    };
    return handle;
  });
  try {
    await saveWindowState(next);
    expect(partial).toBe(true);
    expect(await loadWindowState()).toEqual(initial);
    expect(await readdir(root)).toEqual(["window.json"]);
  } finally {
    probe.mockRestore();
  }
});

test("cleanup rechecks ownership when a busy file is replaced between retries", async () => {
  const { file, next } = await windowFixture();
  let replaced = "";
  const rename = fs.rename;
  const commit = spyOn(fs, "rename").mockRejectedValueOnce(Error("cannot commit"));
  const remove = fs.rm;
  const busy = spyOn(fs, "rm")
    .mockImplementationOnce(async (name) => {
      replaced = String(name);
      await rename(name, file + ".held");
      await fs.writeFile(name, "new writer", { flag: "wx" });
      throw Object.assign(Error("busy"), { code: "EBUSY" });
    })
    .mockImplementation(remove);
  try {
    await saveWindowState(next);
    expect(await readFile(replaced, "utf8")).toBe("new writer");
  } finally {
    busy.mockRestore();
    commit.mockRestore();
  }
});

describe("orphaned window writes at startup", () => {
  function candidate(target: string, pid: string | number) {
    return `${target}.${pid}.${crypto.randomUUID()}.tmp`;
  }

  const privateFile = (path: string) => fs.writeFile(path, "partial", { mode: 0o600, flag: "wx" });
  const missing = () => {
    throw Object.assign(Error("exited"), { code: "ESRCH" });
  };

  test("only exact private single-link files with a confirmed dead writer qualify", async () => {
    const { root, file, initial } = await windowFixture();
    const dead = process.pid + 1;
    const denied = dead + 1;
    const unknown = dead + 2;
    const id = "ad0c8340-7e78-4e35-a31d-3599499437c6";
    const kept = [
      candidate(file, process.pid),
      candidate(file, denied),
      candidate(file, unknown),
      candidate(file + ".backup", dead),
      candidate(file, dead) + ".extra",
      `${file}.${dead}.${id.toUpperCase()}.tmp`,
      `${file}.${dead}.${id.slice(0, 14)}5${id.slice(15)}.tmp`,
      `${file}.${dead}.${id.slice(0, 19)}c${id.slice(20)}.tmp`,
      ...["0", "00", "01", "-1", "+1", "1.5", "1e3", "2147483648", "9007199254740993"].map((pid) =>
        candidate(file, pid),
      ),
    ];
    await Promise.all(kept.map(privateFile));
    await fs.mkdir(candidate(file, dead));
    const hard = candidate(file, dead);
    await privateFile(hard);
    await fs.link(hard, hard + ".link");
    if (process.platform !== "win32") {
      await privateFile(candidate(file, dead) + "\n");
      await fs.symlink(file, candidate(file, dead));
      const shared = candidate(file, dead);
      await privateFile(shared);
      await fs.chmod(shared, 0o644);
    }
    const before = (await fs.readdir(root)).sort();
    const orphan = candidate(file, dead);
    await privateFile(orphan);
    const probes = spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === denied) throw Object.assign(Error("denied"), { code: "EPERM" });
      if (pid === unknown) throw Error("unavailable");
      return missing();
    });
    try {
      await cleanupOrphanedWindowWrites();
      if (!process.geteuid) {
        expect(await readFile(orphan, "utf8")).toBe("partial");
        expect(probes).not.toHaveBeenCalled();
        return;
      }
      expect((await fs.readdir(root)).sort()).toEqual(before);
      expect(await loadWindowState()).toEqual(initial);
      expect(new Set(probes.mock.calls.map(([pid]) => pid))).toEqual(
        new Set([dead, denied, unknown]),
      );
      expect(probes.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    } finally {
      probes.mockRestore();
    }
  });

  test("unknown or foreign ownership leaves the candidate alone without creating window.json", async () => {
    const { root, file } = await windowFixture();
    await fs.unlink(file);
    const foreign = candidate(file, process.pid + 1);
    const inaccessible = candidate(file, process.pid + 2);
    await Promise.all([privateFile(foreign), privateFile(inaccessible)]);
    const before = (await fs.readdir(root)).sort();
    const lstat = fs.lstat;
    const inspect = spyOn(fs, "lstat").mockImplementation(async (name, options) => {
      if (name === inaccessible) throw Object.assign(Error("denied"), { code: "EACCES" });
      const info = await lstat(name, options);
      if (name === foreign) Object.assign(info, { uid: BigInt(info.uid) + 1n });
      return info;
    });
    const probe = spyOn(process, "kill").mockImplementation(missing);
    try {
      await cleanupOrphanedWindowWrites();
      expect((await fs.readdir(root)).sort()).toEqual(before);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      probe.mockRestore();
      inspect.mockRestore();
    }
  });

  test.skipIf(!process.geteuid)(
    "a busy orphan is rechecked for replacement, new links and pid reuse before retry",
    async () => {
      const { file } = await windowFixture();
      const pid = process.pid + 1;
      const replaced = candidate(file, pid);
      const linked = candidate(file, pid);
      const reused = candidate(file, pid + 1);
      const denied = candidate(file, pid);
      const transient = candidate(file, pid);
      const files = [replaced, linked, reused, denied, transient];
      await Promise.all(files.map(privateFile));
      const attempts = new Set<string>();
      const probe = spyOn(process, "kill").mockImplementation((writer) => {
        if (writer === pid + 1 && attempts.has(reused)) return true;
        return missing();
      });
      const remove = fs.rm;
      const busy = spyOn(fs, "rm").mockImplementation(async (path) => {
        const name = String(path);
        if (name === denied) throw Object.assign(Error("denied"), { code: "EACCES" });
        if (attempts.has(name)) return remove(name);
        attempts.add(name);
        if (name === replaced) {
          await fs.rename(name, file + ".held");
          await fs.writeFile(name, "new writer", { mode: 0o600, flag: "wx" });
        }
        if (name === linked) await fs.link(name, file + ".link");
        throw Object.assign(Error("busy"), { code: "EBUSY" });
      });
      try {
        await cleanupOrphanedWindowWrites();
        expect(await readFile(replaced, "utf8")).toBe("new writer");
        for (const path of [linked, reused, denied])
          expect(await readFile(path, "utf8")).toBe("partial");
        await expect(fs.lstat(transient)).rejects.toMatchObject({ code: "ENOENT" });
        expect(busy.mock.calls.filter(([name]) => name === transient)).toHaveLength(2);
      } finally {
        busy.mockRestore();
        probe.mockRestore();
      }
    },
  );

  test("missing, inaccessible and linked directories never create or overwrite state", async () => {
    const { root, file, initial } = await windowFixture();
    __setWindowStateFileForTest(join(root, "missing", "window.json"));
    await cleanupOrphanedWindowWrites();
    expect(await fs.readdir(root)).toEqual(["window.json"]);
    __setWindowStateFileForTest(file);
    const orphan = candidate(file, process.pid + 1);
    await privateFile(orphan);
    const probe = spyOn(process, "kill").mockImplementation(missing);
    const denied = spyOn(fs, "readdir").mockRejectedValueOnce(
      Object.assign(Error("denied"), { code: "EACCES" }),
    );
    try {
      await cleanupOrphanedWindowWrites();
      if (process.platform !== "win32") {
        const alias = join(root, "alias");
        await fs.symlink(root, alias);
        __setWindowStateFileForTest(join(alias, "window.json"));
        await cleanupOrphanedWindowWrites();
        const directory = join(root, "desktop");
        await fs.mkdir(directory);
        const nested = candidate(join(directory, "window.json"), process.pid + 1);
        await privateFile(nested);
        __setWindowStateFileForTest(join(alias, "desktop", "window.json"));
        await cleanupOrphanedWindowWrites();
        expect(await readFile(nested, "utf8")).toBe("partial");
        __setWindowStateFileForTest(file);
      }
      expect(await readFile(orphan, "utf8")).toBe("partial");
      expect(await loadWindowState()).toEqual(initial);
    } finally {
      denied.mockRestore();
      probe.mockRestore();
    }
  });
});
