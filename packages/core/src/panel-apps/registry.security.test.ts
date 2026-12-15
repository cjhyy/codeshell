import { growAtOpenAsync } from "../../../../tests/helpers/grow-open-file.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as crypto from "node:crypto";
import { mkdir, mkdtemp, stat, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readInstalledPanelAppsRegistry, upsertInstalledPanelAppRecord } from "./registry.js";
import { panelAppsRegistryPath } from "./paths.js";

let root: string;
let previousHome: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "codeshell-panel-registry-"));
  previousHome = process.env.HOME;
  process.env.HOME = root;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

const record = {
  id: "safe-app",
  version: "1.0.0",
  source: "marketplace",
  installedAt: "2026-08-13T00:00:00.000Z",
  lastUpdated: "2026-08-13T00:00:00.000Z",
};

describe("Panel App registry persistence", () => {
  test("round-trips a bounded owner-only registry", async () => {
    await upsertInstalledPanelAppRecord(record);
    expect(await readInstalledPanelAppsRegistry()).toEqual([record]);
  });

  test("reads corrupt JSON as empty but refuses to overwrite it", async () => {
    const path = panelAppsRegistryPath();
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "{broken");
    expect(await readInstalledPanelAppsRegistry()).toEqual([]);
    await expect(upsertInstalledPanelAppRecord(record)).rejects.toThrow(/corrupt/);
    expect(await readFile(path, "utf8")).toBe("{broken");
  });

  test("rejects linked registry files without touching their targets", async () => {
    const path = panelAppsRegistryPath();
    await mkdir(join(path, ".."), { recursive: true });
    const outside = join(root, "outside.json");
    await writeFile(outside, JSON.stringify({ keep: true }));
    await symlink(outside, path);
    expect(await readInstalledPanelAppsRegistry()).toEqual([]);
    await expect(upsertInstalledPanelAppRecord(record)).rejects.toThrow(
      /corrupt.*bounded regular/i,
    );
    expect(JSON.parse(await readFile(outside, "utf8"))).toEqual({ keep: true });
  });

  test("rejects an oversized registry before parsing", async () => {
    const path = panelAppsRegistryPath();
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, "x".repeat(4 * 1024 * 1024 + 1));
    expect(await readInstalledPanelAppsRegistry()).toEqual([]);
    await expect(upsertInstalledPanelAppRecord(record)).rejects.toThrow(
      /corrupt.*bounded regular/i,
    );
  });
});

test("concurrent registry updates retain both records with private permissions", async () => {
  const second = { ...record, id: "z-app" };
  await Promise.all([second, record].map(upsertInstalledPanelAppRecord));
  expect(await readInstalledPanelAppsRegistry({ strict: true })).toEqual([record, second]);
  if (process.platform !== "win32")
    expect((await stat(panelAppsRegistryPath())).mode & 0o777).toBe(0o600);
});

test("a panel staging collision cannot remove the other file", async () => {
  await upsertInstalledPanelAppRecord(record);
  const path = panelAppsRegistryPath();
  const id = crypto.randomUUID();
  const temp = path + "." + process.pid + "." + id + ".tmp";
  await writeFile(temp, "other");
  const hook = spyOn(crypto, "randomUUID").mockReturnValue(id);
  try {
    await expect(upsertInstalledPanelAppRecord({ ...record, id: "later" })).rejects.toMatchObject({
      code: "EEXIST",
    });
  } finally {
    hook.mockRestore();
  }
  expect(await readFile(temp, "utf8")).toBe("other");
  expect(await readInstalledPanelAppsRegistry()).toEqual([record]);
});

