import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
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
import { join } from "node:path";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { AgentWorker } from "../../../tests/agent-worker.fixture.js";
import { writeVersionedPlugin } from "../../../tests/plugin-marketplace.fixture.js";
import { installPluginFromPath } from "../../plugins/installer/install.js";
import { installLocalPlugin } from "../../plugins/installer/installFromArchive.js";
import { uninstallPluginByName } from "../../plugins/installer/uninstall.js";
import { installedPluginsPath } from "../../plugins/installedPlugins.js";
import { listPluginHooks } from "../../plugins/loadPluginHooks.js";
import { approvePluginHooks, revokePluginHooks } from "../../plugins/pluginHookApproval.js";

const TIMEOUT_MS = 120_000;

describe("plugins in the worker process", () => {
  let root: string;
  let log: string;
  let worker: AgentWorker | undefined;
  let restoreHome: () => void;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "stdio-plugins-")));
    restoreHome = setTestHome(join(root, "home"));
    log = join(root, "log");
  }, TIMEOUT_MS);
  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }, TIMEOUT_MS);

  function directory(name: string): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** What the hooks have noted since the last call. */
  function noted(): string[] {
    if (!existsSync(log)) return [];
    const lines = readFileSync(log, "utf8").trim().split("\n");
    rmSync(log);
    return lines;
  }

  test(
    "the version an interrupted update had set aside works again",
    async () => {
      writeVersionedPlugin(join(root, "tool"), "1.0.0", log);
      const dir = await installPluginFromPath(join(root, "tool"), "tool", "2026-01-01T00:00:00Z");
      approvePluginHooks("tool");
      const { pid } = spawnSync(process.execPath, ["--version"]);
      renameSync(dir, `${dir}.bak-${pid}-${crypto.randomUUID()}`);

      worker = await AgentWorker.start(directory("project"));
      await worker.run("session", directory("project"));

      expect(noted()).toEqual(["1.0.0"]);
    },
    TIMEOUT_MS,
  );

  test(
    "a version that was replaced long ago is deleted",
    async () => {
      const source = { kind: "dir", path: join(root, "tool") } as const;
      const install = async (version: string) => {
        writeVersionedPlugin(source.path, version, log);
        const options = { overwrite: true };
        return installLocalPlugin(source, "2026-01-01T00:00:00Z", "tool", options);
      };
      const replaced = await install("1.0.0");
      const current = await install("2.0.0");

      const clock = join(import.meta.dir, "../../../tests/month-ahead.fixture.ts");
      worker = await AgentWorker.start(directory("project"), ["--preload", clock]);
      while (existsSync(replaced.dir)) await Bun.sleep(20);

      expect(existsSync(current.dir)).toBe(true);
    },
    TIMEOUT_MS,
  );

  test(
    "a hook runs in the directory of its session, or in the one the settings give it",
    async () => {
      const note = `{ pwd; echo "$CODESHELL_HOOK_CWD"; cat; echo; } >> '${log}'`;
      writeVersionedPlugin(join(root, "tool"), "1.0.0");
      writeFileSync(join(root, "tool", "run.sh"), note);
      await installPluginFromPath(join(root, "tool"), "tool", "2026-01-01T00:00:00Z");
      approvePluginHooks("tool");
      // Hosts start the worker in the directory of the first session.
      worker = await AgentWorker.start(directory("first"));
      const hook = { event: "user_prompt_submit", command: note };
      const chosen = directory("chosen");
      worker.saveSettings({ hooks: [hook, { ...hook, cwd: chosen }, { ...hook, cwd: "scripts" }] });

      const ran: Record<string, string[][]> = {};
      const expected: Record<string, string[][]> = {};
      for (const session of ["first", "second"]) {
        const own = directory(session);
        const scripts = directory(`${session}/scripts`);
        await worker.run(session, own);
        const lines = noted();
        // Of each hook: where it ran, what the environment says, and what the input says.
        ran[session] = [0, 3, 6, 9].map((at) => [
          lines[at]!,
          lines[at + 1]!,
          JSON.parse(lines[at + 2]!).data.cwd,
        ]);
        expected[session] = [
          [own, own, own],
          [own, own, own],
          [chosen, chosen, own],
          [scripts, scripts, own],
        ];
      }
      expect(ran).toEqual(expected);
    },
    TIMEOUT_MS,
  );

  test(
    "a session says that plugin hooks do not run when nobody can tell which are installed",
    async () => {
      writeVersionedPlugin(join(root, "tool"), "1.0.0", log);
      await installPluginFromPath(join(root, "tool"), "tool", "2026-01-01T00:00:00Z");
      approvePluginHooks("tool");
      const registry = readFileSync(installedPluginsPath(), "utf8");
      rmSync(installedPluginsPath());
      worker = await AgentWorker.start(directory("project"));

      const states = { missing: undefined, damaged: "{", repaired: registry };
      const seen: Record<string, { ran: string[]; told: boolean }> = {};
      for (const [state, content] of Object.entries(states)) {
        if (content) writeFileSync(installedPluginsPath(), content);
        worker.prompts.length = 0;
        await worker.run(state, directory("project"));
        const told = worker.prompts.join().includes("Plugin hooks do not run in this session");
        seen[state] = { ran: noted(), told };
      }

      expect(seen).toEqual({
        missing: { ran: [], told: false },
        damaged: { ran: [], told: true },
        repaired: { ran: ["1.0.0"], told: false },
      });
    },
    TIMEOUT_MS,
  );

  describe("in a session that is already open", () => {
    const project = () => directory("project");

    async function installTool(version: string): Promise<void> {
      writeVersionedPlugin(join(root, "source", version), version, log);
      const source = { kind: "dir", path: join(root, "source", version) } as const;
      await installLocalPlugin(source, "2026-01-01T00:00:00Z", "tool", { overwrite: true });
    }

    /** Make each change in turn, and tell which hooks the next turn of the session runs. */
    async function hooksAfter(
      changes: Record<string, () => unknown>,
      { reload }: { reload: boolean },
    ): Promise<Record<string, string[]>> {
      const seen: Record<string, string[]> = {};
      for (const [change, make] of Object.entries(changes)) {
        await make();
        if (reload) await worker!.reload();
        await worker!.run("session", project());
        seen[change] = noted();
      }
      return seen;
    }

    beforeEach(async () => {
      await installTool("1.0.0");
      approvePluginHooks("tool");
      worker = await AgentWorker.start(project());
      await worker.run("session", project());
      expect(noted()).toEqual(["1.0.0"]);
    }, TIMEOUT_MS);

    test(
      "a reload brings every change to its hooks",
      async () => {
        const settingsHook = { event: "user_prompt_submit", command: `echo settings >> '${log}'` };
        const [{ key }] = listPluginHooks() as [{ key: string }];
        const switchHook = (state: "on" | "off") =>
          writeFileSync(
            join(directory("project/.code-shell"), "settings.json"),
            JSON.stringify({ capabilityOverrides: { pluginHooks: { [key]: state } } }),
          );
        const seen = await hooksAfter(
          {
            nothing: () => {},
            "plugin switched off": () => worker!.saveSettings({ disabledPlugins: ["tool"] }),
            "plugin switched on": () => worker!.saveSettings({}),
            "hook switched off": () => switchHook("off"),
            "hook switched on": () => switchHook("on"),
            "settings hook added": () => worker!.saveSettings({ hooks: [settingsHook] }),
            "settings hook removed": () => worker!.saveSettings({}),
            "approval withdrawn": () => revokePluginHooks("tool"),
            "approved again": () => approvePluginHooks("tool"),
            updated: () => installTool("2.0.0"),
            "update approved": () => approvePluginHooks("tool"),
            uninstalled: () => uninstallPluginByName("tool"),
          },
          { reload: true },
        );

        expect(seen).toEqual({
          nothing: ["1.0.0"],
          "plugin switched off": [],
          "plugin switched on": ["1.0.0"],
          "hook switched off": [],
          "hook switched on": ["1.0.0"],
          "settings hook added": ["1.0.0", "settings"],
          "settings hook removed": ["1.0.0"],
          "approval withdrawn": [],
          "approved again": ["1.0.0"],
          updated: [],
          "update approved": ["2.0.0"],
          uninstalled: [],
        });
      },
      TIMEOUT_MS,
    );

    test(
      "a hook keeps running while the registry cannot be read",
      async () => {
        const damage = () => writeFileSync(installedPluginsPath(), "{");
        const registry = readFileSync(installedPluginsPath());
        const seen = {
          ...(await hooksAfter({ damaged: damage }, { reload: false })),
          ...(await hooksAfter(
            {
              reloaded: () => {},
              "plugin switched off": () => worker!.saveSettings({ disabledPlugins: ["tool"] }),
              "plugin switched on": () => worker!.saveSettings({}),
              repaired: () => writeFileSync(installedPluginsPath(), registry),
              "approval withdrawn": () => revokePluginHooks("tool"),
              "damaged again": damage,
            },
            { reload: true },
          )),
        };

        expect(seen).toEqual({
          damaged: ["1.0.0"],
          reloaded: ["1.0.0"],
          "plugin switched off": [],
          "plugin switched on": ["1.0.0"],
          repaired: ["1.0.0"],
          "approval withdrawn": [],
          "damaged again": [],
        });
      },
      TIMEOUT_MS,
    );

    test(
      "a hook that is no longer approved stops without a reload",
      async () => {
        const seen = await hooksAfter(
          {
            "approval withdrawn": () => revokePluginHooks("tool"),
            "approved again": () => approvePluginHooks("tool"),
            updated: () => installTool("2.0.0"),
            uninstalled: () => uninstallPluginByName("tool"),
          },
          { reload: false },
        );

        expect(seen).toEqual({
          "approval withdrawn": [],
          "approved again": ["1.0.0"],
          updated: [],
          uninstalled: [],
        });
      },
      TIMEOUT_MS,
    );
  });
});
