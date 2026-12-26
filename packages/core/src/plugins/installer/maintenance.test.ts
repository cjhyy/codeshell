import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import {
  cpSync,
  existsSync,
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
import { recoverInterruptedUpdates } from "./maintenance.js";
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
