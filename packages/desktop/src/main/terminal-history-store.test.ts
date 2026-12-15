import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remoteHistoryKey, TerminalHistoryStore } from "./terminal-history-store.js";
import { swapStagedFileAfterWrite } from "../../../../tests/helpers/staged-file-faults.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-terminal-history-"));
  roots.push(root);
  const dir = join(root, "history");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const store = new TerminalHistoryStore(dir);
  return { root, dir, store, path: (key: string) => join(dir, store.fileName(key)) };
}

const isTemporary = (dir: string) => (path: string) =>
  path.startsWith(`${dir}/`) && path.endsWith(".tmp");

describe("terminal history staged writes", () => {
  test("names left by an interrupted run with the same pid are never written through", async () => {
    if (process.platform === "win32") return;
    const { root, dir, store, path } = fixture();
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside");
    const remote = `${path(remoteHistoryKey("term:remote::1"))}.remote.json`;
    // A crashed instance that had this pid left names for its whole sequence.
    for (let seq = 0; seq < 2_000; seq++) {
      for (const name of [path("key"), remote]) {
        symlinkSync(outside, `${name}.${process.pid}.${seq}.tmp`);
      }
    }
    store.saveSync("key", "sync text");
    await store.save("key", "async text");
    store.rememberRemote({ id: "term:remote::1", cwd: root, startedAt: 1 });

    expect(readFileSync(outside, "utf8")).toBe("outside");
    expect(store.load("key")?.text).toBe("async text");
    expect(JSON.parse(readFileSync(remote, "utf8")).id).toBe("term:remote::1");
    const leftovers = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toHaveLength(4_000);
  });

  test("a staged file replaced before publication is neither published nor deleted", async () => {
    const { dir, store } = fixture();
    store.saveSync("key", "before");
    for (const write of [
      () => Promise.resolve(store.saveSync("key", "sync")),
      () => store.save("key", "async"),
      () => Promise.resolve(store.rememberRemote({ id: "term:remote::2", cwd: dir, startedAt: 1 })),
    ]) {
      let staged: string | undefined;
      const outcome = await swapStagedFileAfterWrite(
        (path) => {
          if (!isTemporary(dir)(path)) return false;
          staged ??= path;
          return path === staged;
        },
        "foreign",
        write,
      );
      expect(outcome.swapped).toBe(true);
      expect(String(outcome.error)).toMatch(/staged file was replaced/);
      expect(readFileSync(staged!, "utf8")).toBe("foreign");
      rmSync(staged!);
    }
    expect(store.load("key")?.text).toBe("before");
    expect(store.loadRemote("term:remote::2", dir)).toBeNull();
  });

  test("a late async write never overwrites a newer sync save or a forgotten terminal", async () => {
    const { dir, store, path } = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = 0;
    const { open, writeFile } = fsp;
    const hold = async (file: unknown) => {
      if (isTemporary(dir)(String(file)) && held++ === 0) await gate;
    };
    const hooks = [
      spyOn(fsp, "writeFile").mockImplementation((async (file: never, ...rest: never[]) => {
        await hold(file);
        return writeFile(file, ...rest);
      }) as typeof fsp.writeFile),
      spyOn(fsp, "open").mockImplementation((async (file: never, ...rest: never[]) => {
        const handle = await open(file, ...rest);
        await hold(file);
        return handle;
      }) as typeof fsp.open),
    ];
    try {
      const late = store.save("key", "stale async");
      while (held === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      store.saveSync("key", "newer sync");
      release();
      await late;
      expect(store.load("key")?.text).toBe("newer sync");

      held = 0;
      let releaseForgotten!: () => void;
      const second = new Promise<void>((resolve) => {
        releaseForgotten = resolve;
      });
      hooks.push(
        spyOn(fsp, "writeFile").mockImplementation((async (file: never, ...rest: never[]) => {
          if (isTemporary(dir)(String(file)) && held++ === 0) await second;
          return writeFile(file, ...rest);
        }) as typeof fsp.writeFile),
      );
      const forgotten = store.save("key", "after close");
      while (held === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      store.forget("key");
      releaseForgotten();
      await forgotten;
      expect(existsSync(path("key"))).toBe(false);
    } finally {
      for (const hook of hooks) hook.mockRestore();
    }
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
