import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "./session-manager.js";
import { readOutputJournal, SessionOutputJournal } from "./output-journal.js";
import { readPublishedOutputHead, updatePublishedOutputHead } from "./output-journal-head.js";
import { growAtOpen } from "../../../../tests/helpers/grow-open-file.js";
import {
  admitPersistentOutputStorage,
  OutputAppendFiles,
  SegmentedOutputFile,
} from "./output-journal-storage.js";
import {
  readOutputJournal as oldRead,
  SessionOutputJournal as OldWriter,
} from "../../../../tests/fixtures/output-journal-0.9.34.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "codeshell-storage-test-")));
  directories.push(root);
  const manager = new SessionManager(root);
  const session = manager.create(root, "fixture", "fixture", "storage-session");
  const runId = session.transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(session.state, runId);
  const directory = join(root, session.state.sessionId);
  const file = join(directory, "output-journal.jsonl");
  const writer = new SessionOutputJournal(root, session.state.sessionId, runId);
  return { root, manager, session, runId, directory, file, writer, id: session.state.sessionId };
}
const huge = { type: "text_delta" as const, text: "x".repeat(15 * 1024 * 1024) };
function manifest(f: ReturnType<typeof fixture>) {
  return JSON.parse(fs.readFileSync(join(f.directory, "output-journal-segments.json"), "utf8"))
    .manifest;
}

test("a fixed-size watermark cannot grow after the open check", () => {
  const f = fixture();
  const path = join(f.directory, "output-journal-head.json");
  const state = JSON.parse(fs.readFileSync(join(f.directory, "state.json"), "utf8"));
  expect(() =>
    growAtOpen(path, () => readPublishedOutputHead(f.directory, state.outputJournalHead)),
  ).toThrow(/watermark/i);
});

test("a fixed-size manifest cannot grow after the size check", () => {
  const f = fixture();
  f.writer.append(huge);
  const path = join(f.directory, "output-journal-segments.json");
  // The first two descriptor stats check file type and identity.
  expect(() =>
    growAtOpen(path, () => new SessionOutputJournal(f.root, f.id, f.runId), " ", 3),
  ).toThrow(/manifest/i);
});

for (const change of ["changed binding", "missing binding", "advanced head", "shifted offset"])
  test(`a warm writer rechecks the admitted prefix on ${change}`, () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "published" });
    const original = fs.readFileSync(f.file);
    const statePath = join(f.directory, "state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const watermark = join(f.directory, "output-journal-head.json");
    if (change.endsWith("binding")) {
      if (change === "changed binding")
        state.outputJournalBinding.coverageIdentity = "a".repeat(64);
      else delete state.outputJournalBinding;
      fs.writeFileSync(statePath, JSON.stringify(state));
    } else {
      const { head } = JSON.parse(fs.readFileSync(watermark, "utf8"));
      head.offset++;
      if (change === "advanced head") head.sequence++;
      updatePublishedOutputHead(f.directory, state.outputJournalHead, head);
    }
    const before = fs.readFileSync(watermark);
    expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow();
    expect(fs.readFileSync(f.file)).toEqual(original);
    expect(fs.readFileSync(watermark)).toEqual(before);
  });

for (const phase of ["payload", "final state overwrite", "final state rename"])
  test(`a frozen page cannot transfer frames to a changed coverage binding at ${phase}`, () => {
    const f = fixture();
    const through = f.writer.append({ type: "text_delta", text: "published" });
    const path = join(f.directory, "state.json");
    const state = fs.readFileSync(path, "utf8");
    const identity = JSON.parse(state).outputJournalBinding.coverageIdentity;
    const replacement = state.replace(identity, "a".repeat(64));
    const ino = fs.statSync(phase === "payload" ? f.file : path).ino;
    let changed = false;
    let reads = 0;
    const read = fs.readSync;
    const hook = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
      const n = (read as any)(...args);
      if (
        !changed &&
        fs.fstatSync(args[0]).ino === ino &&
        ++reads === (phase === "payload" ? 1 : 2)
      ) {
        changed = true;
        if (phase === "final state rename") fs.renameSync(path, path + ".previous");
        fs.writeFileSync(path, replacement);
      }
      return n;
    }) as typeof fs.readSync);
    try {
      const page = readOutputJournal(f.root, f.id, { through });
      expect(changed).toBe(true);
      expect(page.complete).toBe(false);
      expect(page.frames).toEqual([]);
    } finally {
      hook.mockRestore();
    }
  });

