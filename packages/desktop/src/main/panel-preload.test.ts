import { expect, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { panelPreloadPreference, supportsPanelPreload } from "./panel-preload";

test("a package can advertise only bounded local preloading", async () => {
  const root = await mkdtemp(join(tmpdir(), "warm-marker-"));
  try {
    await mkdir(join(root, "app"));
    const file = join(root, "app", "panel-startup.json");
    expect(await supportsPanelPreload(root)).toBe(false);
    for (const value of [
      "{",
      '{"schemaVersion":1,"preload":"service"}',
      '{"schemaVersion":1,"preload":"local","command":"start"}',
      " ".repeat(300) + '{"schemaVersion":1,"preload":"local"}',
    ]) {
      await writeFile(file, value);
      expect(await supportsPanelPreload(root)).toBe(false);
    }
    await writeFile(file, JSON.stringify({ schemaVersion: 1, preload: "local" }));
    expect(await supportsPanelPreload(root)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preload requires an exact project, app and package receipt and rechecks authorization", async () => {
  const root = await mkdtemp(join(tmpdir(), "warm-preference-"));
  try {
    const get = (project = "/a", app = "demo", digest = "hash") =>
      panelPreloadPreference(root, project, app, digest);
    expect(await get()).toBe(false);
    const deny = () => {
      throw new Error("revoked");
    };
    await expect(panelPreloadPreference(root, "/a", "demo", "hash", true, deny)).rejects.toThrow(
      "revoked",
    );
    expect(await readdir(join(root, "panel-preloads"))).toEqual([]);
    expect(await panelPreloadPreference(root, "/a", "demo", "hash", true)).toBe(true);
    expect(await get()).toBe(true);
    expect(await get("/b")).toBe(false);
    expect(await get("/a", "other")).toBe(false);
    expect(await get("/a", "demo", "upgrade")).toBe(false);
    await expect(panelPreloadPreference(root, "/a", "demo", "hash", false, deny)).rejects.toThrow(
      "revoked",
    );
    expect(await get()).toBe(true);
    await panelPreloadPreference(root, "/a", "demo", "hash", false);
    expect(await get()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
