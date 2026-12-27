import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import {
  FixtureMarketplace,
  writeVersionedPlugin,
} from "../../../tests/plugin-marketplace.fixture.js";
import {
  installedPluginsPath,
  readInstalledPlugins,
  removeInstallEntries,
} from "../installedPlugins.js";
import { approvePlugin } from "../native/approval.js";
import { installPlugin } from "../pluginInstaller.js";
import { computePluginTreeDigest, pluginContentState } from "../pluginTreeDigest.js";
import type { PluginInstallEntry } from "../types.js";
import { installPluginFromPath } from "./install.js";
import { installLocalPlugin } from "./installFromArchive.js";
import { recoverInterruptedUpdates, removeOldPluginVersions } from "./maintenance.js";
import { pluginInstallDir } from "./paths.js";
import { uninstallPluginByName } from "./uninstall.js";

const TIMEOUT_MS = 120_000;

let root: string;
let restoreHome: () => void;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cs-plugin-maintenance-")));
  restoreHome = setTestHome(join(root, "home"));
}, TIMEOUT_MS);
afterEach(() => {
  setSystemTime();
  restoreHome();
  rmSync(root, { recursive: true, force: true });
}, TIMEOUT_MS);

function installed(key: string): PluginInstallEntry {
  const entries = readInstalledPlugins().plugins[key] ?? [];
  expect(entries).toHaveLength(1);
  return entries[0]!;
}

function version(dir: string): string {
  return /^echo (\S+)/.exec(readFileSync(join(dir, "run.sh"), "utf8"))![1]!;
}

/** Recover while the first `failures` attempts to open the registry fail. */
function recoverWithUnreadableRegistry(failures: number): void {
  const open = fs.openSync;
  let remaining = failures;
  const disk = spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
    if (path === installedPluginsPath() && remaining-- > 0) throw new Error("too many open files");
    return open(path, ...rest);
  });
  try {
    recoverInterruptedUpdates();
  } finally {
    disk.mockRestore();
  }
}

async function installFromMarketplace(version: string): Promise<PluginInstallEntry> {
  const market = new FixtureMarketplace(join(root, "market"));
  writeVersionedPlugin(join(market.dir, "tool"), version);
  await market.publish({ tool: "./tool" });
  const result = await installPlugin("tool", "shop");
  if (!result.ok) throw new Error(result.error);
  return result.entry;
}