for (const change of ["replaced anchor", "damaged prefix", "replaced head", "replaced segment"])
  test(`an append cannot certify a ${change} during fsync`, () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "before" });
    if (change === "replaced segment") {
      f.writer.append(huge);
      f.writer.append({ type: "text_delta", text: "active" });
    }
    const watermark = join(f.directory, "output-journal-head.json");
    const before = fs.readFileSync(watermark);
    const path =
      change === "replaced head"
        ? watermark
        : change === "replaced segment"
          ? join(f.directory, manifest(f).segments.at(-1).name)
          : f.file;
    const ino = fs.statSync(path).ino;
    let changed = false;
    const sync = fs.fsyncSync;
    const hook = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      sync(fd);
      if (changed || fs.fstatSync(fd).ino !== ino) return;
      changed = true;
      if (change === "damaged prefix") {
        const text = fs.readFileSync(path, "utf8");
        fs.writeFileSync(path, text.replace('"before"', '"broken"'));
      } else {
        fs.renameSync(path, path + ".old");
        fs.copyFileSync(path + ".old", path);
      }
    });
    try {
      expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow();
      expect(changed).toBe(true);
      if (path !== watermark) expect(fs.readFileSync(watermark)).toEqual(before);
    } finally {
      hook.mockRestore();
    }
    expect(readOutputJournal(f.root, f.id).complete).toBe(false);
  });
function assertOldRejected(f: ReturnType<typeof fixture>) {
  const before = fs.readFileSync(f.file);
  expect(oldRead(f.root, f.id).complete).toBe(false);
  expect(() => new OldWriter(f.root, f.id, f.runId)).toThrow();
  expect(fs.readFileSync(f.file)).toEqual(before);
}

