import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PetMetadataStore } from "./pet-metadata-store";

describe("PetMetadataStore", () => {
  test("atomically creates and then reuses one local pet session", async () => {
    const root = await mkdtemp(join(tmpdir(), "codeshell-pet-metadata-"));
    try {
      const filePath = join(root, "pet", "metadata.json");
      const store = new PetMetadataStore(filePath, {
        now: () => 123,
        createSessionId: () => "pet-stable",
      });
      const first = await store.ensure();
      const second = await store.ensure();

      expect(first).toEqual({
        version: 1,
        owner: "local-user",
        petId: "local-pet",
        petSessionId: "pet-stable",
        createdAt: 123,
      });
      expect(second).toEqual(first);
      expect(JSON.parse(await readFile(filePath, "utf8"))).toEqual(first);
      if (process.platform !== "win32") expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([
    ["not JSON", "not json"],
    [
      "a path for a Session id",
      JSON.stringify({
        version: 1,
        owner: "local-user",
        petId: "local-pet",
        petSessionId: "pet-stale/old",
        createdAt: 1,
      }),
    ],
  ])("a damaged identity (%s) is kept until its owner moves it away", async (_name, damaged) => {
    const root = await mkdtemp(join(tmpdir(), "codeshell-pet-corrupt-"));
    try {
      const filePath = join(root, "metadata.json");
      await writeFile(filePath, damaged, "utf8");
      const store = new PetMetadataStore(filePath, { createSessionId: () => "pet-another" });

      await expect(store.ensure()).rejects.toMatchObject({ name: "DamagedFileError" });
      expect(await readFile(filePath, "utf8")).toBe(damaged);

      await rm(filePath);
      expect((await store.ensure()).petSessionId).toBe("pet-another");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retries after a transient first persistence failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "codeshell-pet-retry-"));
    try {
      const parent = join(root, "pet");
      const filePath = join(parent, "metadata.json");
      await writeFile(parent, "blocks mkdir", "utf8");
      let sequence = 0;
      const store = new PetMetadataStore(filePath, {
        now: () => 789,
        createSessionId: () => `pet-retry-${++sequence}`,
      });

      await expect(store.ensure()).rejects.toThrow();
      await rm(parent, { force: true });
      expect((await store.ensure()).petSessionId).toBe("pet-retry-1");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
