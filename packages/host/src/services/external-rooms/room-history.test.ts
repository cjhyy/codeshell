import { afterEach, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoomManager } from "./room-manager.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "room-pages-"));
  roots.push(root);
  const make = () =>
    new RoomManager({
      rootDir: root,
      createAgent: () => {
        throw new Error("unused");
      },
      onMessage() {},
    });
  const manager = make();
  const room = manager.createRoom({ cwd: "/synthetic" });
  const append = (text: string) =>
    (manager as any).append(room.id, { from: "agent", type: "text", text });
  return { root, manager, make, room, append, file: join(root, room.id, "messages.jsonl") };
}
test("frozen pages survive append and cold Host restart without changing their boundary", () => {
  const f = fixture();
  for (let n = 0; n < 11; n++) f.append(`message ${n}`);
  const first = f.manager.getHistoryPage(f.room.id, { limit: 3 });
  expect(first.messages.map((m) => m.seq)).toEqual([1, 2, 3]);
  expect(first.throughSeq).toBe(12);
  f.append("after freeze");
  const reopened = f.make();
  let page = first;
  const seqs = first.messages.map((m) => m.seq);
  while (page.nextCursor) {
    page = reopened.getHistoryPage(f.room.id, { cursor: page.nextCursor, limit: 3 });
    seqs.push(...page.messages.map((m) => m.seq));
    expect(page.throughSeq).toBe(12);
  }
  expect(seqs).toEqual(Array.from({ length: 12 }, (_, n) => n + 1));
  expect(page.complete).toBe(true);
  expect(reopened.getHistoryPage(f.room.id, { sinceSeq: 12 }).messages.map((m) => m.seq)).toEqual([
    13,
  ]);
});
test("initial filtering retains the frozen throughSeq and does not rescan a tail window", () => {
  const f = fixture();
  for (let n = 0; n < 10010; n++) f.append(`m${n}`);
  const page = f.manager.getHistoryPage(f.room.id, { sinceSeq: 0, limit: 2 });
  expect(page.messages.map((m) => m.seq)).toEqual([1, 2]);
  expect(page.throughSeq).toBe(10011);
  expect(
    f.manager.getHistoryPage(f.room.id, { sinceSeq: 10009 }).messages.map((m) => m.seq),
  ).toEqual([10010, 10011]);
}, 120000);
test("cursor is room scoped, authenticated, and rejects reset filters", () => {
  const f = fixture();
  f.append("one");
  const page = f.manager.getHistoryPage(f.room.id, { limit: 1 });
  const cursor = page.nextCursor!;
  const other = f.manager.createRoom({ cwd: "/other" });
  expect(() => f.manager.getHistoryPage(other.id, { cursor })).toThrow();
  const [body, signature] = cursor.split(".");
  const changed = JSON.parse(Buffer.from(body!, "base64url").toString());
  changed.offset++;
  expect(() =>
    f.manager.getHistoryPage(f.room.id, {
      cursor: `${Buffer.from(JSON.stringify(changed)).toString("base64url")}.${signature}`,
    }),
  ).toThrow("signature");
  expect(() => f.manager.getHistoryPage(f.room.id, { cursor, sinceSeq: 0 })).toThrow();
});
for (const [label, suffix] of [
  ["malformed", "{broken}\n"],
  ["torn", "{broken"],
  ["gap", JSON.stringify({ seq: 3, ts: 1, from: "agent", type: "text" }) + "\n"],
  ["invalid UTF-8", Buffer.from([0xff, 0x0a])],
] as const) {
  test(`${label} records block full history and cold sequence seeding`, () => {
    const f = fixture();
    appendFileSync(f.file, suffix);
    expect(() => f.manager.getHistoryPage(f.room.id)).toThrow();
    expect(() =>
      (f.make() as any).append(f.room.id, {
        from: "agent",
        type: "text",
        text: "must not conceal corruption",
      }),
    ).toThrow();
  });
}
test("modified frozen copies and symlink snapshot directories fail explicitly", () => {
  const f = fixture();
  f.append("one");
  const page = f.manager.getHistoryPage(f.room.id, { limit: 1 });
  const directory = join(f.root, f.room.id, "history-snapshots");
  const snapshotFile = join(directory, `${page.snapshotId}.jsonl`);
  writeFileSync(snapshotFile, readFileSync(snapshotFile).toString().replace("one", "two"));
  expect(() => f.manager.getHistoryPage(f.room.id, { cursor: page.nextCursor })).toThrow(
    "modified",
  );
  renameSync(directory, `${directory}.saved`);
  symlinkSync(`${directory}.saved`, directory);
  expect(() => f.manager.getHistoryPage(f.room.id)).toThrow("directory");
});
test("expired snapshot cursors fail instead of silently restarting from the live tail", () => {
  const f = fixture();
  f.append("one");
  const first = f.manager.getHistoryPage(f.room.id, { limit: 1 });
  for (let n = 0; n < 10; n++) f.manager.getHistoryPage(f.room.id, { limit: 1 });
  expect(
    readdirSync(join(f.root, f.room.id, "history-snapshots")).filter((n) => n.endsWith(".json"))
      .length,
  ).toBe(8);
  expect(() => f.manager.getHistoryPage(f.room.id, { cursor: first.nextCursor })).toThrow();
});