test("the compatibility fixture is the exact historical git blob except relocated imports", () => {
  const source = fs
    .readFileSync(
      join(import.meta.dir, "../../../../tests/fixtures/output-journal-0.9.34.ts"),
      "utf8",
    )
    .replaceAll('"../../packages/core/src/types.js"', '"../types.js"')
    .replaceAll('"../../packages/core/src/utils/lockfile.js"', '"../utils/lockfile.js"')
    .replaceAll(
      '"../../packages/core/src/session/output-coverage-state.js"',
      '"./output-coverage-state.js"',
    );
  expect(
    createHash("sha1")
      .update(`blob ${Buffer.byteLength(source)}\0`)
      .update(source)
      .digest("hex"),
  ).toBe("4e5b336b9efca1fe890e41b286fa03eb28372537");
});
test("the actual historical reader and writer reject a migrated header-only anchor and leave its bytes intact", () => {
  const f = fixture();
  expect(oldRead(f.root, f.id).status).toBe("ok");
  const inode = fs.statSync(f.file).ino;
  const first = f.writer.append(huge);
  assertOldRejected(f);
  expect(readOutputJournal(f.root, f.id, { after: first, through: first }).complete).toBe(true);
  expect(fs.statSync(f.file).ino).toBe(inode);
  expect(fs.readFileSync(f.file, "utf8").split("\n")[1]).toContain("codeshell-output-segments");
});
test("retention expires old frozen ranges explicitly, preserves the original inode and resumes retained cursors", () => {
  const f = fixture();
  const inode = fs.statSync(f.file).ino;
  const cursors: string[] = [];
  for (let index = 0; index < 18; index++) cursors.push(f.writer.append(huge));
  const stored = manifest(f);
  expect(stored.segments.length).toBeLessThanOrEqual(16);
  expect(stored.anchor.retained).toBe(false);
  expect(stored.floor.sequence).toBeGreaterThan(0);
  expect(fs.statSync(f.file).ino).toBe(inode);
  expect(fs.readFileSync(f.file, "utf8").split("\n")[1]).toContain("codeshell-output-segments");
  assertOldRejected(f);
  for (const options of [undefined, { after: cursors[0], through: cursors[1] }]) {
    const expired = readOutputJournal(f.root, f.id, options);
    expect(expired.status).toBe("incomplete");
    expect(expired.reason).toBe("retention_expired");
    expect(expired.complete).toBe(false);
    expect(expired.frames).toEqual([]);
  }
  const retained = cursors.at(-2)!;
  const page = readOutputJournal(f.root, f.id, { after: retained, through: retained });
  expect(page.status).toBe("ok");
  expect(page.complete).toBe(true);
  const restarted = new SessionOutputJournal(f.root, f.id, f.runId);
  const latest = restarted.append({ type: "text_delta", text: "retained restart" });
  expect(readOutputJournal(f.root, f.id, { after: latest, through: latest }).complete).toBe(true);
  const files = fs
    .readdirSync(f.directory)
    .filter(
      (name) =>
        name === "output-journal.jsonl" ||
        name === "output-journal-head.json" ||
        name === "output-journal-segments.json" ||
        name.startsWith("output-segment-"),
    );
  expect(
    files.reduce((sum, name) => sum + fs.statSync(join(f.directory, name)).size, 0),
  ).toBeLessThan(256 * 1024 * 1024);
});
test("lost, replaced and corrupted storage manifests or segments never become complete recovery", () => {
  for (const mode of ["pin", "manifest", "segment", "replace", "symlink"] as const) {
    const f = fixture();
    const published = f.writer.append(huge);
    const stored = manifest(f);
    const target = join(
      f.directory,
      mode === "manifest" ? "output-journal-segments.json" : stored.segments[0].name,
    );
    if (mode === "pin") {
      const path = join(f.directory, "state.json");
      const state = JSON.parse(fs.readFileSync(path, "utf8"));
      delete state.outputJournalStorage;
      fs.writeFileSync(path, JSON.stringify(state));
    } else if (mode === "replace" || mode === "symlink") {
      fs.renameSync(target, target + ".old");
      if (mode === "replace") fs.copyFileSync(target + ".old", target);
      else fs.symlinkSync(target + ".old", target);
    } else {
      const fd = fs.openSync(target, "r+");
      try {
        fs.writeSync(fd, Buffer.from("!"), 0, 1, 0);
      } finally {
        fs.closeSync(fd);
      }
    }
    const original = fs.readFileSync(f.file);
    expect(readOutputJournal(f.root, f.id, { after: published, through: published }).complete).toBe(
      false,
    );
    expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow();
    expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow();
    expect(fs.readFileSync(f.file)).toEqual(original);
  }
});
test("persistent manifest and segment proof survives changed device observations", () => {
  const f = fixture();
  const cursor = f.writer.append(huge);
  const statePath = join(f.directory, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  expect(state.outputJournalStorage.file.stable).toBeDefined();
  state.outputJournalStorage.file.dev += 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  const stored = manifest(f);
  for (const segment of stored.segments) {
    expect(segment.stable).toBeDefined();
    segment.dev += 1;
  }
  writeManifestFixture(f.directory, stored);
  expect(readOutputJournal(f.root, f.id, { after: cursor, through: cursor }).complete).toBe(true);
  const writer = new SessionOutputJournal(f.root, f.id, f.runId);
  const next = writer.append({ type: "text_delta", text: "after remount" });
  const page = readOutputJournal(f.root, f.id, { after: cursor, through: next });
  expect(page.complete).toBe(true);
  expect(page.frames.map((frame) => frame.event)).toEqual([
    { type: "text_delta", text: "after remount" },
  ]);
});

test("stable segment proof rejects another volume even with the same inode and intact bytes", () => {
  const f = fixture();
  const cursor = f.writer.append(huge);
  const stored = manifest(f);
  stored.segments[0].stable.volume = "darwin-volume:00000000-0000-4000-8000-000000000001";
  writeManifestFixture(f.directory, stored);
  expect(readOutputJournal(f.root, f.id, { after: cursor, through: cursor }).complete).toBe(false);
  expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow();
});

test("healthy legacy storage admission upgrades physical proof while retaining every logical byte", () => {
  const f = fixture();
  const cursor = f.writer.append(huge);
  const statePath = join(f.directory, "state.json");
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const pin = state.outputJournalStorage;
  delete pin.file.stable;
  const stored = manifest(f);
  for (const segment of stored.segments) delete segment.stable;
  writeManifestFixture(f.directory, stored);
  fs.writeFileSync(statePath, JSON.stringify(state));
  const original = fs.readFileSync(f.file);
  const segmentBytes = stored.segments.map((segment: any) =>
    fs.readFileSync(join(f.directory, segment.name)),
  );
  const next = admitPersistentOutputStorage(f.directory, pin, pin.identity);
  expect(next.file.stable).toBeDefined();
  expect(manifest(f).segments.every((segment: any) => !!segment.stable)).toBe(true);
  expect(fs.readFileSync(f.file)).toEqual(original);
  for (const [index, segment] of stored.segments.entries())
    expect(fs.readFileSync(join(f.directory, segment.name))).toEqual(segmentBytes[index]);
  fs.writeFileSync(statePath, JSON.stringify({ ...state, outputJournalStorage: next }));
  expect(readOutputJournal(f.root, f.id, { after: cursor, through: cursor }).complete).toBe(true);
});

function writeManifestFixture(directory: string, manifest: any): void {
  const data = Buffer.from(
    JSON.stringify({
      manifest,
      sha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    }),
  );
  const block = Buffer.alloc(32768, 0x20);
  data.copy(block);
  fs.writeFileSync(join(directory, "output-journal-segments.json"), block);
}

test("failure after the durable format barrier keeps real historical algorithms fenced", () => {
  const f = fixture();
  const real = fs.renameSync;
  const denied = spyOn(fs, "renameSync").mockImplementation(((from: any, to: any) => {
    if (String(to).endsWith("state.json")) throw new Error("storage admission denied");
    return real(from, to);
  }) as any);
  try {
    expect(() => f.writer.append(huge)).toThrow("storage admission denied");
  } finally {
    denied.mockRestore();
  }
  assertOldRejected(f);
  const frozen = readOutputJournal(f.root, f.id);
  expect(frozen.status).toBe("ok");
  expect(frozen.frames).toEqual([]); // Only the independently proved pre-migration prefix.
  expect(frozen.complete).toBe(true);
  // No state names the manifest, so nothing was published behind the fence: the
  // next owner takes it down, starts over and leaves no orphan behind.
  const cursor = new SessionOutputJournal(f.root, f.id, f.runId).append(huge);
  expect(readOutputJournal(f.root, f.id, { after: cursor, through: cursor }).complete).toBe(true);
  assertOldRejected(f);
  const { outputJournalStorage } = JSON.parse(
    fs.readFileSync(join(f.directory, "state.json"), "utf8"),
  );
  expect(outputJournalStorage).toBeDefined();
  expect(
    fs.readdirSync(f.directory).filter((name) => name.startsWith("output-segment-")),
  ).toHaveLength(1);
});
test("a segment that holds bytes without an admitted manifest is refused, not discarded", () => {
  const f = fixture();
  const cursor = f.writer.append({ type: "text_delta", text: "published" });
  const orphan = join(f.directory, "output-segment-00000000-0000-4000-8000-000000000000.jsonl");
  fs.writeFileSync(orphan, "unexplained");
  expect(() => f.writer.append(huge)).toThrow("without an admitted manifest");
  expect(fs.readFileSync(orphan, "utf8")).toBe("unexplained");
  expect(readOutputJournal(f.root, f.id)).toMatchObject({ status: "ok", through: cursor });
});
test("every first-migration flush failure preserves rejecting bytes or an unchanged unpublished prefix", () => {
  for (let step = 1; step <= 9; step++) {
    const f = fixture();
    const original = fs.readFileSync(f.file);
    const real = fs.fsyncSync;
    let calls = 0;
    const denied = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (++calls === step) throw new Error(`migration flush ${step}`);
      return real(fd);
    });
    try {
      expect(() => f.writer.append(huge)).toThrow(`migration flush ${step}`);
    } finally {
      denied.mockRestore();
    }
    const anchor = fs.readFileSync(f.file);
    if (anchor.includes(Buffer.from("codeshell-output-segments"))) assertOldRejected(f);
    else expect(anchor).toEqual(original);
    const page = readOutputJournal(f.root, f.id);
    expect(page.frames).toEqual([]); // No attempt returned a publishable cursor.
    if (page.status !== "ok") expect(page.complete).toBe(false);
  }
});
// One case per flush: each writes 12 large segments, too much for one time limit together.
test.each([1, 2, 3, 4, 5, 6])(
  "a retention fault at flush %i never exposes a header-only anchor and preserves retained cursor recovery",
  (step) => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "retired anchor content" });
    let retained = "";
    for (let index = 0; index < 12; index++) retained = f.writer.append(huge);
    const inode = fs.statSync(f.file).ino;
    const realSync = fs.fsyncSync;
    const realTruncate = fs.ftruncateSync;
    let calls = 0;
    const denied = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (++calls === step) throw new Error(`retention flush ${step}`);
      return realSync(fd);
    });
    const checkedTruncate = spyOn(fs, "ftruncateSync").mockImplementation((fd, length) => {
      expect(fs.readFileSync(f.file, "utf8").split("\n")[1]).toContain("codeshell-output-segments");
      return realTruncate(fd, length);
    });
    try {
      expect(() => f.writer.append(huge)).toThrow(`retention flush ${step}`);
    } finally {
      denied.mockRestore();
      checkedTruncate.mockRestore();
    }
    expect(fs.statSync(f.file).ino).toBe(inode);
    assertOldRejected(f);
    const page = readOutputJournal(f.root, f.id, { after: retained, through: retained });
    expect(page.status).toBe("ok");
    expect(page.complete).toBe(true);
    expect(page.through).toBe(retained);
    const restarted = new SessionOutputJournal(f.root, f.id, f.runId);
    const latest = restarted.append({ type: "text_delta", text: "fault recovery" });
    expect(readOutputJournal(f.root, f.id, { after: latest, through: latest }).complete).toBe(true);
  },
);
test("retention truncate failure keeps a durable rejecting marker and a valid retained prefix", () => {
  const f = fixture();
  f.writer.append({ type: "text_delta", text: "retired anchor content" });
  let retained = "";
  for (let index = 0; index < 12; index++) retained = f.writer.append(huge);
  const denied = spyOn(fs, "ftruncateSync").mockImplementation(() => {
    throw new Error("retention truncate denied");
  });
  try {
    expect(() => f.writer.append(huge)).toThrow("retention truncate denied");
  } finally {
    denied.mockRestore();
  }
  expect(fs.readFileSync(f.file, "utf8").split("\n")[1]).toContain("codeshell-output-segments");
  assertOldRejected(f);
  expect(readOutputJournal(f.root, f.id, { after: retained, through: retained }).complete).toBe(
    true,
  );
});

