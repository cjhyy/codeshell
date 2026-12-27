import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./file-mutex.js";
import { writeUserFile } from "./user-file.js";

const before = "content the user had before\n";
const after = "new content\n";

let dir: string;
let file: string;
const spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "user-file-"));
  file = join(dir, "notes.txt");
  fs.writeFileSync(file, before);
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = () => fs.readFileSync(file, "utf8");
const inode = () => fs.statSync(file).ino;
const failure = (code: string) => Object.assign(new Error(`${code}: injected`), { code });

/** Make the numbered writes stop half-way, counting from the first one. */
function failWrites(...failing: number[]): void {
  const write = fs.writeSync;
  let count = 0;
  spies.push(
    spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Buffer) => {
      count += 1;
      if (!failing.includes(count)) return write(fd, data, 0, data.length, 0);
      write(fd, data, 0, 4, 0);
      throw failure("ENOSPC");
    }) as typeof fs.writeSync),
  );
}

/** What a FAT volume does on macOS: a file gets another number with its first content. */
function numberFilesByContent(): void {
  const { fstatSync, lstatSync } = fs;
  const renumber = <T extends { size: bigint; ino: bigint } | undefined>(info: T): T => {
    if (info?.size === 0n) info.ino = -1n;
    return info;
  };
  const options = { bigint: true, throwIfNoEntry: false } as const;
  spies.push(
    spyOn(fs, "fstatSync").mockImplementation(((fd: number) =>
      renumber(fstatSync(fd, options))) as typeof fs.fstatSync),
    spyOn(fs, "lstatSync").mockImplementation(((path: string) =>
      renumber(lstatSync(path, options))) as typeof fs.lstatSync),
  );
}

describe.each([
  ["writeUserFile", writeUserFile],
  ["writeFileAtomic", writeFileAtomic],
])("%s on a FAT volume", (_name, write) => {
  beforeEach(numberFilesByContent);

  test("swaps the new content in and leaves nothing else behind", () => {
    const old = inode();
    write(file, after);
    expect(read()).toBe(after);
    expect(inode()).not.toBe(old);
    expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
  });

  test.each(["notes.txt", "created.txt"])("takes back what it wrote for %s", (name) => {
    failWrites(1);
    const writeFile = fs.writeFileSync;
    spies.push(
      spyOn(fs, "writeFileSync").mockImplementation((target) => {
        writeFile(target, "part");
        throw failure("ENOSPC");
      }),
    );
    expect(() => write(join(dir, name), after)).toThrow("ENOSPC: injected");
    expect(read()).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
  });
});

