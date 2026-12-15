import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBoundedJson, writeOwnerJsonAtomic } from "./bounded-json-store.js";
import { growPastLimitAfterStat } from "../../../../../tests/helpers/grow-open-file.js";
import {
  stagedPath,
  swapStagedFileAfterWrite,
  withFixedUuid,
} from "../../../../../tests/helpers/staged-file-faults.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "codeshell-pet-json-"));
  roots.push(root);
  return root;
}

describe("bounded Pet JSON state", () => {
  test("rejects linked files for reads and writes without touching the target", async () => {
    const root = await fixture();
    const parent = join(root, "state");
    const file = join(parent, "data.json");
    const outside = join(root, "outside.json");
    await mkdir(parent);
    await writeFile(outside, JSON.stringify({ keep: true }));
    await symlink(outside, file);

    await expect(readBoundedJson(file, 1024)).rejects.toThrow(/regular file/);
    await expect(writeOwnerJsonAtomic(file, { changed: true }, 1024)).rejects.toThrow(
      /regular file/,
    );
    expect(JSON.parse(await readFile(outside, "utf8"))).toEqual({ keep: true });
  });

  test("rejects linked parents and oversized reads", async () => {
    const root = await fixture();
    const outside = join(root, "outside");
    const linked = join(root, "linked");
    await mkdir(outside);
    await symlink(outside, linked);
    await expect(writeOwnerJsonAtomic(join(linked, "data.json"), {}, 1024)).rejects.toThrow(
      /real directory/,
    );

    const oversized = join(root, "oversized.json");
    await writeFile(oversized, "x".repeat(1_025));
    await expect(readBoundedJson(oversized, 1_024)).rejects.toThrow(/bounded/);
  });

  test("a file that grows past the limit after the size check is read only to the limit", async () => {
    const root = await fixture();
    const file = join(root, "data.json");
    await writeFile(file, JSON.stringify({ keep: true }));
    const meter = { readBytes: 0 };
    await expect(
      growPastLimitAfterStat(
        (path) => path === file,
        1025,
        2,
        () => readBoundedJson(file, 1024),
        undefined,
        meter,
      ),
    ).rejects.toThrow(/bounded regular file/);
    expect(meter.readBytes).toBeLessThanOrEqual(1025);
    await writeFile(file, JSON.stringify({ keep: true }));
    expect(
      await growPastLimitAfterStat(
        (path) => path === file,
        16,
        2,
        () => readBoundedJson(file, 1024),
      ),
    ).toEqual({ keep: true });
  });

  test("an occupied temporary name fails without deleting it or the target", async () => {
    const root = await fixture();
    const file = join(root, "data.json");
    await writeFile(file, JSON.stringify({ old: true }));
    await writeFile(stagedPath(file), "foreign");
    await expect(
      withFixedUuid(() => writeOwnerJsonAtomic(file, { changed: true }, 1024)),
    ).rejects.toThrow(/EEXIST|exists/);
    expect(await readFile(stagedPath(file), "utf8")).toBe("foreign");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ old: true });
  });

  test("a staged file replaced before publication is neither published nor deleted", async () => {
    const root = await fixture();
    const file = join(root, "data.json");
    await writeFile(file, JSON.stringify({ old: true }));
    const outcome = await withFixedUuid(() =>
      swapStagedFileAfterWrite(
        (path) => path === stagedPath(file),
        "foreign",
        () => writeOwnerJsonAtomic(file, { changed: true }, 1024),
      ),
    );
    expect(outcome.swapped).toBe(true);
    expect(String(outcome.error)).toMatch(/staged state file was replaced/);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ old: true });
    expect(await readFile(stagedPath(file), "utf8")).toBe("foreign");
  });

  test("a failed replacement keeps the target and removes only its own staged file", async () => {
    const root = await fixture();
    const file = join(root, "data.json");
    await writeFile(file, JSON.stringify({ old: true }));
    await expect(
      withFixedUuid(() =>
        writeOwnerJsonAtomic(file, { changed: true }, 1024, {
          replaceFile: async () => {
            throw new Error("replace failed");
          },
        }),
      ),
    ).rejects.toThrow(/replace failed/);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ old: true });
    expect(existsSync(stagedPath(file))).toBe(false);
  });

  test("cleanup never runs against the temporary name after publication", async () => {
    const root = await fixture();
    const file = join(root, "data.json");
    await withFixedUuid(() =>
      writeOwnerJsonAtomic(file, { changed: true }, 1024, {
        replaceFile: async (from, to) => {
          await rename(from, to);
          // Another writer may legitimately reuse the name once it is free.
          await writeFile(from, "later");
        },
      }),
    );
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ changed: true });
    expect(await readFile(stagedPath(file), "utf8")).toBe("later");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});
