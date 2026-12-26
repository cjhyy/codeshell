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
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { AgentWorker } from "../../../tests/agent-worker.fixture.js";
import { writeVersionedPlugin } from "../../../tests/plugin-marketplace.fixture.js";
import { installPluginFromPath } from "../../plugins/installer/install.js";
import { installLocalPlugin } from "../../plugins/installer/installFromArchive.js";
import { approvePluginHooks } from "../../plugins/pluginHookApproval.js";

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
});