test("active segment growth after opening a view preserves an older frozen prefix", () => {
  const f = fixture();
  f.writer.append(huge);
  const frozen = f.writer.append({ type: "text_delta", text: "frozen boundary" });
  const original = SegmentedOutputFile.prototype.currentSize;
  let appended = false;
  let latest = "";
  // The reader has opened the manifest/segment descriptors, but has not yet
  // captured its scan size. Perform a real durable append at that exact cut.
  const hook = spyOn(SegmentedOutputFile.prototype, "currentSize").mockImplementation(function () {
    if (!appended) {
      appended = true;
      latest = f.writer.append({ type: "text_delta", text: "independent late append" });
    }
    return original.call(this);
  });
  try {
    const page = readOutputJournal(f.root, f.id, { after: frozen, through: frozen });
    expect(appended).toBe(true);
    expect(page.status).toBe("ok");
    expect(page.complete).toBe(true);
    expect(page.next).toBe(frozen);
    expect(page.through).toBe(frozen);
  } finally {
    hook.mockRestore();
  }
  const current = readOutputJournal(f.root, f.id, { after: frozen });
  expect(current.status).toBe("ok");
  expect(current.through).toBe(latest);
  expect(current.frames.map((frame) => frame.event)).toEqual([
    { type: "text_delta", text: "independent late append" },
  ]);
});