describe("writeUserFile", () => {
  test("swaps the new content in and leaves nothing else behind", () => {
    const old = inode();
    writeUserFile(file, after);
    expect(read()).toBe(after);
    expect(inode()).not.toBe(old);
    expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
  });

  test("a file with a second name keeps being the same file", () => {
    const other = join(dir, "second-name.txt");
    fs.linkSync(file, other);
    writeUserFile(file, after);
    expect(fs.readFileSync(other, "utf8")).toBe(after);
    expect(inode()).toBe(fs.statSync(other).ino);
    expect(fs.readdirSync(dir).sort()).toEqual(["notes.txt", "second-name.txt"]);
  });

  test("writes in place when the directory takes no new file", () => {
    const old = inode();
    const open = fs.openSync;
    spies.push(
      spyOn(fs, "openSync").mockImplementation(((path: string, ...rest: [number, number]) => {
        if (path.endsWith(".tmp")) throw failure("EACCES");
        return open(path, ...rest);
      }) as typeof fs.openSync),
    );
    writeUserFile(file, after);
    expect(read()).toBe(after);
    expect(inode()).toBe(old);
  });

  test("writes in place when the file cannot be replaced", () => {
    const old = inode();
    spies.push(
      spyOn(fs, "renameSync").mockImplementation(() => {
        throw failure("ENOTSUP");
      }),
    );
    writeUserFile(file, "short");
    expect(read()).toBe("short");
    expect(inode()).toBe(old);
    expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
  });

  test("a failed write in place puts the previous content back", () => {
    fs.linkSync(file, join(dir, "second-name.txt"));
    failWrites(2);
    expect(() => writeUserFile(file, after)).toThrow("ENOSPC: injected");
    expect(read()).toBe(before);
  });

  test("says so when the previous content could not be put back", () => {
    fs.linkSync(file, join(dir, "second-name.txt"));
    failWrites(2, 3);
    expect(() => writeUserFile(file, after)).toThrow(/ENOSPC.*could not be put back.*incomplete/);
  });

  test("keeps a hard link added while the replacement was being written", () => {
    const sync = fs.fsyncSync;
    const other = join(dir, "also.txt");
    spies.push(
      spyOn(fs, "fsyncSync").mockImplementationOnce((fd) => {
        sync(fd);
        fs.linkSync(file, other);
      }),
    );
    expect(() => writeUserFile(file, after)).toThrow("changed by another program");
    expect(read()).toBe(before);
    expect(inode()).toBe(fs.statSync(other).ino);
  });

  test("does not replace a file that changed in the meantime", () => {
    const sync = fs.fsyncSync;
    spies.push(
      spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        sync(fd);
        fs.appendFileSync(file, "added by someone else\n");
      }),
    );
    expect(() => writeUserFile(file, after)).toThrow("changed by another program");
    expect(read()).toBe(`${before}added by someone else\n`);
    expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
  });

  test("does not need a file system that can flush a single file", () => {
    spies.push(
      spyOn(fs, "fsyncSync").mockImplementation(() => {
        throw failure("EINVAL");
      }),
    );
    writeUserFile(file, after);
    expect(read()).toBe(after);
  });

  test("does not overwrite a file that appeared while creating it", () => {
    const created = join(dir, "created.txt");
    const open = fs.openSync;
    spies.push(
      spyOn(fs, "openSync").mockImplementationOnce(((path: string, ...rest: [number, number]) => {
        try {
          return open(path, ...rest);
        } finally {
          fs.writeFileSync(created, before);
        }
      }) as typeof fs.openSync),
    );
    expect(() => writeUserFile(created, after)).toThrow("EEXIST");
    expect(fs.readFileSync(created, "utf8")).toBe(before);
  });

  describe.skipIf(process.platform === "win32")("on POSIX", () => {
    test("keeps the permission bits, or applies the requested ones", () => {
      fs.chmodSync(file, 0o750);
      writeUserFile(file, after);
      expect(fs.statSync(file).mode & 0o7777).toBe(0o750);
      writeUserFile(file, before, { mode: 0o600 });
      expect(fs.statSync(file).mode & 0o7777).toBe(0o600);

      const created = join(dir, "created.sh");
      writeUserFile(created, after, { mode: 0o755 });
      expect(fs.statSync(created).mode & 0o7777).toBe(0o755);
    });

    test("refuses a symbolic link, a directory and a named pipe", () => {
      const link = join(dir, "link.txt");
      fs.symlinkSync(file, link);
      expect(() => writeUserFile(link, after)).toThrow("ELOOP");
      expect(() => writeUserFile(dir, after)).toThrow("EISDIR");
      const pipe = join(dir, "pipe");
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
      expect(() => writeUserFile(pipe, after)).toThrow();
      expect(read()).toBe(before);
    });

    test.skipIf(process.getuid?.() === 0)("refuses a read-only file", () => {
      fs.chmodSync(file, 0o444);
      expect(() => writeUserFile(file, after)).toThrow("EACCES");
      expect(read()).toBe(before);
    });
  });

  describe.skipIf(process.platform !== "darwin")("on macOS", () => {
    const run = (command: string, ...args: string[]) =>
      childProcess.execFileSync(command, args, { encoding: "utf8" });
    const attributes = () => ({
      tag: run("/usr/bin/xattr", "-p", "user.fixture", file).trim(),
      access: run("/bin/ls", "-le", file).split("\n").slice(1, -1),
    });
    let original: ReturnType<typeof attributes>;

    /** Tag the file and put one more entry in its access control list. */
    function prepare(entry: string): void {
      run("/usr/bin/xattr", "-w", "user.fixture", "tag", file);
      run("/bin/chmod", "+a", entry, file);
      original = attributes();
      expect(original).toEqual({ tag: "tag", access: [` 0: group:${entry}`] });
    }

    test("swaps the tags and the access control list in with the content", () => {
      const old = inode();
      prepare("everyone allow read");
      writeUserFile(file, after, { mode: 0o600 });
      expect(read()).toBe(after);
      expect(inode()).not.toBe(old);
      expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
      expect(attributes()).toEqual(original);
      expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
    });

    test("leaves no copy behind when the file may not be deleted", () => {
      const old = inode();
      prepare("everyone deny delete");
      writeUserFile(file, after);
      expect(read()).toBe(after);
      expect(inode()).toBe(old);
      expect(attributes()).toEqual(original);
      expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
      run("/bin/chmod", "-N", file);
    });

    test("writes in place when they cannot be copied", () => {
      const old = inode();
      prepare("everyone allow read");
      const copy = spyOn(childProcess, "execFileSync").mockImplementation(() => {
        throw failure("EPERM");
      });
      spies.push(copy);
      writeUserFile(file, after);
      expect(copy).toHaveBeenCalledTimes(1);
      copy.mockRestore();
      expect(read()).toBe(after);
      expect(inode()).toBe(old);
      expect(attributes()).toEqual(original);
      expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
    });
  });
});
