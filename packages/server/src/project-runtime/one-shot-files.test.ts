import { expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { OneShotTasks } from "./one-shot.js";
import { oneShotTasksFromEnvironment } from "./one-shot-config.js";
import { MAX_ONE_SHOT_ATTACHMENT_BYTES, readOneShotAttachment } from "./one-shot-output.js";

const taskId = "0bfb2f13-9559-43b6-85f5-8553b5a271c4";
const image = "sha256:" + "a".repeat(64);
const owner = "owner-a";
const FIXED = "00000000-0000-4000-8000-0000000000ff";

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "one-shot-files-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** A service whose container never finishes, so only the receipt files are exercised. */
function service(data: string) {
  return new OneShotTasks(data, "fixture", {
    owners: [owner],
    image,
    async command(args, signal) {
      if (args[0] === "create") return "a".repeat(64);
      if (args[0] === "start")
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      return "";
    },
  });
}

const receiptDir = async (data: string) => join(data, (await readdir(data))[0]!);

async function fileHandlePrototype() {
  const handle = await open(import.meta.path, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  return prototype;
}

test("a receipt write never removes a same-name staging file it did not create", async () => {
  await withRoot(async (data) => {
    const tasks = service(data);
    try {
      await tasks.start(owner, taskId, { prompt: "first" }, async () => {});
      await tasks.cancel(owner, taskId);
      const file = join(await receiptDir(data), `${taskId}.json`);
      const before = await readFile(file, "utf8");
      const foreign = `${file}.${FIXED}.tmp`;
      await writeFile(foreign, "foreign");
      const uuid = spyOn(crypto, "randomUUID").mockReturnValue(FIXED as never);
      try {
        // Two writers of one receipt share the staging name: the loser must not delete the winner.
        const write = (
          tasks as unknown as { write(file: string, value: object): Promise<void> }
        ).write.bind(tasks);
        await expect(write(file, { id: taskId, state: "failed" })).rejects.toMatchObject({
          code: "EEXIST",
        });
      } finally {
        uuid.mockRestore();
      }
      expect(await readFile(foreign, "utf8")).toBe("foreign");
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await tasks.close();
    }
  });
});

test("concurrent writers with one staging name: the loser leaves the winner's file to publish", async () => {
  await withRoot(async (data) => {
    const tasks = service(data);
    const directory = join(data, "receipts");
    await mkdir(directory);
    const file = join(directory, `${taskId}.json`);
    const write = (
      tasks as unknown as { write(file: string, value: object): Promise<void> }
    ).write.bind(tasks);
    const uuid = spyOn(crypto, "randomUUID").mockReturnValue(FIXED as never);
    try {
      const [first, second] = await Promise.allSettled([
        write(file, { id: taskId, state: "running" }),
        write(file, { id: taskId, state: "failed" }),
      ]);
      expect([first.status, second.status].sort()).toEqual(["fulfilled", "rejected"]);
    } finally {
      uuid.mockRestore();
    }
    expect(["running", "failed"]).toContain(JSON.parse(await readFile(file, "utf8")).state);
    expect((await readdir(directory)).sort()).toEqual([`${taskId}.json`]);
    await tasks.close();
  });
});

test("a replaced staging receipt is neither published nor removed", async () => {
  await withRoot(async (data) => {
    const tasks = service(data);
    const directory = join(data, "receipts");
    await mkdir(directory);
    const file = join(directory, `${taskId}.json`);
    const staged = `${file}.${FIXED}.tmp`;
    const write = (
      tasks as unknown as { write(file: string, value: object): Promise<void> }
    ).write.bind(tasks);
    const prototype = await fileHandlePrototype();
    const close = prototype.close;
    let swapped = false;
    const spy = spyOn(prototype, "close").mockImplementation(async function (this: unknown) {
      await close.call(this);
      if (swapped || !fs.existsSync(staged)) return;
      swapped = true;
      await writeFile(`${staged}.next`, "replacement");
      await rename(`${staged}.next`, staged);
    });
    const uuid = spyOn(crypto, "randomUUID").mockReturnValue(FIXED as never);
    try {
      await expect(write(file, { id: taskId, state: "failed" })).rejects.toThrow("replaced");
    } finally {
      uuid.mockRestore();
      spy.mockRestore();
    }
    expect(swapped).toBe(true);
    expect(await readFile(staged, "utf8")).toBe("replacement");
    expect(fs.existsSync(file)).toBe(false);
    await tasks.close();
  });
});

test("a receipt is on disk before it replaces the previous one", async () => {
  await withRoot(async (data) => {
    const tasks = service(data);
    const directory = join(data, "receipts");
    await mkdir(directory);
    const file = join(directory, `${taskId}.json`);
    const write = (
      tasks as unknown as { write(file: string, value: object): Promise<void> }
    ).write.bind(tasks);
    const prototype = await fileHandlePrototype();
    const sync = prototype.sync;
    const synced: unknown[] = [];
    let broken = false;
    const spy = spyOn(prototype, "sync").mockImplementation(async function (this: fsp.FileHandle) {
      const published = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).state;
      synced.push([(await this.stat()).isDirectory() ? "directory" : "receipt", published]);
      if (broken) throw Object.assign(new Error("simulated sync failure"), { code: "EIO" });
      return sync.call(this);
    });
    try {
      await write(file, { id: taskId, state: "running" });
      await write(file, { id: taskId, state: "succeeded" });
      broken = true;
      await expect(write(file, { id: taskId, state: "failed" })).rejects.toThrow("sync failure");
    } finally {
      spy.mockRestore();
    }
    expect(synced).toEqual([
      ["receipt", false],
      ["directory", "running"],
      ["receipt", "running"],
      ["directory", "succeeded"],
      ["receipt", "succeeded"],
    ]);
    expect(await readdir(directory)).toEqual([`${taskId}.json`]);
    expect(JSON.parse(await readFile(file, "utf8")).state).toBe("succeeded");
    await tasks.close();
  });
});

test("recovery goes on past records and directories it cannot read", async () => {
  await withRoot(async (data) => {
    const [closed, open] = ["c", "d"].map((digit) => join(data, digit.repeat(64)));
    for (const directory of [closed!, open!]) await mkdir(directory);
    const [first, last] = ["0", "9"].map((digit) => join(open!, `${digit}${taskId.slice(1)}.json`));
    await symlink("missing", first!);
    const interrupted = { id: basename(last!, ".json"), state: "running", startedAt: 1 };
    await writeFile(last!, JSON.stringify(interrupted));
    const list = fsp.readdir as (path: string, ...rest: unknown[]) => Promise<unknown>;
    const spy = spyOn(fsp, "readdir").mockImplementation((async (path: string, ...rest) => {
      if (path === closed) throw Object.assign(new Error("simulated failure"), { code: "EACCES" });
      return list(path, ...rest);
    }) as never);
    const tasks = service(data);
    try {
      await tasks.recover();
    } finally {
      spy.mockRestore();
      await tasks.close();
    }
    expect(JSON.parse(await readFile(last!, "utf8")).state).toBe("failed");
  });
});

test("one unavailable record does not hide the other tasks or free its ID", async () => {
  await withRoot(async (data) => {
    const tasks = service(data);
    const directory = join(data, crypto.createHash("sha256").update(owner).digest("hex"));
    await mkdir(directory);
    const saved = { id: taskId, state: "succeeded", startedAt: 1, requestHash: "h" };
    await writeFile(join(directory, taskId + ".json"), JSON.stringify(saved));
    const link = join(directory, FIXED + ".json");
    await symlink("missing", link);
    try {
      expect((await tasks.list(owner)).map((row) => row.id)).toEqual([taskId]);
      await tasks.recover();
      await expect(tasks.start(owner, FIXED, { prompt: "second" }, async () => {})).rejects.toThrow();
      expect(await fsp.readlink(link)).toBe("missing");
    } finally {
      await tasks.close();
    }
  });
});

test("a retained damage marker still reserves the task ID if its target is unavailable", async () => {
  await withRoot(async (data) => {
    const tasks = service(data);
    const directory = join(data, crypto.createHash("sha256").update(owner).digest("hex"));
    await mkdir(directory);
    const file = join(directory, taskId + ".json");
    await symlink("missing", file + ".damaged");
    let admitted = false;
    try {
      await expect(tasks.start(owner, taskId, { prompt: "again" }, async () => {
        admitted = true;
      })).rejects.toThrow("damaged");
      expect(admitted).toBe(false);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      await tasks.close();
    }
  });
});

test("receipt reads stop at the receipt budget but keep the largest legitimate receipt", async () => {
  await withRoot(async (data) => {
    const tasks = service(data);
    const directory = join(data, "c".repeat(64));
    await mkdir(directory, { recursive: true });
    const file = join(directory, `${taskId}.json`);
    const read = (tasks as unknown as { read(file: string): Promise<unknown> }).read.bind(tasks);
    // The worst legitimate journal: 512 KiB of a one-character credential redacted twice
    // ("d" becomes "[redacted]", whose two "d"s are redacted again) is 28 bytes per byte.
    const journal = "[re[redacted]acte[redacted]]".repeat(512 * 1024);
    const largest = { id: taskId, state: "succeeded", startedAt: 1, requestHash: "h", journal };
    await writeFile(file, JSON.stringify(largest));
    expect(((await read(file)) as { journal: string }).journal.length).toBe(journal.length);
    // A control-character journal triples into \u escapes and still reads.
    const escaped = { ...largest, journal: "\u0001".repeat(512 * 1024) };
    await writeFile(file, JSON.stringify(escaped));
    expect(((await read(file)) as { journal: string }).journal).toBe(escaped.journal);
    const readFileSpy = spyOn(fsp, "readFile");
    try {
      await writeFile(file, JSON.stringify({ ...largest, journal: "x".repeat(17 * 1024 * 1024) }));
      await expect(read(file)).rejects.toThrow();
      expect(readFileSpy).not.toHaveBeenCalled();
    } finally {
      readFileSpy.mockRestore();
    }
    await expect(read(join(directory, "missing.json"))).resolves.toBeUndefined();
    await tasks.close();
  });
});

test("owner configuration reads stop at 96000 bytes when the file grows after its size check", async () => {
  await withRoot(async (root) => {
    const file = join(root, "schedules.json");
    await writeFile(file, "[]", { mode: 0o600 });
    const fstat = fs.fstatSync;
    let grown = false;
    const spy = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fstat>) => {
      const info = fstat(...args);
      if (!grown && info.isFile() && info.size === 2) {
        grown = true;
        fs.appendFileSync(file, " ".repeat(96_000));
      }
      return info;
    }) as typeof fstat);
    try {
      expect(() =>
        oneShotTasksFromEnvironment({
          CODE_SHELL_ONE_SHOT_IMAGE: image,
          CODE_SHELL_ONE_SHOT_OWNERS: owner,
          CODE_SHELL_ONE_SHOT_SCHEDULES_FILE: file,
        }),
      ).toThrow("Invalid one-shot schedules configuration file");
    } finally {
      spy.mockRestore();
    }
    expect(grown).toBe(true);
  });
});

test("the runner attachment survives short reads and multibyte text, and keeps its 64 KiB cap", async () => {
  await withRoot(async (root) => {
    const file = join(root, "output.txt");
    const prototype = await fileHandlePrototype();
    const read = prototype.read;
    // At most 7 bytes per read: every multibyte character straddles a read boundary.
    const spy = spyOn(prototype, "read").mockImplementation(function (
      this: unknown,
      buffer: Buffer,
      offset = 0,
      length = buffer.length - offset,
      position: number | null = null,
    ) {
      return read.call(this, buffer, offset, Math.min(length, 7), position);
    });
    try {
      const text = "结果：完成 ✅ ".repeat(3000).slice(0, 20_000);
      await writeFile(file, text);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_ONE_SHOT_ATTACHMENT_BYTES);
      expect(await readOneShotAttachment(file)).toEqual({ name: "output.txt", text });
      const exact = "é".repeat(MAX_ONE_SHOT_ATTACHMENT_BYTES / 2);
      await writeFile(file, exact);
      expect((await readOneShotAttachment(file))?.text).toBe(exact);
      await writeFile(file, exact + "x");
      expect(await readOneShotAttachment(file)).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(await readOneShotAttachment(join(root, "missing.txt"))).toBeUndefined();
  });
});