test("rotation reuses written segments only while their names and identities still match", () => {
  const f = fixture();
  const initial = f.writer.append(huge);
  const path = join(f.directory, manifest(f).segments[0].name);
  const open = fs.openSync;
  let opens = 0;
  const hook = spyOn(fs, "openSync").mockImplementation(((...args: any[]) => {
    if (args[0] === path) opens++;
    return (open as any)(...args);
  }) as typeof fs.openSync);
  try {
    f.writer.append(huge);
    if (process.platform !== "win32") expect(opens).toBe(0);
    fs.renameSync(path, path + ".old");
    fs.copyFileSync(path + ".old", path);
    expect(() => f.writer.append({ type: "text_delta", text: "never" })).toThrow();
    expect(readOutputJournal(f.root, f.id, { after: initial }).complete).toBe(false);
  } finally {
    hook.mockRestore();
  }
});

test("reopening a private journal preserves a verified prefix but invalidates same-size damage", () => {
  const f = fixture();
  const through = f.writer.append(huge);
  expect(readOutputJournal(f.root, f.id, { after: through, through }).complete).toBe(true);
  const path = join(f.directory, manifest(f).segments[0].name);
  const inode = fs.statSync(path).ino;
  const read = fs.readSync;
  let bytes = 0;
  const hook = spyOn(fs, "readSync").mockImplementation(((...args: any[]) => {
    const n = (read as any)(...args);
    if (fs.fstatSync(args[0]).ino === inode) bytes += n;
    return n;
  }) as typeof fs.readSync);
  try {
    new SessionOutputJournal(f.root, f.id, f.runId);
    expect(bytes).toBe(0);
  } finally {
    hook.mockRestore();
  }
  const fd = fs.openSync(path, "r+");
  try {
    fs.writeSync(fd, Buffer.from("!"), 0, 1, 128);
  } finally {
    fs.closeSync(fd);
  }
  expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow();
  expect(readOutputJournal(f.root, f.id, { after: through, through }).complete).toBe(false);
});