test("manifest schema fields and block checksums are enforced before resuming", () => {
  const f = fixture();
  f.append("one");
  const page = f.manager.getHistoryPage(f.room.id, { limit: 1 });
  const directory = join(f.root, f.room.id, "history-snapshots");
  const meta = join(directory, `${page.snapshotId}.json`);
  const original = JSON.parse(readFileSync(meta, "utf8"));
  for (const patch of [
    { sinceSeq: -1 },
    { sinceSeq: 1.5 },
    { key: "bad" },
    { hashes: [] },
    { stamp: "bad" },
  ]) {
    writeFileSync(meta, JSON.stringify({ ...original, ...patch }));
    expect(() => f.manager.getHistoryPage(f.room.id, { cursor: page.nextCursor })).toThrow(
      "manifest",
    );
  }
  const file = join(directory, `${page.snapshotId}.jsonl`);
  writeFileSync(file, readFileSync(file).toString().replace("one", "two"));
  const stat = statSync(file);
  original.stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
  writeFileSync(meta, JSON.stringify(original));
  expect(() => f.manager.getHistoryPage(f.room.id, { cursor: page.nextCursor })).toThrow(
    "checksum",
  );
});

test("multi-megabyte snapshot manifests remain bounded and page block boundaries correctly", () => {
  const f = fixture();
  const messages = Array.from({ length: 81 }, (_, n) => ({
    seq: n + 1,
    ts: 1,
    from: "agent",
    type: "text",
    text: `${n}:` + "x".repeat(128 * 1024),
  }));
  writeFileSync(f.file, messages.map((message) => JSON.stringify(message) + "\n").join(""));
  const first = f.make().getHistoryPage(f.room.id, { limit: 7 });
  const manifest = join(f.root, f.room.id, "history-snapshots", `${first.snapshotId}.json`);
  expect(statSync(manifest).size).toBeGreaterThan(4096);
  expect(statSync(manifest).size).toBeLessThan(512 * 1024);
  const seen = [...first.messages];
  let page = first;
  while (page.nextCursor) {
    page = f.make().getHistoryPage(f.room.id, { cursor: page.nextCursor, limit: 7 });
    seen.push(...page.messages);
  }
  expect(seen.map((message) => message.seq)).toEqual(messages.map((message) => message.seq));
  expect(page.complete).toBe(true);
});

test("an up-to-date catch-up answers from the tail without freezing a snapshot", () => {
  const f = fixture();
  for (let n = 0; n < 5; n++) f.append(`m${n}`);
  const latest = f.manager.latestSeq(f.room.id);
  const snapshots = () => {
    try {
      return readdirSync(join(f.root, f.room.id, "history-snapshots")).length;
    } catch {
      return 0;
    }
  };
  const before = snapshots();
  for (const sinceSeq of [latest, latest + 3]) {
    const page = f.make().getHistoryPage(f.room.id, { sinceSeq });
    expect(page).toMatchObject({ throughSeq: latest, messages: [], complete: true });
    expect(page.snapshotId).toBeTruthy();
    expect(page.nextCursor).toBeUndefined();
  }
  expect(snapshots()).toBe(before);
  // Anything new still uses the strict frozen path.
  const behind = f.manager.getHistoryPage(f.room.id, { sinceSeq: latest - 1 });
  expect(behind.messages.map((m) => m.seq)).toEqual([latest]);
  expect(snapshots()).toBe(before + 2);
  // A torn tail is never trusted by the fast path.
  appendFileSync(f.file, "{broken");
  expect(() => f.manager.getHistoryPage(f.room.id, { sinceSeq: latest })).toThrow();
});

