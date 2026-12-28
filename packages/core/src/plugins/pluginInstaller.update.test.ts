import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import {
  FixtureMarketplace,
  FixtureRepo,
  writeVersionedPlugin,
} from "../../tests/plugin-marketplace.fixture.js";
import { installPluginFromPath } from "./installer/install.js";
import { installLocalPlugin } from "./installer/installFromArchive.js";
import { installPluginFromSource } from "./installer/installFromSource.js";
import { parseSource } from "./installer/parseSource.js";
import { uninstallPluginByName, uninstallPluginByNameAsync } from "./installer/uninstall.js";
import { updatePluginByName } from "./installer/update.js";
import { installedPluginsPath, readInstalledPlugins } from "./installedPlugins.js";
import { createMarketplaceLifetime } from "./marketplaceManager.js";
import { loadPluginCatalog } from "./pluginCatalog.js";
import { approvePluginHooks, reviewPluginHooks, revokePluginHooks } from "./pluginHookApproval.js";
import { installPlugin, uninstallPlugin, uninstallPluginAsync } from "./pluginInstaller.js";
import { computePluginTreeDigest } from "./pluginTreeDigest.js";
import type { PluginInstallEntry } from "./types.js";

const TIMEOUT_MS = 120_000;
const INSTALLED_AT = "2026-01-01T00:00:00Z";
const UPDATED_AT = "2026-01-02T00:00:00Z";
const fixture = (name: string) => join(import.meta.dir, "../../tests", name);