test("retained descriptors have a process-wide cap and a failed append releases the burst", async () => {
  const f = fixture();
  const files = Array.from({ length: 40 }, () => new OutputAppendFiles());
  const retained: number[] = [];
  try {
    for (const burst of files) {
      const fd = fs.openSync(f.file, "r+");
      burst.retain(f.file, fd);
      burst.release(f.file, fd);
      const held = burst.borrow(f.file, true);
      if (held !== undefined) retained.push(held);
    }
    expect(retained.length).toBe(process.platform === "win32" ? 0 : 32);
    await Promise.resolve();
    for (const fd of retained) expect(() => fs.fstatSync(fd)).toThrow();
  } finally {
    for (const burst of files) burst.clear();
  }
  const opened = fs.openSync;
  let payload: number | undefined;
  const hook = spyOn(fs, "openSync").mockImplementation(((...args: any[]) => {
    const fd = (opened as any)(...args);
    if (args[0] === f.file) payload = fd;
    return fd;
  }) as typeof fs.openSync);
  try {
    const first = f.writer.append({ type: "text_delta", text: "first" });
    expect(payload).toBeDefined();
    const failed = spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw Error("payload sync failed");
    });
    try {
      expect(() => f.writer.append({ type: "text_delta", text: "uncommitted" })).toThrow(
        "payload sync failed",
      );
    } finally {
      failed.mockRestore();
    }
    expect(() => fs.fstatSync(payload!)).toThrow();
    const page = readOutputJournal(f.root, f.id, { through: first });
    expect(page.complete).toBe(true);
    expect(page.frames.map((frame) => frame.event)).toEqual([
      { type: "text_delta", text: "first" },
    ]);
  } finally {
    hook.mockRestore();
  }
});

test("a warm writer cannot acknowledge a failed Session during the watermark flush", () => {
  const f = fixture();
  f.writer.append({ type: "text_delta", text: "already published" });
  const path = join(f.directory, "state.json");
  const head = fs.statSync(join(f.directory, "output-journal-head.json")).ino;
  const sync = fs.fsyncSync;
  let changed = false;
  const hook = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    sync(fd);
    if (!changed && fs.fstatSync(fd).ino === head) {
      changed = true;
      const state = JSON.parse(fs.readFileSync(path, "utf8"));
      fs.writeFileSync(path, JSON.stringify({ ...state, outputRecoveryIncomplete: true }));
    }
  });
  try {
    expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow();
    expect(changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(path, "utf8")).outputRecoveryIncomplete).toBe(true);
    expect(readOutputJournal(f.root, f.id).complete).toBe(false);
    expect(fs.existsSync(path + ".lock")).toBe(false);
  } finally {
    hook.mockRestore();
  }
});

