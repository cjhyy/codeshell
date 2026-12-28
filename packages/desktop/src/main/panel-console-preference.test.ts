import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installReviewedLocalPanelApp, previewLocalPanelApp } from "@cjhyy/code-shell-core";
import { readPanelStartup, writePanelStartup } from "@cjhyy/code-shell-core/internal";
import { panelConsolePreference } from "./panel-console-preference";

test("only the approved project version can become a terminal default, with no command execution", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "desktop-panel-pref-")));
  const originalHome = process.env.HOME;
  const originalState = process.env.CODE_SHELL_HOME;
  process.env.HOME = home;
  process.env.CODE_SHELL_HOME = join(home, ".code-shell");
  try {
    const cwd = join(home, "workspace");
    const source = join(home, "source");
    const appId = "local-panel";
    await mkdir(cwd);
    await mkdir(join(source, ".codeshell-panel"), { recursive: true });
    await mkdir(join(source, "app/tools"), { recursive: true });
    await writeFile(join(source, "app/index.html"), "example");
    await writeFile(join(source, "app/tools/console.mjs"), 'throw Error("must not execute")');
    async function install(version: string) {
      const input = { kind: "dir" as const, path: source };
      await writeFile(
        join(source, ".codeshell-panel/panel.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: appId,
          version,
          title: { default: "Example" },
          entry: "app/index.html",
          permissions: [],
          icon: "panel",
          placement: "right-dock",
          singleton: true,
        }),
      );
      const preview = await previewLocalPanelApp(input);
      const app = await installReviewedLocalPanelApp(
        input,
        preview.reviewToken,
        new Date().toISOString(),
        { overwrite: true },
      );
      return { appId, packageDigest: app.packageDigest! };
    }
    let bound = true;
    let trust = true;
    let host = true;
    let beforeRead: (() => void) | undefined;
    const authority = {
      assertHost() {
        if (!host) throw Error("host");
      },
      registered: async (path: string) => {
        if (path !== cwd) throw Error("unregistered");
        beforeRead?.();
        return path;
      },
      trusted: () => trust,
      bound: (_root: string, id: string) => bound && id === appId,
    };
    const read = () => panelConsolePreference(cwd, undefined, authority);
    const save = (
      expectedRevision: string,
      selection: { appId: string; packageDigest: string } | "menu" | null,
    ) => panelConsolePreference(cwd, { expectedRevision, selection }, authority);
    const first = await install("1.0.0");
    const off = await read();
    expect(off.selection).toBeNull();
    host = false;
    await expect(read()).rejects.toThrow("host");
    host = true;
    await expect(panelConsolePreference(home, undefined, authority)).rejects.toThrow(
      "unregistered",
    );
    trust = false;
    await expect(save(off.revision, first)).rejects.toThrow("UNAUTHORIZED");
    trust = true;
    bound = false;
    await expect(save(off.revision, first)).rejects.toThrow("UNAUTHORIZED");
    const ask = await save(off.revision, "menu");
    expect(ask).toMatchObject({ menu: true, selection: null });
    expect(await read()).toEqual(ask);
    expect(readPanelStartup(cwd)).toBe("menu");
    await expect(save(off.revision, null)).rejects.toThrow("CONFLICT");
    expect(await save(ask.revision, null)).toEqual(off);
    bound = true;
    await expect(save(off.revision, { appId, packageDigest: "0".repeat(64) })).rejects.toThrow(
      "PACKAGE_CHANGED",
    );
    expect(readPanelStartup(cwd)).toBeUndefined();
    const active = await save(off.revision, first);
    expect(active.selection).toEqual({ appId, version: "1.0.0", current: true });
    expect(await read()).toEqual(active);
    expect(readPanelStartup(cwd)).toMatchObject({ appId, version: "1.0.0" });
    // A desktop console is independent of the foreground CLI preference. A
    // scope cannot borrow the other scope's revision or executable approval.
    const desktop = (change?: Parameters<typeof panelConsolePreference>[1]) =>
      panelConsolePreference(cwd, change, authority, appId);
    const disabled = await desktop();
    expect(disabled.selection).toBeNull();
    expect(disabled.revision).not.toBe(off.revision);
    await expect(desktop({ expectedRevision: off.revision, selection: first })).rejects.toThrow(
      "CONFLICT",
    );
    await expect(
      desktop({ expectedRevision: disabled.revision, selection: "menu" }),
    ).rejects.toThrow("INVALID");
    await expect(
      desktop({ expectedRevision: disabled.revision, selection: { ...first, appId: "other" } }),
    ).rejects.toThrow("INVALID");
    const enabled = await desktop({ expectedRevision: disabled.revision, selection: first });
    expect(enabled.selection).toEqual(active.selection);
    expect(await desktop()).toEqual(enabled);
    expect(await read()).toEqual(active);
    expect(readPanelStartup(cwd, appId)).not.toEqual(readPanelStartup(cwd));
    expect(readPanelStartup(cwd, "other")).toBeUndefined();
    await expect(desktop({ expectedRevision: disabled.revision, selection: null })).rejects.toThrow(
      "CONFLICT",
    );
    await expect(save(off.revision, null)).rejects.toThrow("CONFLICT");
    const second = await install("2.0.0");
    expect((await desktop()).selection?.current).toBe(false);
    expect(await desktop({ expectedRevision: enabled.revision, selection: null })).toEqual(
      disabled,
    );
    expect(readPanelStartup(cwd, appId)).toBeUndefined();
    expect(readPanelStartup(cwd)).toMatchObject({ appId, version: "1.0.0" });
    expect((await read()).selection?.current).toBe(false);
    await expect(save(active.revision, first)).rejects.toThrow("PACKAGE_CHANGED");
    const updated = await save(active.revision, second);
    expect(updated.selection).toEqual({ appId, version: "2.0.0", current: true });
    // Another terminal clears the preference during the in-flight package read.
    let reads = 0;
    beforeRead = () => {
      if (++reads === 2) writePanelStartup(cwd, null);
    };
    await expect(save(updated.revision, second)).rejects.toThrow("CONFLICT");
    expect(readPanelStartup(cwd)).toBeUndefined();
    beforeRead = undefined;
    await save(off.revision, second);
    await rename(cwd, cwd + "-old");
    await mkdir(cwd);
    const replaced = await read();
    expect(replaced.selection?.current).toBe(false);
    await expect(save(updated.revision, second)).rejects.toThrow("CONFLICT");
    bound = false;
    expect((await save(replaced.revision, null)).selection).toBeNull();
    bound = true;
    const directory = join(home, ".code-shell", "panel-console-startup");
    const file = join(
      directory,
      (await readdir(directory)).find((name) => name.endsWith(".json"))!,
    );
    const broken = '{"PRIVATE_MARKER":';
    await writeFile(file, broken);
    const repair = await read();
    expect(repair.needsReset).toBe(true);
    expect(repair.selection).toBeNull();
    expect(JSON.stringify(repair)).not.toContain("PRIVATE_MARKER");
    expect(() => readPanelStartup(cwd)).toThrow("Invalid Panel startup preference");
    await expect(save(repair.revision, second)).rejects.toThrow("INVALID");
    await expect(save(repair.revision, "menu")).rejects.toThrow("INVALID");
    expect(await readFile(file, "utf8")).toBe(broken);
    await writeFile(file, '{"format":9}');
    await expect(save(repair.revision, null)).rejects.toThrow("CONFLICT");
    const changed = await read();
    expect(changed.needsReset).toBe(true);
    beforeRead = () => {
      if (++reads === 2) writePanelStartup(cwd, null);
    };
    reads = 0;
    await expect(save(changed.revision, null)).rejects.toThrow("CONFLICT");
    beforeRead = undefined;
    await writeFile(file, broken);
    trust = false;
    await expect(save(repair.revision, null)).rejects.toThrow("UNAUTHORIZED");
    trust = true;
    const recovered = await save(repair.revision, null);
    expect(recovered.needsReset).toBeUndefined();
    expect(recovered.selection).toBeNull();
    expect(readPanelStartup(cwd)).toBeUndefined();
    await writeFile(file, "X".repeat(2049));
    await expect(read()).rejects.toThrow();
    expect((await readFile(file)).length).toBe(2049);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalState === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = originalState;
    await rm(home, { recursive: true, force: true });
  }
});