describe("updating an installed plugin", () => {
  let root: string;
  let plugins: string;
  let restoreHome: () => void;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cs-plugin-update-")));
    restoreHome = setTestHome(join(root, "home"));
    plugins = join(root, "home", ".code-shell", "plugins");
  }, TIMEOUT_MS);
  afterEach(() => {
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }, TIMEOUT_MS);

  interface Origin {
    key: string;
    /** Make `version` the one the origin offers. */
    offer(version: string): Promise<void>;
    install(): Promise<unknown>;
    update(): Promise<unknown>;
  }

  const ORIGINS = {
    "a marketplace": (): Origin => {
      const market = new FixtureMarketplace(join(root, "market"));
      const install = async () => {
        const result = await installPlugin("tool", "shop");
        if (!result.ok) throw new Error(result.error);
      };
      return {
        key: "tool@shop",
        async offer(version) {
          writeVersionedPlugin(join(market.dir, "tool"), version);
          await market.publish({ tool: "./tool" });
        },
        install,
        update: install,
      };
    },
    "a local directory": (): Origin => {
      const source = join(root, "tool");
      return {
        key: "tool@local",
        offer: async (version) => writeVersionedPlugin(source, version),
        install: () => installPluginFromPath(source, "tool", INSTALLED_AT),
        update: () => updatePluginByName("tool", UPDATED_AT, true),
      };
    },
    "a git repository": (): Origin => {
      const repo = new FixtureRepo(join(root, "tool"));
      const options = { allowUnsafeTransport: true };
      return {
        key: "tool@local",
        async offer(version) {
          writeVersionedPlugin(repo.dir, version);
          repo.commit();
        },
        install: () =>
          installPluginFromSource(parseSource(repo.url, options), "tool", INSTALLED_AT),
        update: () => updatePluginByName("tool", UPDATED_AT, false, options),
      };
    },
    "another package with its name": (): Origin => {
      const source = { kind: "dir", path: join(root, "tool") } as const;
      return {
        key: "tool@local",
        offer: async (version) => writeVersionedPlugin(source.path, version),
        install: () => installLocalPlugin(source, INSTALLED_AT, "tool"),
        update: () => installLocalPlugin(source, UPDATED_AT, "tool", { overwrite: true }),
      };
    },
  };

  /** The one entry the registry has for the plugin. */
  function installed(key: string): PluginInstallEntry {
    const entries = readInstalledPlugins().plugins[key] ?? [];
    expect(entries).toHaveLength(1);
    return entries[0]!;
  }

  /** The version of the files a registration points to. */
  function version(entry: PluginInstallEntry): string {
    return /^echo (\S+)/.exec(readFileSync(join(entry.installPath, "run.sh"), "utf8"))![1]!;
  }

  /** Install or update while there is no space for a new registry. */
  async function expectNotToRegister(install: () => Promise<unknown>): Promise<void> {
    const rename = fs.renameSync;
    const disk = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === installedPluginsPath()) throw new Error("no space left on device");
      rename(from, to);
    });
    try {
      await expect(install()).rejects.toThrow("no space left on device");
    } finally {
      disk.mockRestore();
    }
  }

  for (const [from, open] of Object.entries(ORIGINS)) {
    test(
      `from ${from} leaves the version it replaces as it was`,
      async () => {
        const origin = open();
        await origin.offer("1.0.0");
        await origin.install();
        const before = installed(origin.key);
        const [{ installationKind }] = loadPluginCatalog() as [{ installationKind: string }];

        await origin.offer("2.0.0");
        await origin.update();

        const after = installed(origin.key);
        expect(version(after)).toBe("2.0.0");
        expect(after.installPath).not.toBe(before.installPath);
        expect(version(before)).toBe("1.0.0");
        expect(loadPluginCatalog()).toMatchObject([{ installationKind }]);
        expect(installationKind).not.toBe("unknown");
      },
      TIMEOUT_MS,
    );
  }

  // The arguments make a process of its own do the same update.
  for (const [from, argv] of [
    ["a marketplace", ["tool", "shop"]],
    ["a local directory", ["tool"]],
  ] as const) {
    test(
      `from ${from} can stop anywhere and the approved version is still installed`,
      async () => {
        const origin = ORIGINS[from]();
        await origin.offer("1.0.0");
        await origin.install();
        approvePluginHooks("tool");
        const before = installed(origin.key);
        await origin.offer("2.0.0");

        let interrupted = 0;
        for (;;) {
          const child = spawnSync(
            process.execPath,
            [
              "--preload",
              fixture("kill-before-rename.fixture.ts"),
              fixture("plugin-update.fixture.ts"),
              ...argv,
            ],
            {
              env: { ...process.env, KILL_BEFORE_RENAME: String(interrupted + 1) },
              encoding: "utf8",
              timeout: 60_000,
            },
          );
          if (child.signal === null) {
            expect(child.stderr).toBe("");
            expect(child.status).toBe(0);
            break;
          }
          expect(child.signal).toBe("SIGKILL");
          interrupted += 1;
          expect(installed(origin.key)).toEqual(before);
          expect(computePluginTreeDigest(before.installPath)).toEqual({
            ok: true,
            digest: before.approvedContentDigest!,
          });
          // The next attempt would otherwise wait until these count as abandoned.
          rmSync(`${plugins}.lock`, { recursive: true, force: true });
          rmSync(join(dirname(plugins), ".plugin-publication-locks"), {
            recursive: true,
            force: true,
          });
        }
        expect(interrupted).toBeGreaterThan(0);
        expect(version(installed(origin.key))).toBe("2.0.0");
      },
      TIMEOUT_MS,
    );
  }

  test(
    "changes nothing when the new version cannot be registered",
    async () => {
      const origin = ORIGINS["a local directory"]();
      await origin.offer("1.0.0");
      await origin.install();
      const before = installed(origin.key);
      await origin.offer("2.0.0");

      await expectNotToRegister(origin.update);

      expect(installed(origin.key)).toEqual(before);
      expect(version(before)).toBe("1.0.0");
      const scripts = readdirSync(plugins, { recursive: true, encoding: "utf8" });
      expect(scripts.filter((file) => file.endsWith("run.sh"))).toEqual(["tool/run.sh"]);
    },
    TIMEOUT_MS,
  );

  test("a closed marketplace cannot publish a staged replacement", async () => {
    const origin = ORIGINS["a marketplace"]();
    await origin.offer("1.0.0");
    await origin.install();
    const original = installed(origin.key);
    await origin.offer("2.0.0");
    // The worker can see its owner's closing flag before JS receives the abort.
    const lifetime = createMarketplaceLifetime(new AbortController().signal, () => true);
    await expect(lifetime.run(origin.update)).rejects.toThrow("Marketplace is closing");
    expect(installed(origin.key)).toEqual(original);
    expect(version(original)).toBe("1.0.0");
  }, TIMEOUT_MS);

  test(
    "can install a plugin again whose first installation could not be registered",
    async () => {
      const origin = ORIGINS["a local directory"]();
      await origin.offer("1.0.0");
      await expectNotToRegister(origin.install);

      await origin.install();

      expect(version(installed(origin.key))).toBe("1.0.0");
    },
    TIMEOUT_MS,
  );

  test(
    "keeps the files of a new version that is registered, whatever fails afterwards",
    async () => {
      const origin = ORIGINS["a local directory"]();
      await origin.offer("1.0.0");
      await origin.install();
      await origin.offer("2.0.0");

      const { openSync: open, renameSync: rename } = fs;
      let registered = false;
      const disk = [
        spyOn(fs, "renameSync").mockImplementation((from, to) => {
          rename(from, to);
          if (to !== installedPluginsPath()) return;
          registered = true;
          // A lock that is not empty cannot be released.
          mkdirSync(join(`${plugins}.lock`, "busy"));
        }),
        spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
          if (registered && path === installedPluginsPath()) throw new Error("too many open files");
          return open(path, ...rest);
        }),
      ];
      try {
        await expect(origin.update()).rejects.toThrow("not empty");
      } finally {
        for (const spy of disk) spy.mockRestore();
      }

      expect(version(installed(origin.key))).toBe("2.0.0");
    },
    TIMEOUT_MS,
  );

  test(
    "does not let another package take its name without being told to",
    async () => {
      const origin = ORIGINS["a local directory"]();
      await origin.offer("1.0.0");
      await origin.install();
      await origin.offer("2.0.0");
      await origin.update();

      await expect(origin.install()).rejects.toThrow("already installed");
      expect(version(installed(origin.key))).toBe("2.0.0");
    },
    TIMEOUT_MS,
  );

  for (const [from, how, uninstall] of [
    ["a marketplace", "at once", async () => void uninstallPlugin("tool", "shop")],
    ["a marketplace", "in the background", () => uninstallPluginAsync("tool", "shop")],
    ["a local directory", "at once", async () => uninstallPluginByName("tool")],
    ["a local directory", "in the background", () => uninstallPluginByNameAsync("tool")],
  ] as const) {
    test(
      `from ${from}: uninstalling it ${how} leaves no version behind`,
      async () => {
        const origin = ORIGINS[from]();
        for (const version of ["1.0.0", "2.0.0", "3.0.0"]) {
          await origin.offer(version);
          await (version === "1.0.0" ? origin.install() : origin.update());
        }

        await uninstall();

        expect(readInstalledPlugins().plugins).toEqual({});
        const scripts = readdirSync(plugins, { recursive: true, encoding: "utf8" }).filter(
          (file) => file.endsWith("run.sh") && !file.startsWith("marketplaces"),
        );
        expect(scripts).toEqual([]);
      },
      TIMEOUT_MS,
    );
  }

  test(
    "an approval withdrawn while the plugin is being fetched stays withdrawn",
    async () => {
      const origin = ORIGINS["a marketplace"]();
      await origin.offer("1.0.0");
      await origin.install();
      approvePluginHooks("tool");

      const update = origin.update();
      revokePluginHooks("tool");
      await update;

      expect(reviewPluginHooks("tool")).toMatchObject([{ status: "pending" }]);
    },
    TIMEOUT_MS,
  );
});
