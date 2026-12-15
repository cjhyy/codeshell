import { expect, test } from "bun:test";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { createCodexThreadWriter } from "./codex-thread-writer.js";
import { RoomWriterOccupiedError } from "./room-process-owner.js";

test("an unbound process can atomically claim its confirmed thread across home and cwd aliases", async () => {
  const directory = mkdtempSync(join(tmpdir(), "codeshell-codex-thread-"));
  const processes: ChildProcess[] = [];
  const launch = (
    writer: ReturnType<typeof createCodexThreadWriter>,
    cwd: string,
    home: string,
    thread?: string,
  ) => {
    const child = writer.launch(
      realpathSync(process.execPath),
      ["-e", "process.stdout.write('ready:' + process.execPath); setInterval(() => {}, 1000)"],
      { cwd, env: { ...process.env, CODEX_HOME: home } },
      thread,
    );
    processes.push(child);
    return child;
  };
  try {
    const actual = join(directory, "codex");
    const alias = join(directory, "store-alias");
    const other = join(directory, "distinct-store");
    const sharedRollouts = join(directory, "shared-rollouts");
    mkdirSync(join(actual, "sessions"), { recursive: true });
    mkdirSync(other);
    mkdirSync(sharedRollouts);
    symlinkSync(join(actual, "sessions"), join(sharedRollouts, "sessions"), "junction");
    symlinkSync(actual, alias, "junction");
    const root = join(directory, "writers");
    const pending = createCodexThreadWriter(root);
    const child = launch(pending, directory, actual);
    const [ready] = await once(child.stdout!, "data");
    expect(String(ready)).toBe("ready:" + realpathSync(process.execPath));
    const otherPending = createCodexThreadWriter(root);
    launch(otherPending, directory, alias);
    expect(readdirSync(join(root, "provisional")).filter(path => path.endsWith(".owner"))).toHaveLength(2);
    pending.bind("original");
    pending.assertCurrent("original");
    const probe = createCodexThreadWriter(root);
    const scope = { cwd: directory, env: { CODEX_HOME: alias } };
    expect(() => probe.assertAvailable!("original", scope)).toThrow(RoomWriterOccupiedError);
    probe.assertAvailable!("different", scope);
    pending.assertCurrent("original");
    expect(() => pending.bind("different")).toThrow("identity changed");
    expect(() => otherPending.bind("original")).toThrow(RoomWriterOccupiedError);
    expect(() => launch(createCodexThreadWriter(root), actual, alias, "original")).toThrow(
      RoomWriterOccupiedError,
    );
    expect(() => launch(createCodexThreadWriter(root), actual, sharedRollouts, "original")).toThrow(
      RoomWriterOccupiedError,
    );
    const separateThread = createCodexThreadWriter(root);
    launch(separateThread, directory, alias, "other");
    separateThread.assertCurrent("other");
    const separateStore = createCodexThreadWriter(root);
    launch(separateStore, actual, other, "original");
    separateStore.assertCurrent("original");

    const ended = once(child, "exit");
    child.kill();
    await ended;
    probe.assertAvailable!("original", scope);
    const successor = createCodexThreadWriter(root);
    launch(successor, directory, alias, "original");
    successor.assertCurrent("original");
    expect(() => pending.assertCurrent("original")).toThrow(RoomWriterOccupiedError);
  } finally {
    await Promise.all(processes.map(async (child) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }));
    rmSync(directory, { recursive: true, force: true });
  }
});

async function withStorageFixture(
  run: (
    root: string,
    launch: (cwd: string | URL, home: string | undefined, userHome?: string) => ChildProcess,
  ) => void | Promise<void>,
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "codeshell-storage-path-")));
  const writers = join(root, "writers");
  const processes: ChildProcess[] = [];
  try {
    await run(root, (cwd, home, userHome = root) => {
      const child = createCodexThreadWriter(writers).launch(
        realpathSync(process.execPath),
        ["-e", "setInterval(() => {}, 1000)"],
        { cwd, env: { ...process.env, CODEX_HOME: home, HOME: userHome, USERPROFILE: userHome } },
        "original",
      );
      processes.push(child);
      return child;
    });
  } finally {
    await Promise.all(
      processes.map(async (child) => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }),
    );
    rmSync(root, { recursive: true, force: true });
  }
}

const posixTest = process.platform === "win32" ? test.skip : test;

posixTest.each(["string", "file URL"])(
  "a relative store uses the physical cwd when the launcher receives a %s",
  async (kind) => {
    await withStorageFixture((root, launch) => {
      const store = join(root, ".codex");
      const deep = join(root, "layer", "deep");
      mkdirSync(deep, { recursive: true });
      mkdirSync(join(store, "sessions"), { recursive: true });
      mkdirSync(join(root, "other-store", "sessions"), { recursive: true });
      symlinkSync(store, join(root, "layer", "other-store"), "dir");
      const alias = join(root, "other-cwd");
      symlinkSync(deep, alias, "dir");
      launch(root, store);
      expect(() => launch(kind === "string" ? alias : pathToFileURL(alias), "../other-store"))
        .toThrow(RoomWriterOccupiedError);
    });
  },
);

posixTest.each(["relative", "absolute", "default home"])(
  "resolves links before parent segments in the %s path with an uncreated tail",
  async (kind) => {
    await withStorageFixture((root, launch) => {
      const deep = join(root, "layer", "deep");
      mkdirSync(deep, { recursive: true });
      symlinkSync(deep, join(root, "via"), "dir");
      const physicalHome = join(root, "layer", "new-home");
      launch(root, kind === "default home" ? join(physicalHome, ".codex") : physicalHome);
      const path = (kind === "relative" ? "via" : join(root, "via")) + "/../new-home";
      expect(() => kind === "default home" ? launch(root, undefined, path) : launch(root, path))
        .toThrow(RoomWriterOccupiedError);
      expect(existsSync(physicalHome)).toBe(false);
    });
  },
);

posixTest("declines unresolved storage paths before creating any writer claim", async () => {
  await withStorageFixture((root, launch) => {
    symlinkSync(join(root, "missing"), join(root, "dangling"), "dir");
    symlinkSync(join(root, "loop"), join(root, "loop"), "dir");
    writeFileSync(join(root, "file"), "fixture");
    for (const home of ["dangling/../valid", "loop/../valid", "file/../valid", "missing/../valid"]) {
      expect(() => launch(root, home)).toThrow();
      expect(existsSync(join(root, "writers"))).toBe(false);
    }
    expect(() => launch(join(root, "nonexistent-cwd"), join(root, "valid"))).toThrow();
    expect(existsSync(join(root, "writers"))).toBe(false);
  });
});