test.each(["rename", "chmod"] as const)(
  "panel %s failure keeps the expected visible version",
  async (op) => {
    if (op === "chmod" && process.platform === "win32") return;
    const path = panelAppsRegistryPath();
    await upsertInstalledPanelAppRecord(record);
    const before = await readFile(path);
    const rename = fs.rename;
    const probe = await fs.open(path, "r");
    const prototype = Object.getPrototypeOf(probe) as fs.FileHandle;
    await probe.close();
    const hook =
      op === "rename"
        ? spyOn(fs, "rename").mockImplementation(async (from, to) => {
            if (to === path) throw new Error("denied rename");
            return rename(from, to);
          })
        : spyOn(prototype, "chmod").mockRejectedValue(new Error("denied chmod"));
    try {
      await expect(upsertInstalledPanelAppRecord({ ...record, id: "later" })).rejects.toThrow(
        "denied " + op,
      );
    } finally {
      hook.mockRestore();
    }
    if (op === "chmod") {
      expect((await readInstalledPanelAppsRegistry()).map((app) => app.id)).toEqual([
        "later",
        record.id,
      ]);
    } else {
      expect(await readFile(path)).toEqual(before);
    }
    expect((await fs.readdir(join(path, ".."))).filter((name) => name.endsWith(".tmp"))).toEqual(
      [],
    );
  },
);

test("a partial panel write is private and cannot replace the registry", async () => {
  const path = panelAppsRegistryPath();
  await upsertInstalledPanelAppRecord(record);
  const before = await readFile(path);
  const probe = await fs.open(path, "r");
  const prototype = Object.getPrototypeOf(probe) as fs.FileHandle;
  await probe.close();
  const hook = spyOn(prototype, "writeFile").mockImplementation(async function (
    this: fs.FileHandle,
  ) {
    await this.write("{");
    if (process.platform !== "win32") expect((await this.stat()).mode & 0o077).toBe(0);
    throw new Error("partial panel write");
  });
  try {
    await expect(upsertInstalledPanelAppRecord(record)).rejects.toThrow("partial panel write");
  } finally {
    hook.mockRestore();
  }
  expect(await readFile(path)).toEqual(before);
  expect(await fs.readdir(join(path, ".."))).toEqual(["installed.json"]);
});

test("a panel registry directory link cannot redirect a mutation", async () => {
  const dir = join(panelAppsRegistryPath(), "..");
  await mkdir(join(dir, ".."), { recursive: true });
  const outside = join(root, "other");
  await mkdir(outside);
  await symlink(outside, dir, "junction");
  await expect(upsertInstalledPanelAppRecord(record)).rejects.toThrow(/real directory/);
  expect(await fs.readdir(outside)).toEqual([]);
});

test("growth at open cannot authorize a panel registry rewrite", async () => {
  await upsertInstalledPanelAppRecord(record);
  const path = panelAppsRegistryPath();
  const bytes = (await readFile(path, "utf8")).padEnd(4 * 1024 * 1024);
  await writeFile(path, bytes);
  await expect(growAtOpenAsync(path, () => upsertInstalledPanelAppRecord(record))).rejects.toThrow(
    /corrupt.*bounded regular/,
  );
  expect((await readFile(path, "utf8")) === bytes + " ").toBe(true);
});

test.each(["close", "replace"])(
  "panel staging %s failure leaves the prior registry intact",
  async (fault) => {
    const path = panelAppsRegistryPath();
    await upsertInstalledPanelAppRecord(record);
    const before = await readFile(path);
    const probe = await fs.open(path, "r");
    const prototype = Object.getPrototypeOf(probe) as fs.FileHandle;
    await probe.close();
    const write = prototype.writeFile;
    let temp = "";
    const hook = spyOn(prototype, "writeFile").mockImplementation(async function (
      this: fs.FileHandle,
      ...args: Parameters<fs.FileHandle["writeFile"]>
    ) {
      await write.apply(this, args);
      const dir = join(path, "..");
      temp = join(dir, (await fs.readdir(dir)).find((name) => name.endsWith(".tmp"))!);
      const close = this.close.bind(this);
      this.close = async () => {
        await close();
        if (fault === "close") throw Error("delayed close error");
        await fs.rename(temp, temp + ".moved");
        await writeFile(temp, "different writer");
      };
    });
    try {
      await expect(upsertInstalledPanelAppRecord({ ...record, id: "new-app" })).rejects.toThrow(
        fault === "close" ? "delayed close error" : "staging file",
      );
    } finally {
      hook.mockRestore();
    }
    expect(await readFile(path)).toEqual(before);
    if (fault === "replace") expect(await readFile(temp, "utf8")).toBe("different writer");
    else expect(await fs.readdir(join(path, ".."))).toEqual(["installed.json"]);
  },
);
