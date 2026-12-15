import { afterEach, describe, test, expect, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __setWindowStateFileForTest,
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
  const root = await mkdtemp(join(tmpdir(), "window-write-"));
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
