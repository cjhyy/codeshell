import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { checkPluginUpdate } from "./checkUpdate.js";
import { updatePluginByName } from "./update.js";
import { installPluginFromPath } from "./install.js";
import { installPluginFromSource } from "./installFromSource.js";
import { parseSource } from "./parseSource.js";
import { PluginInstallError } from "./types.js";
import { approvePluginHooks, reviewPluginHooks } from "../pluginHookApproval.js";
import { approvePluginMcp, listPluginMcpTrust } from "../pluginMcpApproval.js";
import {
  appendInstallEntry,
  installedPluginsPath,
  readInstalledPlugins,
} from "../installedPlugins.js";

/** Anything an update set aside or staged in the plugins root — must be gone after success and failure. */
function leftovers(home: string): string[] {
  const root = join(home, ".code-shell", "plugins");
  return readdirSync(root).filter((n) => n.includes(".bak-") || n.startsWith(".tmp-"));
}

/** Where the installed version of a plugin is. */
function installedDir(name: string): string {
  const entries = readInstalledPlugins().plugins[`${name}@local`] ?? [];
  expect(entries).toHaveLength(1);
  return entries[0]!.installPath;
}

describe("updatePluginByName", () => {
  let home: string, src: string, prev: string | undefined;
  beforeEach(async () => {
    prev = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "cs-up-home-"));
    src = mkdtempSync(join(tmpdir(), "cs-up-src-"));
    process.env.HOME = home;
    mkdirSync(join(src, ".codex-plugin"), { recursive: true });
    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "u", version: "1.0.0" }),
    );
    mkdirSync(join(src, "agents"), { recursive: true });
    writeFileSync(join(src, "agents", "a.toml"), 'name = "a"\ndescription = "d"');
    await installPluginFromPath(src, "u", "t1");
  });
  afterEach(() => {
    process.env.HOME = prev;
    rmSync(home, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
  });

  test("no-op when version unchanged", async () => {
    const r = await updatePluginByName("u", "t2", false);
    expect(r.updated).toBe(false);
  });

  test("reinstalls when source version bumped", async () => {
    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "u", version: "2.0.0" }),
    );
    const r = await updatePluginByName("u", "t2", false);
    expect(r.updated).toBe(true);
    const meta = JSON.parse(readFileSync(join(installedDir("u"), ".cs-meta.json"), "utf-8"));
    expect(meta.version).toBe("2.0.0");
  });

  test("force reinstalls even when unchanged", async () => {
    const r = await updatePluginByName("u", "t2", true);
    expect(r.updated).toBe(true);
  });

  test("a failed reinstall is atomic: old plugin is kept, error says so", async () => {
    const installed = installedDir("u");
    const metaPath = join(installed, ".cs-meta.json");
    const before = readFileSync(metaPath, "utf-8");
    // Corrupt the source so installPluginFromPath fails during the reinstall.
    writeFileSync(join(src, ".codex-plugin", "plugin.json"), "{ not valid json");

    await expect(updatePluginByName("u", "t2", true)).rejects.toThrow(PluginInstallError);
    // The OLD version must still be intact (dir + meta + converted agent file).
    expect(installedDir("u")).toBe(installed);
    expect(existsSync(metaPath)).toBe(true);
    expect(readFileSync(metaPath, "utf-8")).toBe(before);
    expect(existsSync(join(installed, "agents", "a.md"))).toBe(true);
    expect(leftovers(home)).toEqual([]);
  });

  test("a registry that cannot be read stops the update before the plugin is moved", async () => {
    const registry = installedPluginsPath();
    const saved = readFileSync(registry);
    writeFileSync(registry, saved.subarray(0, -5));
    await expect(updatePluginByName("u", "t2", true)).rejects.toThrow();
    expect(existsSync(join(home, ".code-shell", "plugins", "u", ".cs-meta.json"))).toBe(true);
    expect(leftovers(home)).toEqual([]);

    writeFileSync(registry, saved);
    expect((await updatePluginByName("u", "t2", true)).updated).toBe(true);
  });

  test("a failed reinstall error mentions the old version was kept (not removed)", async () => {
    writeFileSync(join(src, ".codex-plugin", "plugin.json"), "{ not valid json");
    await expect(updatePluginByName("u", "t2", true)).rejects.toThrow(/\bkept\b/);
    await expect(updatePluginByName("u", "t2", true)).rejects.not.toThrow(/was removed/);
  });

  test("a successful reinstall leaves the new version and nothing staged", async () => {
    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "u", version: "3.0.0" }),
    );
    const r = await updatePluginByName("u", "t2", false);
    expect(r.updated).toBe(true);
    const meta = JSON.parse(readFileSync(join(installedDir("u"), ".cs-meta.json"), "utf-8"));
    expect(meta.version).toBe("3.0.0");
    expect(leftovers(home)).toEqual([]);
  });

  test("keeps an unrelated plugin registration added during a reinstall", async () => {
    const unrelated = {
      scope: "user" as const,
      installPath: join(home, ".code-shell", "plugins", "other"),
      version: "1.0.0",
      installedAt: "t1",
      lastUpdated: "t1",
    };

    const update = updatePluginByName("u", "t2", true);
    appendInstallEntry("other@local", unrelated);
    await update;

    expect(readInstalledPlugins().plugins["other@local"]).toEqual([unrelated]);
    expect(readInstalledPlugins().plugins["u@local"]).toHaveLength(1);
  });

  test("keeps an unrelated plugin registration when a reinstall fails", async () => {
    const unrelated = {
      scope: "user" as const,
      installPath: join(home, ".code-shell", "plugins", "other"),
      version: "1.0.0",
      installedAt: "t1",
      lastUpdated: "t1",
    };

    writeFileSync(join(src, ".codex-plugin", "plugin.json"), "{ not valid json");
    const update = updatePluginByName("u", "t2", true);
    appendInstallEntry("other@local", unrelated);
    await expect(update).rejects.toThrow(/old version.*kept/i);

    expect(readInstalledPlugins().plugins["other@local"]).toEqual([unrelated]);
    expect(readInstalledPlugins().plugins["u@local"]).toHaveLength(1);
  });

  test("does not remove an unrelated stale backup while staging an update", async () => {
    const staleBackup = join(home, ".code-shell", "plugins", `u.bak-${process.pid}`);
    mkdirSync(staleBackup, { recursive: true });
    writeFileSync(join(staleBackup, "sentinel.txt"), "keep");
    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "u", version: "4.0.0" }),
    );

    const result = await updatePluginByName("u", "t2", false);

    expect(result.updated).toBe(true);
    expect(readFileSync(join(staleBackup, "sentinel.txt"), "utf-8")).toBe("keep");
  });

  test("a local-directory update keeps the approval when hooks change; the review shows it", async () => {
    const hooks = (command: string) =>
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } });
    mkdirSync(join(src, "hooks"), { recursive: true });
    writeFileSync(join(src, "hooks", "hooks.json"), hooks("echo v1"));
    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "u", version: "2.0.0" }),
    );

    await updatePluginByName("u", "t2", false);
    // Nothing was approved before, so there is nothing to carry over.
    expect(reviewPluginHooks("u")[0]?.status).toBe("pending");
    approvePluginHooks("u");
    expect(reviewPluginHooks("u")[0]?.status).toBe("approved");

    writeFileSync(join(src, "hooks", "hooks.json"), hooks("echo v2"));
    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "u", version: "3.0.0" }),
    );
    await updatePluginByName("u", "t3", false);
    const entry = readInstalledPlugins().plugins["u@local"]?.[0];
    // The new bytes come from the user's own directory, not from a download.
    expect(entry?.approvedHookDigest).toBe(entry?.hookDigest);
    expect(entry?.approvedContentDigest).toBe(entry?.contentDigest);
    expect(reviewPluginHooks("u")[0]).toMatchObject({
      status: "approved",
      baselineAvailable: true,
      items: [
        { change: "changed", previous: { command: "echo v1" }, current: { command: "echo v2" } },
      ],
    });
  });

  test("a local-directory update that only changes a script keeps the approval", async () => {
    mkdirSync(join(src, "hooks"), { recursive: true });
    mkdirSync(join(src, "scripts"), { recursive: true });
    writeFileSync(
      join(src, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "sh ${CODESHELL_PLUGIN_ROOT}/scripts/run.sh" }] },
          ],
        },
      }),
    );
    writeFileSync(join(src, "scripts", "run.sh"), "echo v1\n");

    await updatePluginByName("u", "t2", true);
    approvePluginHooks("u");
    const approved = readInstalledPlugins().plugins["u@local"]?.[0];
    expect(reviewPluginHooks("u")[0]?.status).toBe("approved");

    writeFileSync(join(src, "scripts", "run.sh"), "echo v2\n");
    await updatePluginByName("u", "t3", true);
    const entry = readInstalledPlugins().plugins["u@local"]?.[0];
    expect(entry?.contentDigest).not.toBe(approved?.contentDigest);
    expect(entry?.approvedContentDigest).toBe(entry?.contentDigest);
    expect(reviewPluginHooks("u")[0]?.status).toBe("approved");
  });

  test("a local update retains the same MCP declaration only and keeps separate script approval", async () => {
    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "u",
        version: "2.0.0",
        mcpServers: { server: { command: "mcp-v1" } },
      }),
    );

    await updatePluginByName("u", "t2", false);
    let entry = readInstalledPlugins().plugins["u@local"]?.[0];
    expect(entry?.mcpDigest).toMatch(/^[a-f0-9]{64}$/);
    // The plugin itself was never approved, so its new servers wait.
    expect(listPluginMcpTrust()[0]?.status).toBe("pending");

    approvePluginMcp("u");
    const approvedDigest = readInstalledPlugins().plugins["u@local"]?.[0]?.approvedMcpDigest;
    expect(approvedDigest).toBeDefined();

    await updatePluginByName("u", "t3", true);
    entry = readInstalledPlugins().plugins["u@local"]?.[0];
    expect(entry?.approvedMcpDigest).toBe(approvedDigest);

    writeFileSync(
      join(src, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "u",
        version: "3.0.0",
        mcpServers: { server: { command: "mcp-v2" } },
      }),
    );

    await updatePluginByName("u", "t4", false);
    entry = readInstalledPlugins().plugins["u@local"]?.[0];
    expect(entry?.mcpDigest).not.toBe(approvedDigest);
    expect(entry?.approvedMcpDigest).toBeUndefined();
    expect(listPluginMcpTrust()[0]?.status).toBe("pending");
    expect(entry?.approvedContentDigest).toBe(entry?.contentDigest);
  });
});

