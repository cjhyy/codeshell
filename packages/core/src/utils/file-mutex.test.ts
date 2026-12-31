// Lost-update protection for shared JSON files.
//
// Several subsystems did `read → modify → writeFileSync` with no cross-process
// lock. Atomic rename prevents a torn file but NOT a lost update: two writers
// both read revision N and both write N+1, so one change disappears. Measured on
// this repo before the fix: 48 concurrent settings writers (distinct keys) left
// 17 keys; 48 AutoDream increments recorded 1–2.
//
// These tests spawn REAL processes so the cross-process path is what is
// exercised — an in-process test would pass even with no lock at all.
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireFileLock,
  acquireLockOnPath,
  mutateJsonFile,
  writeFileAtomic,
} from "./file-mutex.js";

const MUTEX_MODULE = join(import.meta.dir, "file-mutex.ts");

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "file-mutex-"));
}

describe("writeFileAtomic", () => {
  test("publishes once in exclusive mode and removes staging files after a collision", () => {
    const dir = tmp();
    try {
      const file = join(dir, "state.json");
      const settings = { mode: 0o600, exclusive: true };
      writeFileAtomic(file, Buffer.from("first"), settings);
      expect(() => writeFileAtomic(file, "second", settings)).toThrow(
        expect.objectContaining({ code: "EEXIST" }),
      );
      expect(readFileSync(file, "utf8")).toBe("first");
      expect(readdirSync(dir)).toEqual(["state.json"]);
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);

      writeFileAtomic(file, "replacement", 0o600);
      expect(readFileSync(file, "utf8")).toBe("replacement");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("does not recreate a parent owned by the caller", () => {
    const dir = tmp();
    try {
      const file = join(dir, "removed", "state.json");
      expect(() => writeFileAtomic(file, "next", { createParent: false })).toThrow(
        expect.objectContaining({ code: "ENOENT" }),
      );
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mutateJsonFile", () => {
  test("reloads inside the lock so it never writes back a stale snapshot", () => {
    const dir = tmp();
    try {
      const file = join(dir, "state.json");
      writeFileSync(file, JSON.stringify({ a: 1 }));

      // Simulate the classic bug shape: capture a snapshot BEFORE mutating, then
      // let another writer land, then mutate. The mutation must observe the
      // other writer's value, not the stale capture.
      const stale = JSON.parse(readFileSync(file, "utf-8")) as Record<string, number>;
      mutateJsonFile<Record<string, number>>(file, {
        parse: (raw) => (raw ? JSON.parse(raw) : {}),
        serialize: (v) => JSON.stringify(v),
        mutation: (current) => ({ value: { ...current, b: 2 } }),
      });

      const observed: Record<string, number>[] = [];
      mutateJsonFile<Record<string, number>>(file, {
        parse: (raw) => (raw ? JSON.parse(raw) : {}),
        serialize: (v) => JSON.stringify(v),
        mutation: (current) => {
          observed.push(current);
          return { value: { ...current, c: 3 } };
        },
      });

      expect(stale).toEqual({ a: 1 });
      // Saw the intervening write.
      expect(observed[0]).toEqual({ a: 1, b: 2 });
      expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ a: 1, b: 2, c: 3 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("treats a missing file as empty and creates it", () => {
    const dir = tmp();
    try {
      const file = join(dir, "nested", "new.json");
      mutateJsonFile<Record<string, number>>(file, {
        parse: (raw) => (raw === undefined ? {} : JSON.parse(raw)),
        serialize: (v) => JSON.stringify(v),
        mutation: (current) => ({ value: { ...current, created: 1 } }),
      });
      expect(JSON.parse(readFileSync(file, "utf-8"))).toEqual({ created: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a mutation returning no value does not rewrite the file", () => {
    const dir = tmp();
    try {
      const file = join(dir, "state.json");
      writeFileAtomic(file, JSON.stringify({ keep: true }));
      const before = readFileSync(file, "utf-8");
      const result = mutateJsonFile<Record<string, unknown>, string>(file, {
        parse: (raw) => (raw ? JSON.parse(raw) : {}),
        serialize: (v) => JSON.stringify(v),
        mutation: () => ({ result: "no-op" }),
      });
      expect(result).toBe("no-op");
      expect(readFileSync(file, "utf-8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects linked and oversized state before reading it", () => {
    const dir = tmp();
    try {
      const outside = join(dir, "outside.json");
      const linked = join(dir, "linked.json");
      writeFileSync(outside, JSON.stringify({ keep: true }));
      symlinkSync(outside, linked);
      const mutate = (file: string) =>
        mutateJsonFile<Record<string, unknown>>(file, {
          parse: (raw) => (raw ? JSON.parse(raw) : {}),
          serialize: JSON.stringify,
          mutation: (current) => ({ value: { ...current, changed: true } }),
          maxBytes: 32,
        });

      expect(() => mutate(linked)).toThrow(/bounded regular file/);
      expect(JSON.parse(readFileSync(outside, "utf8"))).toEqual({ keep: true });
      const oversized = join(dir, "oversized.json");
      writeFileSync(oversized, "x".repeat(33));
      expect(() => mutate(oversized)).toThrow(/bounded regular file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects serialized state beyond the configured bound", () => {
    const dir = tmp();
    try {
      const file = join(dir, "state.json");
      expect(() =>
        mutateJsonFile(file, {
          parse: () => ({}),
          serialize: () => "x".repeat(33),
          mutation: () => ({ value: {} }),
          maxBytes: 32,
        }),
      ).toThrow(/exceeds/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("48 concurrent PROCESSES each adding a distinct key lose nothing", async () => {
    const dir = tmp();
    try {
      const file = join(dir, "keys.json");
      writeFileAtomic(file, JSON.stringify({ sentinel: "keep" }));

      const total = 48;
      const script = (key: string) => `
        import { mutateJsonFile } from ${JSON.stringify(MUTEX_MODULE)};
        mutateJsonFile(${JSON.stringify(file)}, {
          parse: (raw) => (raw ? JSON.parse(raw) : {}),
          serialize: (v) => JSON.stringify(v),
          mutation: (current) => ({ value: { ...current, ${JSON.stringify(key)}: 1 } }),
        });
      `;

      // Spawn all writers, then await them together so they genuinely contend.
      const procs = Array.from({ length: total }, (_, i) =>
        Bun.spawn([process.execPath, "-e", script(`k${i}`)], {
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const codes = await Promise.all(procs.map((p) => p.exited));

      expect(codes.every((c) => c === 0)).toBe(true);
      const final = JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>;
      // Pre-fix this was ~17 of 48.
      for (let i = 0; i < total; i += 1) {
        expect(final[`k${i}`]).toBe(1);
      }
      // An unrelated pre-existing key must survive too.
      expect(final.sentinel).toBe("keep");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("48 concurrent PROCESSES incrementing one counter lose no increments", async () => {
    // The AutoDream cadence shape: read → +1 → write.
    const dir = tmp();
    try {
      const file = join(dir, "counter.json");
      writeFileAtomic(file, JSON.stringify({ n: 0 }));

      const total = 48;
      const script = `
        import { mutateJsonFile } from ${JSON.stringify(MUTEX_MODULE)};
        mutateJsonFile(${JSON.stringify(file)}, {
          parse: (raw) => (raw ? JSON.parse(raw) : { n: 0 }),
          serialize: (v) => JSON.stringify(v),
          mutation: (current) => ({ value: { n: current.n + 1 } }),
        });
      `;
      const procs = Array.from({ length: total }, () =>
        Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" }),
      );
      const codes = await Promise.all(procs.map((p) => p.exited));

      expect(codes.every((c) => c === 0)).toBe(true);
      // Pre-fix this recorded 1–2.
      expect((JSON.parse(readFileSync(file, "utf-8")) as { n: number }).n).toBe(total);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("lock acquisition errors", () => {
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a permission error fails immediately instead of blocking for the contention budget",
    () => {
      const dir = tmp();
      const stateDir = join(dir, "hub");
      mkdirSync(stateDir);
      // The lock is created beside the state directory, so a read-only parent
      // makes every attempt fail with EACCES. Retrying cannot fix that, and
      // the retry loop sleeps synchronously, freezing the whole Host.
      chmodSync(dir, 0o500);
      try {
        const started = Date.now();
        let error: NodeJS.ErrnoException | undefined;
        try {
          acquireFileLock(join(stateDir, "auth.json"))();
        } catch (caught) {
          error = caught as NodeJS.ErrnoException;
        }
        expect(error?.code).toBe("EACCES");
        expect(Date.now() - started).toBeLessThan(1_000);
      } finally {
        chmodSync(dir, 0o700);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("never waits for a lock held by this process", () => {
    const dir = tmp();
    try {
      const release = acquireLockOnPath(dir);
      try {
        const started = Date.now();
        expect(() =>
          acquireLockOnPath(dir, 150, () => {
            throw new Error("write revoked");
          }),
        ).toThrow("write revoked");
        expect(() => acquireLockOnPath(dir, 150)).toThrow(
          expect.objectContaining({ code: "ELOCKED" }),
        );
        expect(Date.now() - started).toBeLessThan(150);
      } finally {
        release();
      }
      acquireLockOnPath(dir)();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
