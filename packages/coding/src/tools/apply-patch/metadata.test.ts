import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyPatch } from "./applier.js";
import { parsePatch } from "./parser.js";

describe("applyPatch file bytes and permissions", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cs-applypatch-metadata-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function apply(body: string) {
    const { hunks } = parsePatch(`*** Begin Patch\n${body}*** End Patch\n`);
    return applyPatch(hunks, { cwd: dir });
  }

  function blockLaterWrite(): string {
    writeFileSync(join(dir, "blocked"), "not a directory\n");
    return "*** Add File: blocked/file.txt\n+cannot be written\n";
  }

  function expectMode(path: string, mode: number): void {
    if (process.platform !== "win32") expect(statSync(path).mode & 0o7777).toBe(mode);
  }

  test("loose matching uses context for positioning without rewriting its bytes", async () => {
    const file = join(dir, "context.txt");
    writeFileSync(file, "\tfirst  \r\nbefore\n  “quoted” \r\nsecond\nlast  \r\n");
    await apply(
      '*** Update File: context.txt\n first\n-before\n+after\n+added\n "quoted"\n-second\n+new\n last\n',
    );
    expect(readFileSync(file, "utf8")).toBe(
      "\tfirst  \r\nafter\nadded\n  “quoted” \r\nnew\nlast  \r\n",
    );
  });

  test("a final context line without a newline keeps its exact ending", async () => {
    const path = join(dir, "tail.txt");
    writeFileSync(path, "old\n\tkeep  ");
    await apply("*** Update File: tail.txt\n-old\n+new\n keep\n");
    expect(readFileSync(path, "utf8")).toBe("new\n\tkeep  ");
  });

  test("Move refuses an existing destination before any hunk writes", async () => {
    const source = join(dir, "source.txt");
    const target = join(dir, "target.txt");
    writeFileSync(source, "before\n");
    writeFileSync(target, "mine\n");
    await expect(
      apply(
        "*** Add File: earlier.txt\n+one\n*** Update File: source.txt\n*** Move to: target.txt\n-before\n+after\n",
      ),
    ).rejects.toThrow(/already exists/);
    expect(existsSync(join(dir, "earlier.txt"))).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("before\n");
    expect(readFileSync(target, "utf8")).toBe("mine\n");
  });

  test.skipIf(process.platform === "win32")(
    "a move preserves executable permissions despite the creation umask",
    async () => {
      const source = join(dir, "script.sh");
      const target = join(dir, "nested/moved.sh");
      writeFileSync(source, "before\n");
      chmodSync(source, 0o751);
      const previousUmask = process.umask(0o077);
      try {
        await apply("*** Update File: script.sh\n*** Move to: nested/moved.sh\n-before\n+after\n");
      } finally {
        process.umask(previousUmask);
      }
      expect(existsSync(source)).toBe(false);
      expect(readFileSync(target, "utf8")).toBe("after\n");
      expectMode(target, 0o751);
    },
  );

  test.skipIf(process.platform === "win32")(
    "a refused move preserves both files and permissions",
    async () => {
      const source = join(dir, "script.sh");
      const target = join(dir, "target.sh");
      writeFileSync(source, "before\n");
      chmodSync(source, 0o755);
      writeFileSync(target, "old target\n");
      chmodSync(target, 0o600);

      await expect(
        apply("*** Update File: script.sh\n*** Move to: target.sh\n-before\n+after\n"),
      ).rejects.toThrow("already exists");
      expect(readFileSync(source, "utf8")).toBe("before\n");
      expectMode(source, 0o755);
      expect(readFileSync(target, "utf8")).toBe("old target\n");
      expectMode(target, 0o600);
    },
  );

  test.each(["", "*** Move to: script.sh\n"])(
    "an in-place update preserves permissions (move header: %j)",
    async (move) => {
      const source = join(dir, "script.sh");
      writeFileSync(source, "before\n");
      chmodSync(source, 0o751);

      await apply(`*** Update File: script.sh\n${move}-before\n+after\n`);

      expect(readFileSync(source, "utf8")).toBe("after\n");
      expectMode(source, 0o751);
    },
  );

  test("rollback restores deleted binary bytes and permissions", async () => {
    const path = join(dir, "binary.dat");
    const bytes = Buffer.from([0xff, 0x80, 0x00, 0x0d, 0x0a, 0xfe]);
    writeFileSync(path, bytes);
    chmodSync(path, 0o751);

    await expect(apply("*** Delete File: binary.dat\n" + blockLaterWrite())).rejects.toThrow();

    expect(readFileSync(path)).toEqual(bytes);
    expectMode(path, 0o751);
  });

  test("Add File refuses an existing file and keeps its bytes and permissions", async () => {
    const path = join(dir, "binary.dat");
    const bytes = Buffer.from([0x00, 0xfe, 0xff, 0x80]);
    writeFileSync(path, bytes);
    chmodSync(path, 0o640);

    await expect(apply("*** Add File: binary.dat\n+replacement\n")).rejects.toThrow(
      "already exists",
    );

    expect(readFileSync(path)).toEqual(bytes);
    expectMode(path, 0o640);
  });

  test("a move cannot replace an existing binary target", async () => {
    const source = join(dir, "source.sh");
    const target = join(dir, "target.dat");
    const targetBytes = Buffer.from([0xff, 0x00, 0x80]);
    writeFileSync(source, "before\r\n");
    chmodSync(source, 0o751);
    writeFileSync(target, targetBytes);
    chmodSync(target, 0o600);

    await expect(
      apply(
        "*** Update File: source.sh\n*** Move to: target.dat\n-before\n+after\n" +
          blockLaterWrite(),
      ),
    ).rejects.toThrow("already exists");

    expect(readFileSync(source)).toEqual(Buffer.from("before\r\n"));
    expectMode(source, 0o751);
    expect(readFileSync(target)).toEqual(targetBytes);
    expectMode(target, 0o600);
  });

  describe.skipIf(process.platform === "win32")("read-only rollback", () => {
    test.each([0o444, 0o555])(
      "a move from a read-only source preserves an existing destination (%o)",
      async (mode) => {
        const source = join(dir, "source.sh");
        const target = join(dir, "target.dat");
        const targetBytes = Buffer.from([0xff, 0x00, 0x80]);
        writeFileSync(source, "before\n");
        chmodSync(source, mode);
        writeFileSync(target, targetBytes);
        chmodSync(target, 0o600);

        await expect(
          apply(
            "*** Update File: source.sh\n*** Move to: target.dat\n-before\n+after\n" +
              blockLaterWrite(),
          ),
        ).rejects.toThrow("already exists");

        expect(readFileSync(source, "utf8")).toBe("before\n");
        expectMode(source, mode);
        expect(readFileSync(target)).toEqual(targetBytes);
        expectMode(target, 0o600);
      },
    );

    test.each([0o444, 0o555])(
      "recreates a deleted read-only snapshot and restores its mode (%o)",
      async (mode) => {
        const path = join(dir, "binary.dat");
        const bytes = Buffer.from([0xff, 0x80, 0x00]);
        writeFileSync(path, bytes);
        chmodSync(path, mode);

        await expect(apply("*** Delete File: binary.dat\n" + blockLaterWrite())).rejects.toThrow();

        expect(readFileSync(path)).toEqual(bytes);
        expectMode(path, mode);
      },
    );

    test("keeps the permissions of a target whose bytes cannot be restored", async () => {
      const source = join(dir, "source.sh");
      const target = join(dir, "target.dat");
      writeFileSync(source, "before\n");
      chmodSync(source, 0o444);
      writeFileSync(target, "old target\n");
      chmodSync(target, 0o600);
      const write = fs.writeSync;
      const spy = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Buffer) => {
        if (data.toString() === "fail\n") {
          chmodSync(target, 0o444);
          throw new Error("injected later failure");
        }
        if (data.toString() === "old target\n") throw new Error("injected restore failure");
        return write(fd, data, 0, data.length, 0);
      }) as typeof fs.writeSync);
      try {
        await expect(
          apply(
            "*** Delete File: source.sh\n*** Update File: target.dat\n-old target\n+after\n" +
              "*** Add File: fail.txt\n+fail\n",
          ),
        ).rejects.toThrow(/could not be put back:\n.*target\.dat \(injected restore failure\)$/);
      } finally {
        spy.mockRestore();
      }

      expect(readFileSync(source, "utf8")).toBe("before\n");
      expectMode(source, 0o444);
      expect(readFileSync(target, "utf8")).toBe("after\n");
      expectMode(target, 0o444);
    });
  });

  test("rollback removes a new move destination and restores the source", async () => {
    const source = join(dir, "source.sh");
    const target = join(dir, "target.sh");
    writeFileSync(source, "before\n");
    chmodSync(source, 0o751);

    await expect(
      apply(
        "*** Update File: source.sh\n*** Move to: target.sh\n-before\n+after\n" + blockLaterWrite(),
      ),
    ).rejects.toThrow();

    expect(readFileSync(source, "utf8")).toBe("before\n");
    expectMode(source, 0o751);
    expect(existsSync(target)).toBe(false);
  });

  test.skipIf(process.platform === "win32")(
    "a failure to set the permissions leaves both sides of a move as they were",
    async () => {
      const source = join(dir, "source.sh");
      const target = join(dir, "target.dat");
      writeFileSync(source, "before\n");
      chmodSync(source, 0o751);
      const chmod = fs.fchmodSync;
      const failure = new Error("injected chmod failure");
      let failures = 1; // Fail creation, then let rollback restore the source.
      const spy = spyOn(fs, "fchmodSync").mockImplementation((fd, mode) => {
        if (failures-- > 0) throw failure;
        chmod(fd, mode);
      });
      try {
        await expect(
          apply("*** Update File: source.sh\n*** Move to: target.dat\n-before\n+after\n"),
        ).rejects.toBe(failure);
      } finally {
        spy.mockRestore();
      }

      expect(readFileSync(source, "utf8")).toBe("before\n");
      expectMode(source, 0o751);
      expect(existsSync(target)).toBe(false);
    },
  );

  test("a partially failing write restores that change's original bytes", async () => {
    const path = join(dir, "notes.txt");
    writeFileSync(path, "before\r\nkept\r\n");
    chmodSync(path, 0o640);
    linkSync(path, join(dir, "second-name.txt")); // Written in place, to stay one file.
    const write = fs.writeSync;
    const failure = new Error("injected partial write failure");
    let writes = 0;
    const spy = spyOn(fs, "writeSync").mockImplementation(((fd: number, data: Buffer) => {
      writes += 1;
      if (writes !== 2) return write(fd, data, 0, data.length, 0);
      write(fd, data, 0, 3, 0);
      throw failure;
    }) as typeof fs.writeSync);
    try {
      await expect(apply("*** Update File: notes.txt\n-before\n+after\n")).rejects.toBe(failure);
    } finally {
      spy.mockRestore();
    }

    expect(writes).toBe(3);
    expect(readFileSync(path, "utf8")).toBe("before\r\nkept\r\n");
    expectMode(path, 0o640);
  });

  test("an existing directory is preserved when an Add File targets it", async () => {
    const path = join(dir, "directory");
    mkdirSync(path);
    writeFileSync(join(path, "kept.txt"), "keep\n");
    writeFileSync(join(dir, "before.txt"), "before\n");

    await expect(
      apply(
        "*** Update File: before.txt\n-before\n+after\n" +
          "*** Add File: directory\n+cannot replace a directory\n",
      ),
    ).rejects.toThrow();

    expect(statSync(path).isDirectory()).toBe(true);
    expect(readFileSync(join(path, "kept.txt"), "utf8")).toBe("keep\n");
    expect(readFileSync(join(dir, "before.txt"), "utf8")).toBe("before\n");
  });
});