describe("updatePluginByName (remote source)", () => {
  let home: string, repo: string, prev: string | undefined;
  beforeEach(() => {
    prev = process.env.HOME;
    home = mkdtempSync(join(tmpdir(), "cs-upr-home-"));
    repo = mkdtempSync(join(tmpdir(), "cs-upr-repo-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = prev;
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  test("re-clones a remote-sourced plugin (always reinstalls)", async () => {
    mkdirSync(join(repo, "skills", "s"), { recursive: true });
    writeFileSync(join(repo, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\nv1");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const run = (args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
    run(["init", "-q"]);
    run(["config", "user.email", "t@t.t"]);
    run(["config", "user.name", "t"]);
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "init"]);

    const raw = `file://${repo}`;
    await installPluginFromSource(parseSource(raw, { allowUnsafeTransport: true }), "rem", "t1");

    // bump the repo content + commit
    writeFileSync(join(repo, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\nv2");
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "bump"]);

    const r = await updatePluginByName("rem", "t2", false, { allowUnsafeTransport: true });
    expect(r.updated).toBe(true);
    const installed = installedDir("rem");
    expect(readFileSync(join(installed, "skills", "s", "SKILL.md"), "utf-8")).toContain("v2");
    // source string preserved across re-clone
    const meta = JSON.parse(readFileSync(join(installed, ".cs-meta.json"), "utf-8"));
    expect(meta.source).toBe(raw);
    expect(await checkPluginUpdate("rem", { allowUnsafeTransport: true })).toMatchObject({
      updateAvailable: false,
      currentCommit: meta.commit,
    });
  });

  test("a git-source update keeps the approval only for identical bytes", async () => {
    const hooks = (command: string) =>
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } });
    mkdirSync(join(repo, "hooks"), { recursive: true });
    writeFileSync(join(repo, "hooks", "hooks.json"), hooks("echo v1"));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const run = (args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
    run(["init", "-q"]);
    run(["config", "user.email", "t@t.t"]);
    run(["config", "user.name", "t"]);
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "init"]);
    const raw = `file://${repo}`;
    await installPluginFromSource(parseSource(raw, { allowUnsafeTransport: true }), "rem", "t1");
    approvePluginHooks("rem");

    await updatePluginByName("rem", "t2", false, { allowUnsafeTransport: true });
    expect(reviewPluginHooks("rem")[0]?.status).toBe("approved");

    writeFileSync(join(repo, "hooks", "hooks.json"), hooks("echo v2"));
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "bump"]);
    await updatePluginByName("rem", "t3", false, { allowUnsafeTransport: true });
    // A new download is reviewed again.
    expect(reviewPluginHooks("rem")[0]?.status).toBe("pending");
  });

  test("a failed remote reinstall is atomic: old clone is restored", async () => {
    mkdirSync(join(repo, "skills", "s"), { recursive: true });
    writeFileSync(join(repo, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\nv1");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const run = (args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
    run(["init", "-q"]);
    run(["config", "user.email", "t@t.t"]);
    run(["config", "user.name", "t"]);
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "init"]);

    const raw = `file://${repo}`;
    await installPluginFromSource(parseSource(raw, { allowUnsafeTransport: true }), "rem", "t1");
    const installed = installedDir("rem");
    const skillBefore = readFileSync(join(installed, "skills", "s", "SKILL.md"), "utf-8");

    // Destroy the repo so the re-clone fails during the reinstall.
    rmSync(repo, { recursive: true, force: true });

    await expect(
      updatePluginByName("rem", "t2", false, { allowUnsafeTransport: true }),
    ).rejects.toThrow(PluginInstallError);
    // OLD remote install must still be intact and unchanged.
    expect(installedDir("rem")).toBe(installed);
    expect(existsSync(join(installed, ".cs-meta.json"))).toBe(true);
    expect(readFileSync(join(installed, "skills", "s", "SKILL.md"), "utf-8")).toBe(skillBefore);
    expect(leftovers(home)).toEqual([]);
  });

  test("rejects unsafe transports from installed metadata by default", async () => {
    mkdirSync(join(repo, "skills", "s"), { recursive: true });
    writeFileSync(join(repo, "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\nv1");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const run = (args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "pipe" });
    run(["init", "-q"]);
    run(["config", "user.email", "t@t.t"]);
    run(["config", "user.name", "t"]);
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "init"]);

    const raw = `file://${repo}`;
    await installPluginFromSource(parseSource(raw, { allowUnsafeTransport: true }), "rem", "t1");

    await expect(updatePluginByName("rem", "t2", false)).rejects.toThrow(
      /unsafe plugin source transport 'file:\/\/'/i,
    );
  });
});