const FIXED = "00000000-0000-4000-8000-0000000000ff";
function withFixedUuid<T>(run: () => T): T {
  const uuid = spyOn(crypto, "randomUUID").mockReturnValue(FIXED as never);
  try {
    return run();
  } finally {
    uuid.mockRestore();
  }
}

test("room metadata writes never adopt or remove a same-name temporary file", () => {
  const f = fixture();
  const meta = join(f.root, f.room.id, "room.json");
  const before = readFileSync(meta, "utf8");
  const foreign = `${meta}.${process.pid}.${FIXED}.tmp`;
  writeFileSync(foreign, "foreign");
  withFixedUuid(() =>
    expect(() => f.manager.setRoomSessionId(f.room.id, "session-1")).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    ),
  );
  expect(readFileSync(foreign, "utf8")).toBe("foreign");
  expect(readFileSync(meta, "utf8")).toBe(before);
  rmSync(foreign);
  f.manager.setRoomSessionId(f.room.id, "session-1");
  expect(JSON.parse(readFileSync(meta, "utf8")).claudeSessionId).toBe("session-1");
  expect(readdirSync(join(f.root, f.room.id)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
});

test("a failed snapshot freeze removes only the files it created", () => {
  const f = fixture();
  f.append("one");
  const directory = join(f.root, f.room.id, "history-snapshots");
  fs.mkdirSync(directory, { mode: 0o700 });
  for (const suffix of ["jsonl", "json"])
    writeFileSync(join(directory, `${FIXED}.${suffix}`), suffix);
  withFixedUuid(() =>
    expect(() => f.manager.getHistoryPage(f.room.id, { limit: 1 })).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    ),
  );
  expect(readFileSync(join(directory, `${FIXED}.jsonl`), "utf8")).toBe("jsonl");
  expect(readFileSync(join(directory, `${FIXED}.json`), "utf8")).toBe("json");

  for (const suffix of ["jsonl", "json"]) rmSync(join(directory, `${FIXED}.${suffix}`));
  writeFileSync(join(directory, `${FIXED}.tmp`), "tmp");
  withFixedUuid(() =>
    expect(() => f.manager.getHistoryPage(f.room.id, { limit: 1 })).toThrow(
      expect.objectContaining({ code: "EEXIST" }),
    ),
  );
  expect(readdirSync(directory).sort()).toEqual([`${FIXED}.tmp`]);
  expect(readFileSync(join(directory, `${FIXED}.tmp`), "utf8")).toBe("tmp");
});

test("snapshot cleanup failures do not replace the freeze failure", () => {
  const f = fixture();
  f.append("one");
  const rename = spyOn(fs, "renameSync").mockImplementation(() => {
    throw Error("publish fault");
  });
  const remove = spyOn(fs, "rmSync").mockImplementation(() => {
    throw Error("cleanup fault");
  });
  try {
    expect(() => f.manager.getHistoryPage(f.room.id, { limit: 1 })).toThrow("publish fault");
  } finally {
    rename.mockRestore();
    remove.mockRestore();
  }
  expect(f.manager.getHistoryPage(f.room.id, { limit: 1 }).messages.length).toBe(1);
});

test("a manifest that grows while resuming is rejected before it is read past its budget", () => {
  const f = fixture();
  f.append("one");
  f.append("two");
  const page = f.manager.getHistoryPage(f.room.id, { limit: 1 });
  const manifest = join(f.root, f.room.id, "history-snapshots", `${page.snapshotId}.json`);
  const target = statSync(manifest);
  const fstat = fs.fstatSync;
  const read = fs.readFileSync;
  let largest = 0;
  let checks = 0;
  // Grow right after the reader's size check (the second fstat; the first proves the open).
  const grow = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fstat>) => {
    const info = fstat(...args);
    if (info.ino === target.ino && ++checks === 2)
      appendFileSync(manifest, " ".repeat(1024 * 1024));
    return info;
  }) as typeof fstat);
  const measure = spyOn(fs, "readFileSync").mockImplementation(((
    ...args: Parameters<typeof read>
  ) => {
    const value = read(...args);
    largest = Math.max(largest, value.length);
    return value;
  }) as typeof read);
  try {
    expect(() => f.manager.getHistoryPage(f.room.id, { cursor: page.nextCursor })).toThrow();
  } finally {
    grow.mockRestore();
    expect(checks).toBeGreaterThanOrEqual(2);
    measure.mockRestore();
  }
  expect(largest).toBeLessThanOrEqual(512 * 1024 + 1);
});

