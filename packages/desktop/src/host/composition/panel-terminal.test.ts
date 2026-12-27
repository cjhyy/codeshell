import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installReviewedLocalPanelApp, previewLocalPanelApp } from "@cjhyy/code-shell-core";
import { ExternalProjectTrust } from "./external-project-trust.js";
import { startPanelTerminal } from "./panel-terminal.js";

test("panel terminal verifies the actual reviewed package and trust epoch before spawning", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "terminal panel's ")));
  const before = process.env.CODE_SHELL_HOME;
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  process.env.CODE_SHELL_HOME = join(home, ".code-shell");
  try {
    const cwd = join(home, "测试目录");
    const source = join(home, "source");
    const appId = "local-panel";
    await mkdir(join(cwd, ".code-shell"), { recursive: true });
    const settings = join(cwd, ".code-shell", "settings.json");
    await writeFile(settings, JSON.stringify({ panelAppBindings: [appId] }));
    await mkdir(join(source, ".codeshell-panel"), { recursive: true });
    await mkdir(join(source, "app/tools"), { recursive: true });
    await writeFile(join(source, "app/index.html"), "example");
    await writeFile(join(source, "app/tools/console.mjs"), 'throw Error("not for execution")');
    await writeFile(
      join(source, ".codeshell-panel/panel.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: appId,
        version: "1.0.0",
        title: { default: "Test" },
        entry: "app/index.html",
        permissions: [],
        icon: "panel",
        placement: "right-dock",
        singleton: true,
      }),
    );
    const input = { kind: "dir" as const, path: source };
    const { reviewToken } = await previewLocalPanelApp(input);
    const app = await installReviewedLocalPanelApp(input, reviewToken, new Date().toISOString());
    const selection = { appId, packageDigest: app.packageDigest! };
    const starts: { appId: string; start?: { entry: string; env: NodeJS.ProcessEnv } }[] = [];
    let granted = false;
    const trust = new ExternalProjectTrust(async () => (granted ? "trusted" : "untrusted"));
    let revoke = false;
    let replaceProject = false;
    let current = true;
    let reads = 0;
    const run = (target: unknown, path = cwd) =>
      startPanelTerminal(path, target, {
        registered: async (directory) => {
          if (directory !== cwd) throw Error("unknown");
          if (revoke && ++reads === 2) trust.changing(cwd)();
          if (replaceProject && ++reads === 2) {
            await rename(cwd, join(home, "previous"));
            await mkdir(cwd);
          }
          return directory;
        },
        trust,
        assertCurrent: () => {
          if (!current) throw Error("stale owner");
        },
        start: (directory, launch) => {
          expect(directory).toBe(cwd);
          starts.push(launch);
          return { ok: true, pid: 9 };
        },
      });
    expect((await run(selection)).ok).toBe(false);
    granted = true;
    expect((await run(selection, source)).ok).toBe(false);
    await expect(run({ ...selection, entry: "other.mjs" })).rejects.toThrow();
    await expect(run({ ...selection, packageDigest: "broken" })).rejects.toThrow();
    expect((await run({ ...selection, packageDigest: "0".repeat(64) })).ok).toBe(false);
    current = false;
    expect((await run(selection)).ok).toBe(false);
    current = true;
    revoke = true;
    expect((await run(selection)).ok).toBe(false);
    revoke = false;
    expect(starts).toHaveLength(0);
    expect((await run(selection)).ok).toBe(true);
    expect(starts[0]?.start?.entry).toEndWith(join("app", "tools", "console.mjs"));
    expect(starts[0]?.start?.entry.startsWith(source)).toBe(false);
    expect(starts[0]?.start?.env).not.toHaveProperty("CODE_SHELL_HOME");
    expect((await run({ appId })).ok).toBe(true);
    expect(starts[1]).toEqual({ appId });
    await writeFile(settings, JSON.stringify({ panelAppBindings: [] }));
    expect((await run(selection)).ok).toBe(false);
    await writeFile(settings, JSON.stringify({ panelAppBindings: [appId] }));
    reads = 0;
    replaceProject = true;
    expect((await run(selection)).ok).toBe(false);
    expect(reads).toBe(2);
    expect(starts).toHaveLength(2);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (before === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = before;
    await rm(home, { recursive: true, force: true });
  }
});
