import { afterEach, expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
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
    });
  const manager = make();
  const room = manager.createRoom({ cwd: "/synthetic" });
  return { manager, room, root };
}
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