describe("an update that an earlier release left unfinished", () => {
  /** The id of a process that has ended, as the one that made the update has. */
  let ended: number;
  beforeEach(() => {
    ended = spawnSync("true").pid;
  }, TIMEOUT_MS);

  describe("of a plugin installed from a directory", () => {
    const KEY = "tool@local";

    async function install(version = "1.0.0"): Promise<PluginInstallEntry> {
      writeVersionedPlugin(join(root, "tool"), version);
      await installPluginFromPath(join(root, "tool"), "tool", "2026-01-01T00:00:00Z");
      approvePlugin(KEY);
      return installed(KEY);
    }

    test(
      "puts the files back that are still registered",
      async () => {
        const before = await install();
        renameSync(before.installPath, `${before.installPath}.bak-${ended}-${crypto.randomUUID()}`);

        recoverInterruptedUpdates();

        expect(installed(KEY)).toEqual(before);
        expect(version(before.installPath)).toBe("1.0.0");
      },
      TIMEOUT_MS,
    );

    test(
      "registers the version again that is registered no more, for the user to approve",
      async () => {
        const { installPath } = await install();
        renameSync(installPath, `${installPath}.bak-${ended}-${crypto.randomUUID()}`);
        removeInstallEntries(KEY);
        // The new version had been put in place, but not registered.
        writeVersionedPlugin(installPath, "2.0.0");

        recoverInterruptedUpdates();

        const after = installed(KEY);
        expect(version(after.installPath)).toBe("1.0.0");
        expect(after.version).toBe("1.0.0");
        expect(pluginContentState(after)).toBe("unapproved");
      },
      TIMEOUT_MS,
    );

    test(
      "does not bring a plugin back that is uninstalled later",
      async () => {
        const { installPath } = await install();
        const backup = `${installPath}.bak-${ended}-${crypto.randomUUID()}`;
        cpSync(installPath, backup, { recursive: true });

        recoverInterruptedUpdates();
        uninstallPluginByName("tool");
        recoverInterruptedUpdates();

        expect(readInstalledPlugins().plugins).toEqual({});
      },
      TIMEOUT_MS,
    );

    test(
      "leaves it alone while its process is running",
      async () => {
        const { installPath } = await install();
        renameSync(installPath, `${installPath}.bak-${process.ppid}-${crypto.randomUUID()}`);

        recoverInterruptedUpdates();

        expect(existsSync(installPath)).toBe(false);
      },
      TIMEOUT_MS,
    );

    test(
      "waits for a start that can read the registry",
      async () => {
        const before = await install();
        const registry = readFileSync(installedPluginsPath(), "utf8");
        const backup = `${before.installPath}.bak-${ended}-${crypto.randomUUID()}`;
        renameSync(before.installPath, backup);

        recoverWithUnreadableRegistry(Infinity);
        writeFileSync(installedPluginsPath(), "{");
        recoverInterruptedUpdates();

        expect(readFileSync(installedPluginsPath(), "utf8")).toBe("{");
        expect(existsSync(before.installPath)).toBe(false);
        expect(version(backup)).toBe("1.0.0");

        writeFileSync(installedPluginsPath(), registry);
        recoverInterruptedUpdates();

        expect(installed(KEY)).toEqual(before);
        expect(version(before.installPath)).toBe("1.0.0");
      },
      TIMEOUT_MS,
    );

    test(
      "does not take a failed look at the registry for a plugin that is not installed",
      async () => {
        const { installPath } = await install();
        const backup = `${installPath}.bak-${ended}-${crypto.randomUUID()}`;
        renameSync(installPath, backup);
        removeInstallEntries(KEY);
        const current = await install("2.0.0");

        recoverWithUnreadableRegistry(1);

        expect(installed(KEY)).toEqual(current);
        expect(version(current.installPath)).toBe("2.0.0");
        expect(version(backup)).toBe("1.0.0");
      },
      TIMEOUT_MS,
    );

    test(
      "leaves a copy alone that somebody else named like it",
      async () => {
        const { installPath } = await install();
        const copy = `${installPath}.bak-20260101`;
        cpSync(installPath, copy, { recursive: true });

        recoverInterruptedUpdates();

        expect(version(copy)).toBe("1.0.0");
      },
      TIMEOUT_MS,
    );
  });

  describe("of a plugin installed from a marketplace", () => {
    const KEY = "tool@shop";

    /** Install and approve 1.0.0, then rename its directory as the update did. */
    async function setAside(at?: number): Promise<PluginInstallEntry> {
      await installFromMarketplace("1.0.0");
      approvePlugin(KEY);
      const entry = installed(KEY);
      renameSync(entry.installPath, `${entry.installPath}.previous-${ended}-${at ?? Date.now()}`);
      return entry;
    }

    test(
      "puts the files back when there are no others",
      async () => {
        const before = await setAside();

        recoverInterruptedUpdates();

        expect(installed(KEY)).toEqual(before);
        expect(version(before.installPath)).toBe("1.0.0");
      },
      TIMEOUT_MS,
    );

    test(
      "registers the new files, for the user to approve, when they are in place",
      async () => {
        const before = await setAside();
        writeVersionedPlugin(before.installPath, "2.0.0");

        recoverInterruptedUpdates();

        const after = installed(KEY);
        expect(version(after.installPath)).toBe("2.0.0");
        expect(computePluginTreeDigest(after.installPath)).toEqual({
          ok: true,
          digest: after.contentDigest!,
        });
        expect(pluginContentState(after)).toBe("unapproved");
      },
      TIMEOUT_MS,
    );

    test(
      "leaves a version alone that was installed since, and what the user changed in it",
      async () => {
        const before = await setAside(Date.parse("2026-01-01T00:00:00Z"));
        writeVersionedPlugin(before.installPath, "1.0.0-edited");

        recoverInterruptedUpdates();

        expect(installed(KEY)).toEqual(before);
      },
      TIMEOUT_MS,
    );
  });
});

