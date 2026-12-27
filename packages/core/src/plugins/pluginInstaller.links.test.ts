import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { FixtureMarketplace, FixtureRepo } from "../../tests/plugin-marketplace.fixture.js";
import { installCapabilityTool } from "../tool-system/builtin/install-capability.js";
import type { ToolContext } from "../tool-system/context.js";
import { readInstalledPlugins } from "./installedPlugins.js";
import { installPlugin } from "./pluginInstaller.js";

const TIMEOUT_MS = 60_000;

describe("symbolic links in a marketplace plugin", () => {
  let root: string;
  let outside: string;
  let market: FixtureMarketplace;
  let restoreHome: () => void;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cs-plugin-links-")));
    restoreHome = setTestHome(join(root, "home"));
    outside = join(root, "outside.txt");
    writeFileSync(outside, "user data");
    market = new FixtureMarketplace(join(root, "market"));
  }, TIMEOUT_MS);
  afterEach(() => {
    restoreHome();
    rmSync(root, { recursive: true, force: true });
  }, TIMEOUT_MS);

  /** Where a marketplace can take a plugin from: the tree to edit and how to publish it. */
  const SOURCES: Record<string, () => { repo: FixtureRepo; at: string; source: unknown }> = {
    "the marketplace itself": () => ({ repo: market, at: "tool/", source: "./tool" }),
    "a git repository": () => {
      const repo = new FixtureRepo(join(root, "tool"));
      return { repo, at: "", source: { source: "git", url: repo.url } };
    },
    "a directory of a git repository": () => {
      const repo = new FixtureRepo(join(root, "mono"));
      return {
        repo,
        at: "packages/tool/",
        source: { source: "git-subdir", url: repo.url, path: "packages/tool" },
      };
    },
  };

  /** Two links that lead out of the package. */
  function linkOutside(repo: FixtureRepo, at: string): void {
    repo.link(`${at}.cs-plugin-manifest.json`, outside);
    repo.link(`${at}.code-shell-installed.json`, outside);
  }

  async function publish(repo: FixtureRepo, source: unknown): Promise<void> {
    if (repo !== market) repo.commit();
    await market.publish({ tool: source });
  }

  for (const [from, prepare] of Object.entries(SOURCES)) {
    test(
      `a plugin from ${from} is refused when a link leaves it`,
      async () => {
        const { repo, at, source } = prepare();
        repo.write(`${at}.claude-plugin/plugin.json`, { name: "tool", version: "1.0.0" });
        linkOutside(repo, at);
        await publish(repo, source);

        const result = await installPlugin("tool", "shop");

        expect(result).toMatchObject({ ok: false, error: expect.stringContaining("link") });
        expect(readFileSync(outside, "utf8")).toBe("user data");
        expect(readInstalledPlugins().plugins["tool@shop"]).toBeUndefined();
      },
      TIMEOUT_MS,
    );

    test(
      `an update from ${from} is refused when a link leaves it, and the old version stays`,
      async () => {
        const { repo, at, source } = prepare();
        repo.write(`${at}.claude-plugin/plugin.json`, { name: "tool", version: "1.0.0" });
        await publish(repo, source);
        const first = await installPlugin("tool", "shop");
        if (!first.ok) throw new Error(first.error);

        linkOutside(repo, at);
        await publish(repo, source);
        const update = await installPlugin("tool", "shop");

        expect(update).toMatchObject({ ok: false, error: expect.stringContaining("link") });
        expect(readFileSync(outside, "utf8")).toBe("user data");
        expect(readInstalledPlugins().plugins["tool@shop"]).toEqual([first.entry]);
        const manifest = join(first.entry.installPath, ".cs-plugin-manifest.json");
        expect(lstatSync(manifest).isFile()).toBe(true);
      },
      TIMEOUT_MS,
    );
  }

  test(
    "the model's install tool refuses it too when the plugin has a repository of its own",
    async () => {
      const { repo, at, source } = SOURCES["a git repository"]!();
      repo.write(`${at}.claude-plugin/plugin.json`, { name: "tool", version: "1.0.0" });
      linkOutside(repo, at);
      await publish(repo, source);

      const reply = await installCapabilityTool(
        { action: "install", kind: "plugin", plugin: "tool", marketplace: "shop" },
        { cwd: root, settingsScope: "full" } as ToolContext,
      );

      expect(reply).toStartWith("Error: plugin installation failed: ");
      expect(reply).toContain("link");
      expect(readFileSync(outside, "utf8")).toBe("user data");
    },
    TIMEOUT_MS,
  );

  test(
    "a link is followed through the package's other links before it is judged",
    async () => {
      market
        .write("tool/.claude-plugin/plugin.json", { name: "tool", version: "1.0.0" })
        .write("tool/docs/guide.md", "guide")
        .link("tool/docs/up", "..")
        // Looks like `docs/notes.md`, but `up` is already the package root.
        .link("tool/docs/notes.md", "up/../notes.md");
      await market.publish({ tool: "./tool" });

      expect(await installPlugin("tool", "shop")).toMatchObject({
        ok: false,
        error: expect.stringContaining("docs/notes.md"),
      });
    },
    TIMEOUT_MS,
  );

  test(
    "a backslash in a name is not taken for a separator",
    async () => {
      market
        .write("tool/.claude-plugin/plugin.json", { name: "tool", version: "1.0.0" })
        .write("tool/docs\\v1/guide.md", "guide")
        .link("tool/notes.md", "docs\\v1/../../guide.md");
      await market.publish({ tool: "./tool" });

      expect(await installPlugin("tool", "shop")).toMatchObject({
        ok: false,
        error: expect.stringContaining("notes.md"),
      });
    },
    TIMEOUT_MS,
  );

  test(
    "a link is judged by where it leads once the installer's own files are in",
    async () => {
      market
        .write("tool/.codex-plugin/plugin.json", {
          name: "tool",
          version: "1.0.0",
          interface: { composerIcon: "./icon.svg" },
        })
        .write("tool/icon.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>')
        .write("tool/docs/images/guide.md", "guide")
        // The installer has a directory of its own by this name.
        .link("tool/.cs-plugin-assets", "docs/images")
        .link("tool/notes.md", ".cs-plugin-assets/../../guide.md");
      await market.publish({ tool: "./tool" });

      expect(await installPlugin("tool", "shop")).toMatchObject({
        ok: false,
        error: expect.stringContaining("notes.md"),
      });
    },
    TIMEOUT_MS,
  );

  test(
    "links between the package's own files are installed unchanged",
    async () => {
      market
        .write("tool/.claude-plugin/plugin.json", { name: "tool", version: "1.0.0" })
        .write("tool/shared/greet/SKILL.md", "---\nname: greet\ndescription: d\n---\nhello\n")
        .link("tool/skills/greet", "../shared/greet")
        .link("tool/skills/alias", "greet")
        .link("tool/built-later", "dist/index.js");
      await market.publish({ tool: "./tool" });

      const result = await installPlugin("tool", "shop");

      if (!result.ok) throw new Error(result.error);
      const at = (path: string) => join(result.entry.installPath, path);
      expect(readlinkSync(at("skills/greet"))).toBe("../shared/greet");
      expect(readlinkSync(at("built-later"))).toBe("dist/index.js");
      expect(readFileSync(at("skills/alias/SKILL.md"), "utf8")).toContain("hello");
    },
    TIMEOUT_MS,
  );

  test(
    "the installer's own files replace links the package has under their names",
    async () => {
      const hooks = { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] };
      market
        .write("tool/.codex-plugin/plugin.json", {
          name: "tool",
          version: "1.0.0",
          hooks,
          mcpServers: { files: { command: "files" } },
        })
        .write("tool/docs/notes.json", '"authored"')
        .write("tool/prompts/ask.md", "ask")
        .write("tool/agents/reader.toml", 'name = "reader"\ndescription = "Reads"')
        .link("tool/.cs-plugin-manifest.json", "docs/notes.json")
        .link("tool/.code-shell-installed.json", "docs/notes.json")
        .link("tool/mcp-servers.json", "docs/notes.json")
        .link("tool/hooks/hooks.json", "../docs/notes.json")
        .link("tool/commands/ask.md", "../docs/notes.json")
        .link("tool/agents/reader.md", "../docs/notes.json");
      await market.publish({ tool: "./tool" });

      const result = await installPlugin("tool", "shop");

      if (!result.ok) throw new Error(result.error);
      const at = (path: string) => join(result.entry.installPath, path);
      expect(readFileSync(at("docs/notes.json"), "utf8")).toBe('"authored"');
      for (const path of [
        ".cs-plugin-manifest.json",
        ".code-shell-installed.json",
        "mcp-servers.json",
        "hooks/hooks.json",
        "commands/ask.md",
        "agents/reader.md",
      ]) {
        expect([path, lstatSync(at(path)).isFile()]).toEqual([path, true]);
      }
      expect(JSON.parse(readFileSync(at("hooks/hooks.json"), "utf8"))).toEqual({ hooks });
      expect(readFileSync(at("commands/ask.md"), "utf8")).toBe("ask");
    },
    TIMEOUT_MS,
  );

  test(
    "converted files land in a directory the package links to another one of its own",
    async () => {
      market
        .write("tool/.codex-plugin/plugin.json", { name: "tool", version: "1.0.0" })
        .write("tool/prompts/ask.md", "ask")
        .link("tool/commands", "prompts");
      await market.publish({ tool: "./tool" });

      const result = await installPlugin("tool", "shop");

      if (!result.ok) throw new Error(result.error);
      expect(readFileSync(join(result.entry.installPath, "commands/ask.md"), "utf8")).toBe("ask");
    },
    TIMEOUT_MS,
  );

  test(
    "a script stays executable when its plugin variables are replaced",
    async () => {
      market
        .write("tool/.claude-plugin/plugin.json", { name: "tool", version: "1.0.0" })
        .write("tool/run.sh", '#!/bin/sh\necho "$CLAUDE_PLUGIN_ROOT"\n', 0o755);
      await market.publish({ tool: "./tool" });

      const result = await installPlugin("tool", "shop");

      if (!result.ok) throw new Error(result.error);
      const script = join(result.entry.installPath, "run.sh");
      expect(readFileSync(script, "utf8")).toContain("$CODESHELL_PLUGIN_ROOT");
      expect(statSync(script).mode & 0o777).toBe(0o755);
    },
    TIMEOUT_MS,
  );
});
