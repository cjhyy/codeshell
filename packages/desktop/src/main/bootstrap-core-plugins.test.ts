import { afterEach, beforeEach, describe, test, expect, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapCorePlugins,
  pluginsNeedingInstall,
  type CorePlugin,
} from "./bootstrap-core-plugins.js";

/**
 * Pure decision logic for the first-run soft pre-install (feedback#22).
 * The contract under test: marker wins (never touch again), pre-existing
 * installs get recorded not reinstalled, everything else is attempted.
 */
describe("pluginsNeedingInstall", () => {
  const core: CorePlugin[] = [{ plugin: "skill-creator", marketplace: "mimi-plugins" }];

  test("fresh machine → core plugin is attempted", () => {
    const r = pluginsNeedingInstall(core, {}, []);
    expect(r.toInstall).toEqual(core);
    expect(r.alreadyInstalled).toEqual([]);
  });

  test("marker present → never attempted again (install-once, even after user uninstall)", () => {
    const r = pluginsNeedingInstall(
      core,
      { "skill-creator@mimi-plugins": "2026-06-13T00:00:00Z" },
      [],
    );
    expect(r.toInstall).toEqual([]);
    expect(r.alreadyInstalled).toEqual([]);
  });

  test("user already installed it manually → recorded as pre-existing, not reinstalled", () => {
    const r = pluginsNeedingInstall(core, {}, ["skill-creator@mimi-plugins"]);
    expect(r.toInstall).toEqual([]);
    expect(r.alreadyInstalled).toEqual(core);
  });

  test("unrelated installed plugins don't block the attempt", () => {
    const r = pluginsNeedingInstall(core, {}, ["superpowers@official"]);
    expect(r.toInstall).toEqual(core);
  });

  test("failed attempt (no marker written) → retried on the next call", () => {
    // Simulates the silent-retry contract: a failure writes no marker, so the
    // same inputs produce the same attempt next startup.
    const first = pluginsNeedingInstall(core, {}, []);
    const second = pluginsNeedingInstall(core, {}, []);
    expect(first.toInstall).toEqual(second.toInstall);
  });
});

describe("bootstrapCorePlugins", () => {
  const previousHome = process.env.HOME;
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "bootstrap-core-plugins-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  test("a marker that cannot be read is left alone, so a removed plugin stays removed", async () => {
    const plugins = join(home, ".code-shell", "plugins");
    const marker = join(plugins, "core_plugins_installed.json");
    const install = { scope: "user", installPath: "/x", version: "1", installedAt: "t" };
    mkdirSync(marker, { recursive: true });
    // Of the two core plugins that were once installed, one has since been removed.
    writeFileSync(
      join(plugins, "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: { "skill-creator@mimi-plugins": [{ ...install, lastUpdated: "t" }] },
      }),
    );
    const saved = JSON.stringify({
      "skill-creator@mimi-plugins": "2026-06-13",
      "model-fact-finder@mimi-plugins": "2026-06-13",
    });
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // A directory in the file's place cannot be read as one, whoever runs this.
      await bootstrapCorePlugins(home);
      expect(errors.mock.calls).toEqual([["bootstrap: core plugins failed", expect.any(Error)]]);
      rmSync(marker, { recursive: true });

      writeFileSync(marker, saved.slice(0, -5));
      await bootstrapCorePlugins(home);
      expect(readFileSync(marker, "utf8")).toBe(saved.slice(0, -5));

      errors.mockClear();
      writeFileSync(marker, saved);
      await bootstrapCorePlugins(home);
      expect(readFileSync(marker, "utf8")).toBe(saved);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });
});