describe("plugin directories that no registration points to", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const start = Date.now();
  const atDay = (day: number) => setSystemTime(new Date(start + day * DAY_MS));

  const ORIGINS = {
    "a marketplace": installFromMarketplace,
    "a directory": async (version: string) => {
      const source = { kind: "dir", path: join(root, "tool") } as const;
      writeVersionedPlugin(source.path, version);
      await installLocalPlugin(source, new Date().toISOString(), "tool", { overwrite: true });
      return installed("tool@local");
    },
  };

  for (const [from, install] of Object.entries(ORIGINS)) {
    test(
      `from ${from}: a replaced version stays for the sessions that use it, and goes later`,
      async () => {
        const first = await install("1.0.0");
        atDay(30);
        const second = await install("2.0.0");

        atDay(31);
        await removeOldPluginVersions();
        expect(version(first.installPath)).toBe("1.0.0");

        atDay(38);
        await removeOldPluginVersions();
        expect(existsSync(first.installPath)).toBe(false);
        expect(version(second.installPath)).toBe("2.0.0");
      },
      TIMEOUT_MS,
    );

    test(
      `from ${from}: every version stays while it is unclear which one is installed`,
      async () => {
        const first = await install("1.0.0");
        const second = await install("2.0.0");
        const registry = readFileSync(installedPluginsPath(), "utf8");
        atDay(30);

        for (const unusable of ["{", "", registry.replaceAll("installPath", "path")]) {
          writeFileSync(installedPluginsPath(), unusable);
          await removeOldPluginVersions();
        }
        rmSync(installedPluginsPath());
        await removeOldPluginVersions();
        writeFileSync(installedPluginsPath(), registry);
        renameSync(second.installPath, join(root, "elsewhere"));
        await removeOldPluginVersions();

        expect(version(first.installPath)).toBe("1.0.0");
      },
      TIMEOUT_MS,
    );
  }

  test(
    "are not those of a plugin with the name of a directory that others are in",
    async () => {
      const source = { kind: "dir", path: join(root, "tool") } as const;
      const install = async (overwrite: boolean) => {
        for (const name of ["cache", "marketplaces"]) {
          await installLocalPlugin(source, new Date().toISOString(), name, { overwrite });
        }
      };
      const reference = "skills/review/references/style.md";
      writeVersionedPlugin(source.path, "1.0.0");
      mkdirSync(join(source.path, dirname(reference)), { recursive: true });
      writeFileSync(join(source.path, reference), "style");
      await install(false);
      const other = await installFromMarketplace("1.0.0");

      atDay(30);
      await removeOldPluginVersions();
      expect(existsSync(join(pluginInstallDir("cache"), reference))).toBe(true);

      await install(true);
      atDay(60);
      await removeOldPluginVersions();
      expect(version(other.installPath)).toBe("1.0.0");
      expect(existsSync(join(pluginInstallDir("marketplaces"), "shop"))).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    "go when an interrupted install or removal left them",
    async () => {
      const { installPath } = await installFromMarketplace("1.0.0");
      const plugins = dirname(installedPluginsPath());
      const left = [
        join(plugins, `.tmp-tool-1-${crypto.randomUUID()}`),
        join(plugins, `.tool.removed-${crypto.randomUUID()}`),
        join(dirname(installPath), "_pending_"),
      ];
      for (const dir of left) writeVersionedPlugin(dir, "1.0.0");

      await removeOldPluginVersions();
      expect(left.map((dir) => existsSync(dir))).toEqual([true, true, true]);

      atDay(8);
      await removeOldPluginVersions();
      expect(left.map((dir) => existsSync(dir))).toEqual([false, false, false]);
      expect(version(installPath)).toBe("1.0.0");
    },
    TIMEOUT_MS,
  );
});