test("rotation cannot carry a damaged retained segment into the next verified prefix", () => {
  const f = fixture();
  f.writer.append(huge);
  const segment = join(f.directory, manifest(f).segments[0].name);
  const watermark = join(f.directory, "output-journal-head.json");
  const before = fs.readFileSync(watermark);
  const sync = fs.fsyncSync;
  let changed = false;
  const hook = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    sync(fd);
    if (changed) return;
    changed = true;
    const peer = fs.openSync(segment, "r+");
    try {
      fs.writeSync(peer, Buffer.from("!"), 0, 1, 0);
    } finally {
      fs.closeSync(peer);
    }
  });
  try {
    expect(() => f.writer.append(huge)).toThrow();
    expect(changed).toBe(true);
    expect(fs.readFileSync(watermark)).toEqual(before);
    expect(readOutputJournal(f.root, f.id).complete).toBe(false);
  } finally {
    hook.mockRestore();
  }
});

test("a failed descriptor check closes the newly opened journal and releases the lock", () => {
  const f = fixture();
  const open = fs.openSync;
  const stat = fs.fstatSync;
  let payload: number | undefined;
  const opened = spyOn(fs, "openSync").mockImplementation(((...args: any[]) => {
    const fd = (open as any)(...args);
    if (args[0] === f.file) payload = fd;
    return fd;
  }) as typeof fs.openSync);
  const failed = spyOn(fs, "fstatSync").mockImplementation(((fd: number, ...args: any[]) => {
    if (fd === payload) throw new Error("descriptor check failed");
    return (stat as any)(fd, ...args);
  }) as typeof fs.fstatSync);
  try {
    expect(() => f.writer.append({ type: "text_delta", text: "late" })).toThrow(
      "descriptor check failed",
    );
  } finally {
    opened.mockRestore();
    failed.mockRestore();
  }
  expect(payload).toBeDefined();
  expect(fs.existsSync(join(f.directory, "state.json.lock"))).toBe(false);
  expect(() => fs.fstatSync(payload!)).toThrow();
});

test("a segment close error cannot strand the state lease or the other descriptors", async () => {
  const f = fixture();
  f.writer.append(huge);
  await Promise.resolve();
  const segment = join(f.directory, manifest(f).segments[0].name);
  const files = [segment, f.file, join(f.directory, "output-journal-segments.json")];
  const held = new Map<number, string>();
  const open = fs.openSync;
  const close = fs.closeSync;
  const opened = spyOn(fs, "openSync").mockImplementation(((...args: any[]) => {
    const fd = (open as any)(...args);
    if (files.includes(args[0])) held.set(fd, args[0]);
    return fd;
  }) as typeof fs.openSync);
  const closed = spyOn(fs, "closeSync").mockImplementation((fd) => {
    const path = held.get(fd);
    held.delete(fd);
    close(fd);
    if (path === segment) throw Error("late segment close failure");
  });
  try {
    expect(() => new SessionOutputJournal(f.root, f.id, f.runId)).toThrow(
      "late segment close failure",
    );
    expect({
      lease: fs.existsSync(join(f.directory, "state.json.lock")),
      files: [...held.values()],
    }).toEqual({ lease: false, files: [] });
  } finally {
    opened.mockRestore();
    closed.mockRestore();
    for (const fd of held.keys()) close(fd);
  }
  expect(f.writer.append({ type: "text_delta", text: "next" })).toBeString();
});

test("a peer recreating a Session under the same id cannot inherit a warm writer", () => {
  const f = fixture();
  const old = f.writer.append({ type: "text_delta", text: "old" });
  const prior = fs.readFileSync(f.file);
  const moved = f.directory + "-original";
  const peer = Bun.spawnSync([
    process.execPath,
    "-e",
    'require("node:fs").renameSync(process.argv[1], process.argv[2])',
    f.directory,
    moved,
  ]);
  expect(peer.exitCode).toBe(0);
  const manager = new SessionManager(f.root);
  const fresh = manager.create(f.root, "fixture", "fixture", f.id);
  manager.startSessionRun(fresh.state, f.runId);
  const writer = new SessionOutputJournal(f.root, f.id, f.runId);
  const next = writer.append({ type: "text_delta", text: "new" });
  expect(() => f.writer.append({ type: "text_delta", text: "stale" })).toThrow();
  expect(readOutputJournal(f.root, f.id, { through: old }).complete).toBe(false);
  expect(
    readOutputJournal(f.root, f.id, { through: next }).frames.map((item) => item.event),
  ).toEqual([{ type: "text_delta", text: "new" }]);
  expect(fs.readFileSync(join(moved, "output-journal.jsonl"))).toEqual(prior);
});

