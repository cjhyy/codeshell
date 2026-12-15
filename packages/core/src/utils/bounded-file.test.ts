import * as fs from "node:fs";
import { open } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readBoundedRegularFile,
  readDescriptorInto,
  readBoundedHandleText,
} from "./bounded-file.js";

test("bounded reads allow an exact byte limit and reject an additional byte", () => {
  const directory = mkdtempSync(join(tmpdir(), "bounded-file-"));
  try {
    const file = join(directory, "state");
    writeFileSync(file, "中文");
    expect(readBoundedRegularFile(file, 6).toString("utf8")).toBe("中文");
    expect(() => readBoundedRegularFile(file, 5)).toThrow("bounded regular file");
    writeFileSync(file, "");
    expect(readBoundedRegularFile(file, 0)).toHaveLength(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a positional fill handles short reads and EOF without moving the descriptor", () => {
  const directory = mkdtempSync(join(tmpdir(), "descriptor-fill-"));
  const path = join(directory, "text");
  writeFileSync(path, "abcdef");
  const fd = fs.openSync(path, "r");
  const read = fs.readSync;
  const hook = spyOn(fs, "readSync").mockImplementation(((
    file: number,
    data: Buffer,
    offset: number,
    length: number,
    pos: number | null,
  ) => read(file, data, offset, Math.min(length, 2), pos)) as typeof fs.readSync);
  try {
    const buffer = Buffer.alloc(8);
    expect(readDescriptorInto(fd, buffer, 0)).toBe(6);
    expect(buffer.subarray(0, 6).toString()).toBe("abcdef");
    expect(readDescriptorInto(fd, buffer)).toBe(6);
    expect(readDescriptorInto(fd, buffer)).toBe(0);
  } finally {
    hook.mockRestore();
    fs.closeSync(fd);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an async read joins split UTF-8 and never reads past the overflow probe", async () => {
  const directory = mkdtempSync(join(tmpdir(), "async-bounded-"));
  const path = join(directory, "text");
  try {
    for (const extra of ["界", "界more"]) {
      writeFileSync(path, "a");
      const handle = await open(path, "r");
      const read = handle.read.bind(handle);
      let seen = 0;
      const hook = spyOn(handle, "read").mockImplementation((async (
        data: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        const result = await read(data, offset, Math.min(1, length), position);
        if (!seen) fs.appendFileSync(path, extra);
        seen += result.bytesRead;
        return result;
      }) as typeof handle.read);
      try {
        const promise = readBoundedHandleText(handle, 4, "too large");
        if (extra === "界") expect(await promise).toBe("a界");
        else await expect(promise).rejects.toThrow("too large");
        expect(seen).toBe(extra === "界" ? 4 : 5);
      } finally {
        hook.mockRestore();
        await handle.close();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

if (process.platform !== "win32")
  test("rejects a FIFO without opening it for a blocking read", () => {
    const directory = mkdtempSync(join(tmpdir(), "bounded-fifo-"));
    try {
      const path = join(directory, "pipe");
      execFileSync("mkfifo", [path]);
      expect(() => readBoundedRegularFile(path, 1024)).toThrow(/regular file/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
