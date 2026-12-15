import { growAtOpen } from "../../../../tests/helpers/grow-open-file.js";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InstalledPluginsV2, PluginInstallEntry } from "./types.js";
import {
  loadPluginAutomationTemplateContributions,
  loadPluginCatalog,
  readCatalogPluginManifest,
  pluginAutomationTemplateRevision,
} from "./pluginCatalog.js";

function installEntry(installPath: string, version = "1.0.0"): PluginInstallEntry {
  return {
    scope: "user",
    installPath,
    version,
    installedAt: "2026-07-14T00:00:00.000Z",
    lastUpdated: "2026-07-14T00:00:00.000Z",
  };
}

describe("loadPluginCatalog", () => {
  test("automation template revisions are stable and content-bound", () => {
    const template = {
      id: "daily-review",
      title: { default: "Daily review" },
      schedule: "1d",
      prompt: "Review pending work.",
      permissionLevel: "read-only" as const,
      workspace: "current" as const,
    };
    const revision = pluginAutomationTemplateRevision("review@local", template);
    expect(pluginAutomationTemplateRevision("review@local", { ...template })).toBe(revision);
    expect(
      pluginAutomationTemplateRevision("review@local", {
        ...template,
        prompt: "Changed prompt.",
      }),
    ).not.toBe(revision);
    expect(pluginAutomationTemplateRevision("other@local", template)).not.toBe(revision);
  });

  test("core loads Agent Plugin metadata and rejects paths outside its plugin root", () => {
    const root = mkdtempSync(join(tmpdir(), "cs-plugin-catalog-"));
    const outside = mkdtempSync(join(tmpdir(), "cs-plugin-outside-"));
    try {
      const insights = join(root, "insights");
      const legacy = join(root, "legacy");
      mkdirSync(insights, { recursive: true });
      mkdirSync(legacy, { recursive: true });
      writeFileSync(
        join(insights, ".cs-plugin-manifest.json"),
        JSON.stringify({
          schemaVersion: 1,
          name: "build-insights",
          version: "1.0.0",
          automations: {
            version: 1,
            templates: [
              {
                id: "weekday-review",
                title: { default: "Weekday review" },
                schedule: "0 9 * * 1-5",
                prompt: "Review pending builds.",
              },
            ],
          },
        }),
      );

      const installed: InstalledPluginsV2 = {
        version: 2,
        plugins: {
          "build-insights@local": [installEntry(insights)],
          "legacy@local": [installEntry(legacy, "legacy")],
          "escape@local": [installEntry(outside)],
        },
      };

      const catalog = loadPluginCatalog({ root, installed });
      expect(catalog.map((plugin) => plugin.installKey)).toEqual([
        "build-insights@local",
        "legacy@local",
      ]);
      expect(catalog[0]).toMatchObject({
        name: "build-insights",
        marketplace: "local",
        installPath: realpathSync(insights),
      });
      expect(catalog[1].manifest).toBeNull();
      expect(catalog[0].automationTemplates).toEqual([
        expect.objectContaining({ id: "weekday-review", permissionLevel: "read-only" }),
      ]);
      expect(catalog[1].automationTemplates).toEqual([]);

      expect(loadPluginAutomationTemplateContributions({ root, installed })).toEqual([
        expect.objectContaining({
          kind: "automation-template",
          installKey: "build-insights@local",
          pluginName: "build-insights",
          revision: expect.stringMatching(/^[a-f0-9]{64}$/),
          template: expect.objectContaining({ id: "weekday-review" }),
        }),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("skips an unsafe scope row and loads the next safe row for the same key", () => {
    const root = mkdtempSync(join(tmpdir(), "cs-plugin-catalog-scope-"));
    const outside = mkdtempSync(join(tmpdir(), "cs-plugin-outside-scope-"));
    try {
      const safe = join(root, "safe");
      mkdirSync(safe, { recursive: true });
      const catalog = loadPluginCatalog({
        root,
        installed: {
          version: 2,
          plugins: { "safe@local": [installEntry(outside), installEntry(safe)] },
        },
      });
      expect(catalog).toHaveLength(1);
      expect(catalog[0].installPath).toBe(realpathSync(safe));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("does not follow a canonical manifest symlink outside the plugin", () => {
    const root = mkdtempSync(join(tmpdir(), "cs-plugin-catalog-link-"));
    const plugin = join(root, "linked");
    const outside = join(root, "outside.json");
    try {
      mkdirSync(plugin, { recursive: true });
      writeFileSync(outside, JSON.stringify({ schemaVersion: 1, name: "outside", version: "1" }));
      symlinkSync(outside, join(plugin, ".cs-plugin-manifest.json"));
      const catalog = loadPluginCatalog({
        root,
        installed: {
          version: 2,
          plugins: { "linked@local": [installEntry(plugin)] },
        },
      });
      expect(catalog).toHaveLength(1);
      expect(catalog[0].manifest).toBeNull();
      expect(catalog[0].automationTemplates).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("rejects valid catalog JSON that grows beyond its limit at open", () => {
  const path = mkdtempSync(join(tmpdir(), "plugin-catalog-size-"));
  try {
    const file = join(path, ".cs-plugin-manifest.json");
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, name: "demo", version: "1.0.0" }).padEnd(4 * 1024 * 1024),
    );
    expect(readCatalogPluginManifest(path)?.name).toBe("demo");
    expect(growAtOpen(file, () => readCatalogPluginManifest(path)) === null).toBe(true);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});
