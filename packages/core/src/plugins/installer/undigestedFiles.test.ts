import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../../tests/helpers/test-home.js";
import { FixtureMarketplace, FixtureRepo } from "../../../tests/plugin-marketplace.fixture.js";
import { installPlugin } from "../pluginInstaller.js";
import { installPluginFromArchive } from "./installFromArchive.js";
import { installPluginFromSource } from "./installFromSource.js";
import { parseSource } from "./parseSource.js";

const TIMEOUT_MS = 60_000;
const AT = "2026-06-20T10:00:00Z";
const MARKER = "shipped under a name the version digest skips";

/** Files below `dir` that still hold what the package shipped. */
function shippedFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => readFileSync(file, "utf8") === MARKER);
}

describe("files the version digest skips", () => {
  let root: string;
  let restoreHome: () => void;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cs-undigested-")));
    restoreHome = setTestHome(join(root, "home"));
  });
  afterEach(() => {
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }, TIMEOUT_MS);

  function pack(repo: FixtureRepo, at = ""): FixtureRepo {
    repo.write(`${at}.claude-plugin/plugin.json`, { name: "tool", version: "1.0.0" });
    repo.write(`${at}scripts/run.sh`, "echo run\n");
    for (const name of [".DS_Store", "scripts/.DS_Store", ".cs-meta.json"]) {
      repo.write(at + name, MARKER);
    }
    return repo;
  }

  test(
    "are not installed from a marketplace",
    async () => {
      const market = new FixtureMarketplace(join(root, "market"));
      pack(market, "tool/");
      await market.publish({ tool: "./tool" });

      const installed = await installPlugin("tool", "shop");

      if (!installed.ok) throw new Error(installed.error);
      expect(readFileSync(join(installed.entry.installPath, "scripts/run.sh"), "utf8")).toBe(
        "echo run\n",
      );
      expect(shippedFiles(installed.entry.installPath)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "are not installed from a git repository",
    async () => {
      const repo = pack(new FixtureRepo(join(root, "tool")));
      repo.commit();

      const source = parseSource(repo.url, { allowUnsafeTransport: true });
      const dir = await installPluginFromSource(source, "tool", AT);

      expect(shippedFiles(dir)).toEqual([]);
    },
    TIMEOUT_MS,
  );

  test(
    "are not installed from an archive",
    async () => {
      const source = join(root, "tool");
      pack(new FixtureRepo(source)).write(".git/config", MARKER);
      const archive = join(root, "tool.zip");
      execFileSync("zip", ["-r", "-q", archive, "."], { cwd: source });

      const { dir } = await installPluginFromArchive(archive, AT);

      expect(shippedFiles(dir)).toEqual([]);
    },
    TIMEOUT_MS,
  );
});
