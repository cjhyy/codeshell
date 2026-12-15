import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageFile, stageFileSync } from "./staged-file.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-staged-file-"));
  roots.push(root);
  return { root, temporary: join(root, "target.json.1.tmp") };
}

const fail = (code: string) => Object.assign(new Error(code), { code });

async function handlePrototype(): Promise<FileHandle> {
  const probe = await fsp.open(fs.realpathSync("/"), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  return prototype;
}

describe("staged file failure paths", () => {
  for (const step of ["write", "fsync"] as const) {
    test(`sync: a ${step} failure followed by a close failure keeps the first error and cleans up once`, () => {
      const { temporary } = fixture();
      const { writeFileSync: write, fsyncSync, closeSync } = fs;
      let stagedFd: number | undefined;
      const closes: number[] = [];
      const hooks = [
        spyOn(fs, "writeFileSync").mockImplementation(((
          file: fs.PathOrFileDescriptor,
          ...rest: never[]
        ) => {
          if (typeof file === "number") {
            stagedFd = file;
            if (step === "write") throw fail("ENOSPC");
          }
          return write(file, ...rest);
        }) as typeof fs.writeFileSync),
        spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
          if (fd === stagedFd && step === "fsync") throw fail("EIO");
          return fsyncSync(fd);
        }) as typeof fs.fsyncSync),
        spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
          if (fd !== stagedFd) return closeSync(fd);
          closes.push(fd);
          closeSync(fd);
          throw fail("EBADF");
        }) as typeof fs.closeSync),
      ];
      let thrown: unknown;
      try {
        stageFileSync(temporary, "data", { fsync: true });
      } catch (error) {
        thrown = error;
      } finally {
        for (const hook of hooks) hook.mockRestore();
      }
      expect((thrown as NodeJS.ErrnoException).code).toBe(step === "write" ? "ENOSPC" : "EIO");
      expect(closes).toHaveLength(1);
      expect(existsSync(temporary)).toBe(false);
    });

    test(`async: a ${step} failure followed by a close failure keeps the first error and cleans up once`, async () => {
      const { temporary } = fixture();
      const prototype = await handlePrototype();
      const { writeFile, sync, close } = prototype;
      let closes = 0;
      const hooks = [
        spyOn(prototype, "writeFile").mockImplementation(async function (
          this: FileHandle,
          ...args: never[]
        ) {
          if (step === "write") throw fail("ENOSPC");
          return (writeFile as (...a: never[]) => Promise<void>).apply(this, args);
        } as FileHandle["writeFile"]),
        spyOn(prototype, "sync").mockImplementation(async function (this: FileHandle) {
          if (step === "fsync") throw fail("EIO");
          return sync.call(this);
        } as FileHandle["sync"]),
        spyOn(prototype, "close").mockImplementation(async function (this: FileHandle) {
          closes++;
          await close.call(this);
          throw fail("EBADF");
        } as FileHandle["close"]),
      ];
      let thrown: unknown;
      try {
        await stageFile(temporary, "data", { fsync: true });
      } catch (error) {
        thrown = error;
      } finally {
        for (const hook of hooks) hook.mockRestore();
      }
      expect((thrown as NodeJS.ErrnoException).code).toBe(step === "write" ? "ENOSPC" : "EIO");
      expect(closes).toBe(1);
      expect(existsSync(temporary)).toBe(false);
    });
  }

  test("sync and async: an fstat failure followed by a close failure keeps the first error and closes once", async () => {
    const { root, temporary } = fixture();
    const { openSync, fstatSync, closeSync } = fs;
    let opened: number | undefined;
    const closes: number[] = [];
    const hooks = [
      spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
        const fd = openSync(path, ...rest);
        if (String(path) === temporary) opened = fd;
        return fd;
      }) as typeof fs.openSync),
      spyOn(fs, "fstatSync").mockImplementation(((fd: number, ...rest: never[]) => {
        if (fd === opened) throw fail("EIO");
        return fstatSync(fd, ...rest);
      }) as typeof fs.fstatSync),
      spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
        closeSync(fd);
        if (fd !== opened) return;
        closes.push(fd);
        throw fail("EBADF");
      }) as typeof fs.closeSync),
    ];
    try {
      expect(() => stageFileSync(temporary, "data")).toThrow("EIO");
    } finally {
      for (const hook of hooks) hook.mockRestore();
    }
    expect(closes).toHaveLength(1);

    const asyncTemporary = join(root, "async.json.1.tmp");
    const prototype = await handlePrototype();
    const { close } = prototype;
    let asyncCloses = 0;
    const asyncHooks = [
      spyOn(prototype, "stat").mockImplementation(async () => {
        throw fail("EIO");
      }),
      spyOn(prototype, "close").mockImplementation(async function (this: FileHandle) {
        asyncCloses++;
        await close.call(this);
        throw fail("EBADF");
      } as FileHandle["close"]),
    ];
    try {
      await expect(stageFile(asyncTemporary, "data")).rejects.toThrow("EIO");
    } finally {
      for (const hook of asyncHooks) hook.mockRestore();
    }
    expect(asyncCloses).toBe(1);
  });

  test("sync and async: a close failure alone is reported and its own staged file removed", async () => {
    const { root, temporary } = fixture();
    const { closeSync } = fs;
    let opened: number | undefined;
    const { openSync } = fs;
    const hooks = [
      spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
        const fd = openSync(path, ...rest);
        if (String(path) === temporary) opened = fd;
        return fd;
      }) as typeof fs.openSync),
      spyOn(fs, "closeSync").mockImplementation(((fd: number) => {
        closeSync(fd);
        if (fd === opened) throw fail("EIO");
      }) as typeof fs.closeSync),
    ];
    try {
      expect(() => stageFileSync(temporary, "data")).toThrow("EIO");
    } finally {
      for (const hook of hooks) hook.mockRestore();
    }
    expect(existsSync(temporary)).toBe(false);

    const asyncTemporary = join(root, "async.json.1.tmp");
    const prototype = await handlePrototype();
    const { close } = prototype;
    const hook = spyOn(prototype, "close").mockImplementation(async function (this: FileHandle) {
      await close.call(this);
      throw fail("EIO");
    } as FileHandle["close"]);
    try {
      await expect(stageFile(asyncTemporary, "data")).rejects.toThrow("EIO");
    } finally {
      hook.mockRestore();
    }
    expect(existsSync(asyncTemporary)).toBe(false);
  });

  test("cleanup never removes a file that replaced the staged name after the failure", () => {
    const { temporary } = fixture();
    const { writeFileSync: write } = fs;
    const hook = spyOn(fs, "writeFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: never[]
    ) => {
      if (typeof file === "number") {
        // Another writer takes the name between our create and our failure.
        fs.renameSync(temporary, `${temporary}.moved`);
        write(temporary, "foreign");
        throw fail("ENOSPC");
      }
      return write(file, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      expect(() => stageFileSync(temporary, "data")).toThrow("ENOSPC");
    } finally {
      hook.mockRestore();
    }
    expect(readFileSync(temporary, "utf8")).toBe("foreign");
    writeFileSync(`${temporary}.moved`, "");
  });
});
