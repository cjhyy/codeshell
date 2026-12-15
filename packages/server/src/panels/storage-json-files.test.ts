import { expect, spyOn, test } from "bun:test";
import * as crypto from "node:crypto";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMediaJson, writeMediaJson, MAX_MEDIA_JSON_BYTES } from "./resources/storage.js";
import { readPanelAppStorage, writePanelAppStorage } from "./storage-store.js";

const FIXED = "00000000-0000-4000-8000-0000000000ff";

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "panel-json-files-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function fileHandlePrototype() {
  const handle = await open(import.meta.path, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  return prototype;
}

/** Models a writer that appends in place right after the reader checked the size. */
async function growAfterStat(file: string, bytes: number, run: () => Promise<unknown>) {
  const prototype = await fileHandlePrototype();
  const stat = prototype.stat;
  let grown = false;
  const spy = spyOn(prototype, "stat").mockImplementation(async function (
    this: unknown,
    ...args: unknown[]
  ) {
    const info = await stat.apply(this, args);
    if (!grown) {
      grown = true;
      appendFileSync(file, " ".repeat(bytes));
    }
    return info;
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

async function withFixedUuid(run: () => Promise<void>) {
  const uuid = spyOn(crypto, "randomUUID").mockReturnValue(FIXED as never);
  try {
    await run();
  } finally {
    uuid.mockRestore();
  }
}

test("Panel App storage reads stop at the quota when the file grows after its size check", async () => {
  await withRoot(async (root) => {
    const file = join(root, "storage.json");
    await writeFile(file, '{"key":"value"}');
    await expect(growAfterStat(file, 4096, () => readPanelAppStorage(file, 1024))).rejects.toThrow(
      "bounded regular file",
    );
    expect(await readPanelAppStorage(join(root, "missing.json"), 1024)).toEqual({});
  });
});

test("Panel App storage never removes a same-name temporary file it did not create", async () => {
  await withRoot(async (root) => {
    const file = join(root, "panel-app-storage", "store.json");
    await writePanelAppStorage(file, { key: 1 }, 1024);
    const foreign = `${file}.${process.pid}.${FIXED}.tmp`;
    await writeFile(foreign, "foreign");
    await withFixedUuid(async () => {
      await expect(writePanelAppStorage(file, { key: 2 }, 1024)).rejects.toMatchObject({
        code: "EEXIST",
      });
    });
    expect(await readFile(foreign, "utf8")).toBe("foreign");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ key: 1 });
  });
});

test("Panel App storage removes its own temporary file when staging fails", async () => {
  await withRoot(async (root) => {
    const file = join(root, "panel-app-storage", "store.json");
    await writePanelAppStorage(file, { key: 1 }, 1024);
    const failure = new Error("authorization lost while staging");
    await expect(
      writePanelAppStorage(file, { key: 2 }, 1024, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect((await readdir(join(root, "panel-app-storage"))).sort()).toEqual(["store.json"]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ key: 1 });
  });
});

test("media metadata reads stop at the budget when the file grows after its size check", async () => {
  await withRoot(async (root) => {
    const file = join(root, "media.json");
    await writeFile(file, '{"items":[]}');
    await expect(
      growAfterStat(file, MAX_MEDIA_JSON_BYTES, () => readMediaJson(file)),
    ).rejects.toThrow("Invalid media metadata file");
    await writeFile(file, `{"items":[]}${" ".repeat(MAX_MEDIA_JSON_BYTES - 12)}`);
    expect(await readMediaJson(file)).toEqual({ items: [] });
  });
});

test("media metadata writes never remove a same-name temporary file they did not create", async () => {
  await withRoot(async (root) => {
    const file = join(root, "media.json");
    await writeMediaJson(file, { version: 1 });
    const foreign = `${file}.${FIXED}.tmp`;
    await writeFile(foreign, "foreign");
    await withFixedUuid(async () => {
      await expect(writeMediaJson(file, { version: 2 })).rejects.toMatchObject({ code: "EEXIST" });
    });
    expect(await readFile(foreign, "utf8")).toBe("foreign");
    expect(await readMediaJson(file)).toEqual({ version: 1 });
  });
});

/** Another writer replaces the staged name with a new generation of the file. */
function replaceStaged(path: string): void {
  writeFileSync(`${path}.next`, "replacement");
  renameSync(`${path}.next`, path);
}

async function afterSync(path: () => string, run: () => Promise<unknown>) {
  const prototype = await fileHandlePrototype();
  const sync = prototype.sync;
  let swapped = false;
  const spy = spyOn(prototype, "sync").mockImplementation(async function (this: unknown) {
    await sync.call(this);
    if (!swapped) {
      swapped = true;
      replaceStaged(path());
    }
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

for (const fenced of [false, true]) {
  test(`Panel App storage never publishes or removes a replaced staging file (${fenced ? "fenced" : "async"} commit)`, async () => {
    await withRoot(async (root) => {
      const file = join(root, "panel-app-storage", "store.json");
      await writePanelAppStorage(file, { key: 1 }, 1024);
      const staged = `${file}.${process.pid}.${FIXED}.tmp`;
      let fences = 0;
      await withFixedUuid(async () => {
        await expect(
          writePanelAppStorage(
            file,
            { key: 2 },
            1024,
            async () => replaceStaged(staged),
            fenced ? () => void fences++ : undefined,
          ),
        ).rejects.toThrow("replaced");
        await rm(staged);
        await expect(
          writePanelAppStorage(file, { key: 3 }, 1024, async () => {
            replaceStaged(staged);
            throw new Error("binding lost");
          }),
        ).rejects.toThrow("binding lost");
      });
      expect(fences).toBe(0);
      expect(await readFile(staged, "utf8")).toBe("replacement");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ key: 1 });
    });
  });
}

test("media metadata never publishes or removes a replaced staging file", async () => {
  await withRoot(async (root) => {
    const file = join(root, "media.json");
    await writeMediaJson(file, { version: 1 });
    const staged = `${file}.${FIXED}.tmp`;
    await withFixedUuid(async () => {
      await expect(
        afterSync(
          () => staged,
          () => writeMediaJson(file, { version: 2 }),
        ),
      ).rejects.toThrow("replaced");
    });
    expect(await readFile(staged, "utf8")).toBe("replacement");
    expect(await readMediaJson(file)).toEqual({ version: 1 });
  });
});