for (const change of ["damaged prefix", "failed Session"])
  test(`first migration cannot publish over a ${change} during a flush`, () => {
    const f = fixture();
    f.writer.append({ type: "text_delta", text: "before" });
    const watermark = join(f.directory, "output-journal-head.json");
    const before = fs.readFileSync(watermark);
    const statePath = join(f.directory, "state.json");
    const sync = fs.fsyncSync;
    let changed = false;
    const hook = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      sync(fd);
      if (changed) return;
      if (change === "damaged prefix") {
        const text = fs.readFileSync(f.file, "utf8");
        fs.writeFileSync(f.file, text.replace('"before"', '"broken"'));
      } else {
        const temporary = fs
          .readdirSync(f.directory)
          .find((path) => path.startsWith(".output-pin-"));
        if (!temporary || fs.statSync(join(f.directory, temporary)).ino !== fs.fstatSync(fd).ino)
          return;
        const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
        fs.writeFileSync(statePath, JSON.stringify({ ...state, outputRecoveryIncomplete: true }));
      }
      changed = true;
    });
    try {
      expect(() => f.writer.append(huge)).toThrow();
      expect(changed).toBe(true);
      if (change === "failed Session")
        expect(JSON.parse(fs.readFileSync(statePath, "utf8")).outputRecoveryIncomplete).toBe(true);
      expect(fs.readFileSync(watermark)).toEqual(before);
      expect(readOutputJournal(f.root, f.id).complete).toBe(false);
    } finally {
      hook.mockRestore();
    }
  });

test("restoring to another path verifies every segment and preserves the published cursor", async () => {
  const {reclaimSessionOutput} = await import("./output-journal-reclaim.js");
  const {inspectOutputJournalRepair} = await import("./output-journal-manual-repair.js");
  const f=fixture();
  f.writer.append(huge);
  f.writer.append({type:"text_delta",text:"end of segment"});
  const state=f.manager.readSessionState(f.id)!;
  const prior=readOutputJournal(f.root,f.id);
  const copy=fs.mkdtempSync(join(tmpdir(),"restored-output-"));
  directories.push(copy);
  const folder=join(copy,f.id);
  fs.cpSync(f.directory,folder,{recursive:true});
  const path=join(folder,"state.json"), before=fs.readFileSync(path);
  expect(inspectOutputJournalRepair(copy,f.id).reason).toBe("physical_identity_changed");
  expect(fs.readFileSync(path)).toEqual(before);
  const stale=JSON.parse(before.toString("utf8"));
  stale.outputJournalHead.hash="0".repeat(64);
  fs.writeFileSync(path,JSON.stringify(stale));
  expect(()=>reclaimSessionOutput(copy,f.id,state)).toThrow();
  expect(inspectOutputJournalRepair(copy,f.id).reason).not.toBe("physical_identity_changed");
  fs.writeFileSync(path,before);
  const segment=join(folder,manifest(f).segments.at(-1).name);
  const good=fs.readFileSync(segment);
  const bad=Buffer.from(good);
  bad[0]^=1;
  fs.writeFileSync(segment,bad);
  expect(()=>reclaimSessionOutput(copy,f.id,state)).toThrow();
  expect(fs.readFileSync(path)).toEqual(before);
  fs.writeFileSync(segment,good);
  expect(reclaimSessionOutput(copy,f.id,state)?.outputJournalBinding?.journalIdentity).toBe(state.outputJournalBinding?.journalIdentity);
  expect(readOutputJournal(copy,f.id).through).toEqual(prior.through);
  new SessionOutputJournal(copy,f.id,f.runId).append({type:"text_delta",text:"resumed"});
  expect(readOutputJournal(copy,f.id).status).toBe("ok");
},30000);