/** Another writer replaces a staged name with a new generation of the file. */
function replaceStaged(path: string, content = "replacement") {
  writeFileSync(`${path}.next`, content);
  renameSync(`${path}.next`, path);
}

/** Runs `run` while each fsyncSync first syncs, then lets `after` act on the synced descriptor. */
function afterFsync<T>(after: (fd: number) => void, run: () => T): T {
  const fsync = fs.fsyncSync;
  const spy = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
    fsync(fd);
    after(fd);
  });
  try {
    return run();
  } finally {
    spy.mockRestore();
  }
}

test("room metadata never publishes or removes a replaced staging file", () => {
  const f = fixture();
  const meta = join(f.root, f.room.id, "room.json");
  const before = readFileSync(meta, "utf8");
  const staged = `${meta}.${process.pid}.${FIXED}.tmp`;
  withFixedUuid(() =>
    afterFsync(
      () => {
        if (fs.existsSync(staged)) replaceStaged(staged);
      },
      () => expect(() => f.manager.setRoomSessionId(f.room.id, "session-1")).toThrow("replaced"),
    ),
  );
  expect(readFileSync(staged, "utf8")).toBe("replacement");
  expect(readFileSync(meta, "utf8")).toBe(before);
});

test("room metadata reports the flush failure when close also fails, and removes its own file", () => {
  const f = fixture();
  const meta = join(f.root, f.room.id, "room.json");
  const before = readFileSync(meta, "utf8");
  let armed = false;
  const fsync = spyOn(fs, "fsyncSync").mockImplementation(() => {
    armed = true;
    throw Error("flush fault");
  });
  const close = fs.closeSync;
  const closeSpy = spyOn(fs, "closeSync").mockImplementation((fd: number) => {
    close(fd);
    if (armed) throw Error("close fault");
  });
  try {
    expect(() => f.manager.setRoomSessionId(f.room.id, "session-1")).toThrow("flush fault");
  } finally {
    fsync.mockRestore();
    closeSpy.mockRestore();
  }
  expect(readFileSync(meta, "utf8")).toBe(before);
  expect(readdirSync(join(f.root, f.room.id)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
});

for (const target of ["manifest", "data"] as const) {
  test(`a snapshot freeze never publishes or removes a replaced ${target} staging file`, () => {
    const f = fixture();
    f.append("one");
    const directory = join(f.root, f.room.id, "history-snapshots");
    const staged = join(directory, `${FIXED}.${target === "manifest" ? "tmp" : "jsonl"}`);
    let replaced = false;
    withFixedUuid(() =>
      afterFsync(
        () => {
          if (replaced || !fs.existsSync(staged)) return;
          replaced = true;
          replaceStaged(staged, "not a room record\n");
        },
        () => expect(() => f.manager.getHistoryPage(f.room.id, { limit: 1 })).toThrow(),
      ),
    );
    expect(replaced).toBe(true);
    expect(readFileSync(staged, "utf8")).toBe("not a room record\n");
    expect(readdirSync(directory).sort()).toEqual([
      `${FIXED}.${target === "manifest" ? "tmp" : "jsonl"}`,
    ]);
  });
}

test("a snapshot manifest flush failure is reported over a close failure", () => {
  const f = fixture();
  f.append("one");
  const directory = join(f.root, f.room.id, "history-snapshots");
  let armed = false;
  const fsync = fs.fsyncSync;
  const fsyncSpy = spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
    if (!fs.existsSync(join(directory, `${FIXED}.tmp`))) return fsync(fd);
    armed = true;
    throw Error("manifest flush fault");
  });
  const close = fs.closeSync;
  const closeSpy = spyOn(fs, "closeSync").mockImplementation((fd: number) => {
    close(fd);
    if (armed) throw Error("close fault");
  });
  try {
    withFixedUuid(() =>
      expect(() => f.manager.getHistoryPage(f.room.id, { limit: 1 })).toThrow(
        "manifest flush fault",
      ),
    );
  } finally {
    fsyncSpy.mockRestore();
    closeSpy.mockRestore();
  }
  expect(readdirSync(directory)).toEqual([]);
  expect(f.manager.getHistoryPage(f.room.id, { limit: 1 }).messages.length).toBe(1);
});
