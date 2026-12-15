import { expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { open, type FileHandle } from "node:fs/promises";

/** Enlarge an actual, valid file after the reader observed its original size. */
export function growAtOpen<T>(path: string, read: () => T, suffix = " ", afterStat = 1): T {
  const inode = fs.statSync(path).ino;
  const stat = fs.fstatSync;
  let stats = 0;
  let grew = false;
  const hook = spyOn(fs, "fstatSync").mockImplementation(((
    fd: number,
    options?: { bigint?: boolean },
  ) => {
    const info = stat(fd, options as never);
    if (!grew && Number(info.ino) === inode && ++stats === afterStat) {
      grew = true;
      fs.appendFileSync(path, suffix);
    }
    return info;
  }) as typeof fs.fstatSync);
  try {
    return read();
  } finally {
    hook.mockRestore();
    expect(grew).toBe(true);
  }
}

export async function growAtOpenAsync<T>(path: string, read: () => Promise<T>): Promise<T> {
  const inode = fs.statSync(path).ino;
  const probe = await open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const stat = prototype.stat;
  let grew = false;
  const hook = spyOn(prototype, "stat").mockImplementation(async function (
    this: FileHandle,
    options?: { bigint?: boolean },
  ) {
    const info = await stat.call(this, options as never);
    if (!grew && Number(info.ino) === inode) {
      grew = true;
      fs.appendFileSync(path, " ");
    }
    return info;
  } as FileHandle["stat"]);
  try {
    return await read();
  } finally {
    hook.mockRestore();
    expect(grew).toBe(true);
  }
}

/**
 * Append `bytes` spaces to a matching regular file right after its `nth`
 * size observation (path stat/lstat, fstat or FileHandle.stat), so a reader
 * that checked the size first then reads to EOF sees a file past its limit.
 * Trailing spaces keep JSON and Markdown valid, which makes an unbounded
 * read observable as success instead of an ordinary parse failure. `via`
 * limits which stat kinds count, for files another loader inspects first.
 * `meter.readBytes` totals the bytes actually read from the matching file,
 * so a test can prove the read stopped near the limit instead of rejecting
 * only after reading the whole file.
 */
type StatKind = "statSync" | "lstatSync" | "fstatSync" | "stat" | "lstat" | "handle";

export async function growPastLimitAfterStat<T>(
  match: (path: string) => boolean,
  bytes: number,
  nth: number,
  read: () => T | Promise<T>,
  via?: readonly StatKind[],
  meter?: { readBytes: number },
): Promise<T> {
  const known = new Map<number, string>();
  const fds = new Set<number>();
  const count = (bytes: number) => {
    if (meter) meter.readBytes += bytes;
  };
  let seen = 0;
  let grew = false;
  const observe = (kind: StatKind, path: string | undefined, info: fs.Stats | fs.BigIntStats) => {
    if (grew || !info.isFile()) return;
    const ino = Number(info.ino);
    if (path !== undefined) {
      if (!match(path)) return;
      known.set(ino, path);
    } else if (!known.has(ino)) return;
    if (via && !via.includes(kind)) return;
    if (++seen !== nth) return;
    grew = true;
    fs.appendFileSync(known.get(ino)!, Buffer.alloc(bytes, 0x20));
  };
  const probe = await open(fs.realpathSync("/"), "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const handleStat = prototype.stat;
  const handleRead = prototype.read;
  const handleReadFile = prototype.readFile;
  const { statSync, lstatSync, fstatSync, openSync, readSync, readFileSync } = fs;
  const { stat, lstat, open: openHandle, readFile } = fsp;
  // Opening a matching path registers its inode without counting a size check.
  const register = (path: fs.PathLike) => {
    const name = String(path);
    if (!match(name)) return;
    try {
      known.set(Number(statSync(name).ino), name);
    } catch {
      // A missing path cannot be grown; the open itself reports the error.
    }
  };
  const hooks = [
    spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: never[]) => {
      const fd = openSync(path, ...rest);
      register(path);
      if (match(String(path))) fds.add(fd);
      return fd;
    }) as typeof fs.openSync),
    spyOn(fsp, "open").mockImplementation((async (path: fs.PathLike, ...rest: never[]) => {
      const handle = await openHandle(path, ...rest);
      register(path);
      if (match(String(path))) fds.add(handle.fd);
      return handle;
    }) as typeof fsp.open),
    spyOn(fs, "readSync").mockImplementation(((fd: number, ...rest: never[]) => {
      const bytes = readSync(fd, ...rest);
      if (fds.has(fd)) count(bytes);
      return bytes;
    }) as typeof fs.readSync),
    spyOn(fs, "readFileSync").mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: never[]
    ) => {
      const data = readFileSync(file, ...rest) as string | Buffer;
      if (typeof file === "number" ? fds.has(file) : match(String(file)))
        count(typeof data === "string" ? Buffer.byteLength(data) : data.length);
      return data;
    }) as typeof fs.readFileSync),
    spyOn(fsp, "readFile").mockImplementation((async (file: fs.PathLike, ...rest: never[]) => {
      const data = (await readFile(file, ...rest)) as string | Buffer;
      if (match(String(file)))
        count(typeof data === "string" ? Buffer.byteLength(data) : data.length);
      return data;
    }) as typeof fsp.readFile),
    spyOn(prototype, "read").mockImplementation(async function (
      this: FileHandle,
      ...args: never[]
    ) {
      const result = await (handleRead as (...a: never[]) => Promise<{ bytesRead: number }>).apply(
        this,
        args,
      );
      if (fds.has(this.fd)) count(result.bytesRead);
      return result;
    } as FileHandle["read"]),
    spyOn(prototype, "readFile").mockImplementation(async function (
      this: FileHandle,
      ...args: never[]
    ) {
      const data = (await (handleReadFile as (...a: never[]) => Promise<string | Buffer>).apply(
        this,
        args,
      )) as string | Buffer;
      if (fds.has(this.fd)) count(typeof data === "string" ? Buffer.byteLength(data) : data.length);
      return data;
    } as FileHandle["readFile"]),
    spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, options?: never) => {
      const info = statSync(path, options);
      if (info) observe("statSync", String(path), info);
      return info;
    }) as typeof fs.statSync),
    spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, options?: never) => {
      const info = lstatSync(path, options);
      if (info) observe("lstatSync", String(path), info);
      return info;
    }) as typeof fs.lstatSync),
    spyOn(fs, "fstatSync").mockImplementation(((fd: number, options?: never) => {
      const info = fstatSync(fd, options);
      observe("fstatSync", undefined, info);
      return info;
    }) as typeof fs.fstatSync),
    spyOn(fsp, "stat").mockImplementation((async (path: fs.PathLike, options?: never) => {
      const info = await stat(path, options);
      observe("stat", String(path), info);
      return info;
    }) as typeof fsp.stat),
    spyOn(fsp, "lstat").mockImplementation((async (path: fs.PathLike, options?: never) => {
      const info = await lstat(path, options);
      observe("lstat", String(path), info);
      return info;
    }) as typeof fsp.lstat),
    spyOn(prototype, "stat").mockImplementation(async function (this: FileHandle, options?: never) {
      const info = await handleStat.call(this, options);
      observe("handle", undefined, info);
      return info;
    } as FileHandle["stat"]),
  ];
  try {
    return await read();
  } finally {
    for (const hook of hooks) hook.mockRestore();
    expect(grew).toBe(true);
  }
}
