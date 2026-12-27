import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stagedPath, withFixedUuid } from "../../../../tests/helpers/staged-file-faults.js";
import { CronScheduler, type CronJob } from "./scheduler.js";
import { CronStore } from "./store.js";

/** Permission bits do not stop root or Windows, so those runs rely on the other cases. */
const permissionsApply = process.platform !== "win32" && process.getuid?.() !== 0;

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cron-unreadable-"));
  file = join(dir, "cron.json");
});

afterEach(() => {
  if (existsSync(file)) chmodSync(file, 0o600);
  rmSync(dir, { recursive: true, force: true });
});

function job(over: Partial<CronJob> = {}): CronJob {
  return {
    id: "1",
    name: "nightly",
    schedule: "1h",
    prompt: "do work",
    enabled: true,
    runCount: 0,
    createdAt: 1_000,
    ...over,
  };
}

const copies = () => readdirSync(dir).filter((name) => name.startsWith("cron.json.corrupt-"));

for (const strictRead of [false, true]) {
  const open = () => new CronStore(file, { strictRead });
  /** The two ways a host changes tasks: a store transaction and the scheduler API. */
  const writes: Array<[string, () => unknown]> = [
    ["mutate", () => open().mutate((jobs) => ({ jobs, result: null }))],
    ["save", () => open().save([job({ id: "new" })])],
    [
      "create",
      () => {
        const scheduler = new CronScheduler(open());
        scheduler.setExecutionEnabled(false);
        return scheduler.create("another", "1h", "more work");
      },
    ],
  ];

  describe(`an unreadable task file, ${strictRead ? "strict" : "lenient"} host`, () => {
    test.skipIf(!permissionsApply)("keeps every task while the file cannot be opened", () => {
      open().save([job(), job({ id: "2", name: "weekly" })]);
      const bytes = readFileSync(file);
      chmodSync(file, 0o000);
      expect(() => open().load()).toThrow(/EACCES/);
      for (const [name, write] of writes) expect(write, name).toThrow(/EACCES/);
      chmodSync(file, 0o600);
      expect(readFileSync(file).equals(bytes)).toBe(true);
      expect(copies()).toEqual([]);
      // Readable again: the same tasks are there and can be changed.
      open().mutate((jobs) => ({ jobs: jobs.slice(1), result: null }));
      expect(
        open()
          .load()
          .map((row) => row.id),
      ).toEqual(["2"]);
    });

    test("does not treat something else at the path as an empty store", () => {
      open().save([job()]);
      const parked = join(dir, "parked");
      renameSync(file, parked);
      mkdirSync(file);
      expect(() => open().load()).toThrow();
      for (const [name, write] of writes) expect(write, name).toThrow();
      expect(statSync(file).isDirectory()).toBe(true);
      rmSync(file, { recursive: true });
      renameSync(parked, file);
      expect(open().load()).toHaveLength(1);
    });

    test("keeps a truncated file and one copy of it, and says which files they are", () => {
      open().save([job(), job({ id: "2" })]);
      const bytes = readFileSync(file);
      const damaged = bytes.subarray(0, bytes.length - 40);
      writeFileSync(file, damaged);
      expect(() => open().load()).toThrow(/cron\.json is damaged/);
      for (const [name, write] of writes) expect(write, name).toThrow(/cron\.json is damaged/);
      expect(readFileSync(file).equals(damaged)).toBe(true);
      const [copy, ...rest] = copies();
      expect(rest).toEqual([]);
      expect(readFileSync(join(dir, copy!)).equals(damaged)).toBe(true);
      if (process.platform !== "win32") expect(statSync(join(dir, copy!)).mode & 0o777).toBe(0o600);
      expect(writes[0]![1]).toThrow(copy);
      // Nothing from the file, such as a prompt, may appear in the message.
      expect(writes[0]![1]).not.toThrow(/do work/);
      writeFileSync(file, bytes);
      open().mutate((jobs) => ({ jobs: [...jobs, job({ id: "3" })], result: null }));
      expect(open().load()).toHaveLength(3);
    });

    test("refuses JSON that is not a task list, and keeps a copy of it", () => {
      for (const bytes of ["null", "[]", "{}", '{"version":1,"jobs":{"a":1}}']) {
        writeFileSync(file, bytes);
        const known = copies().length;
        expect(() => open().load(), bytes).toThrow(/does not contain a task list/);
        for (const [name, write] of writes)
          expect(write, `${name} ${bytes}`).toThrow(/does not contain a task list/);
        expect(readFileSync(file, "utf8")).toBe(bytes);
        expect(copies()).toHaveLength(known + 1);
      }
    });

    test("refuses to replace a file written by a newer version", () => {
      const bytes = JSON.stringify({ version: 2, jobs: [job()], later: true });
      writeFileSync(file, bytes);
      expect(() => open().load()).toThrow(/newer version/);
      for (const [name, write] of writes) expect(write, name).toThrow(/newer version/);
      expect(readFileSync(file, "utf8")).toBe(bytes);
      expect(copies()).toEqual([]);
    });

    test("refuses a file that lists more tasks than it can hold instead of dropping the rest", () => {
      const jobs = Array.from({ length: 4_097 }, (_, index) => job({ id: `job-${index}` }));
      const bytes = JSON.stringify({ version: 1, jobs });
      writeFileSync(file, bytes);
      expect(() => open().load()).toThrow(/maximum job count/);
      for (const [name, write] of writes) expect(write, name).toThrow(/maximum job count/);
      expect(readFileSync(file, "utf8")).toBe(bytes);
    });

    test("skips a record it cannot use, and writes it back unchanged", () => {
      const strange = {
        ...job({ id: "strange" }),
        permissionLevel: "from-a-later-version",
        x: [1],
      };
      const twin = { ...job({ id: "1", name: "second row with the same id" }) };
      writeFileSync(
        file,
        JSON.stringify({ version: 1, jobs: [job(), null, strange, twin, job({ id: "2" })] }),
      );
      const rows = () => JSON.parse(readFileSync(file, "utf8")).jobs as Array<CronJob | null>;
      const scheduler = new CronScheduler(open());
      scheduler.setExecutionEnabled(false);
      scheduler.loadJobs();
      expect(scheduler.list().map((row) => row.name)).toEqual(["nightly", "nightly"]);
      const added = scheduler.create("another", "1h", "more work");
      expect(rows()).toContainEqual(strange as unknown as CronJob);
      expect(rows()).toContainEqual(null);
      expect(rows()).toContainEqual(twin);
      expect(
        open()
          .load()
          .map((row) => row.id),
      ).toEqual(["1", "2", added.id]);
      // Deleting a task must not promote a second row carrying the same id.
      expect(scheduler.delete("1")).toBe(true);
      expect(
        open()
          .load()
          .map((row) => row.id),
      ).toEqual(["2", added.id]);
      expect(rows()).toContainEqual(strange as unknown as CronJob);
    });

    test("a failed write reports the error and leaves the saved tasks alone", async () => {
      open().save([job()]);
      const bytes = readFileSync(file);
      writeFileSync(stagedPath(file), "occupied");
      await withFixedUuid(async () => {
        for (const [name, write] of writes.slice(0, 2)) expect(write, name).toThrow(/EEXIST/);
      });
      rmSync(stagedPath(file));
      expect(readFileSync(file).equals(bytes)).toBe(true);
      open().save([job({ id: "after" })]);
      expect(open().load()[0]!.id).toBe("after");
    });
  });
}
