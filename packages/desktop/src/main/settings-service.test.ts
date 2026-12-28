import { describe, it, expect } from "bun:test";
import { chmod, mkdtemp, writeFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { projectSettingsLayer, settingsFileLayer } from "./desktop-host/session-run-admission.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readSettings, writeSettings, resolveSettingsPath } from "./settings-service.js";
import {
  readFileSync as readFileSyncText,
  symlinkSync as symlinkPath,
  writeFileSync as writeFileSyncText,
} from "node:fs";
import {
  ALL_SAFE,
  probeStagedWriter,
  stagedPath,
  withFixedUuid,
} from "../../../../tests/helpers/staged-file-faults.js";

/**
 * Regression (review-2026-06-17):
 *   - A corrupt settings.json must neither look like missing settings nor be
 *     replaced: reads and writes name the file and leave it in place.
 *   - writeSettings was an unlocked read-modify-write with a fixed `.tmp` path,
 *     so concurrent settings:set calls lost updates / interleaved temp files.
 *     Concurrent writes to different keys must all survive.
 */
describe("settings-service", () => {
  async function withCwd<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
    const cwd = await mkdtemp(join(tmpdir(), "settings-svc-"));
    try {
      return await fn(cwd);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }

  it("bounds settings for both editing and Session defaults", async () => {
    await withCwd(async (cwd) => {
      const file = resolveSettingsPath("project", cwd);
      await mkdir(join(cwd, ".code-shell"));
      const saved = '{"permissionMode":"default"}' + " ".repeat(4 * 1024 * 1024);
      await writeFile(file, saved);
      expect(settingsFileLayer(file)).toBeNull();
      await expect(readSettings("project", cwd)).rejects.toThrow(/bounded/);
      await expect(writeSettings("project", { theme: "dark" }, cwd)).rejects.toThrow(/bounded/);
      expect((await stat(file)).size).toBe(Buffer.byteLength(saved));
    });
  });

  it("leaves settings readable when a merged edit exceeds the byte limit", async () => {
    await withCwd(async (cwd) => {
      await writeSettings("project", { theme: "dark" }, cwd);
      await expect(
        writeSettings("project", { note: "文".repeat(1_400_000) }, cwd),
      ).rejects.toThrow(/exceeds/);
      expect(await readSettings("project", cwd)).toEqual({ theme: "dark" });
    });
  });

  it.skipIf(process.platform === "win32")(
    "refuses linked project settings and linked settings directories",
    async () => {
      for (const directory of [false, true]) {
        await withCwd(async (cwd) => {
          const outside = join(cwd, "outside");
          const dir = join(cwd, ".code-shell");
          await mkdir(outside);
          const original = '{"theme":"saved"}';
          const target = join(outside, "settings.json");
          await writeFile(target, original);
          if (directory) symlinkPath(outside, dir);
          else {
            await mkdir(dir);
            symlinkPath(target, resolveSettingsPath("project", cwd));
          }
          expect(projectSettingsLayer(cwd)).toBeNull();
          await expect(readSettings("project", cwd)).rejects.toThrow();
          await expect(writeSettings("project", { theme: "new" }, cwd)).rejects.toThrow();
          expect(await readFile(target, "utf8")).toBe(original);
          expect(await readdir(outside)).toEqual(["settings.json"]);
        });
      }
    },
  );

  it("refuses a malformed company domain before overwriting a working list", async () => {
    await withCwd(async (cwd) => {
      const patch = (openHosts: string[]) => ({ pet: { notifications: { openHosts } } });
      await writeSettings("project", patch(["git.example.com"]), cwd);
      await expect(writeSettings("project", patch(["github.io"]), cwd)).rejects.toThrow("domains");
      expect(await readSettings("project", cwd)).toEqual(patch(["git.example.com"]));
      await writeSettings("project", patch([]), cwd);
      expect(await readSettings("project", cwd)).toEqual(patch([]));
    });
  });

  it("reports a damaged settings.json without moving it, and refuses to write over it", async () => {
    for (const raw of ["{ broken", "", "[]\n", '{"model":{"name":"saved"},']) {
      await withCwd(async (cwd) => {
        const file = resolveSettingsPath("project", cwd);
        const directory = join(cwd, ".code-shell");
        await mkdir(directory, { recursive: true });
        await writeFile(file, raw, "utf8");

        // The project directory belongs to the user: looking at it changes nothing.
        await expect(readSettings("project", cwd)).rejects.toThrow(/settings\.json is damaged/);
        expect(await readdir(directory)).toEqual(["settings.json"]);

        const change = () => writeSettings("project", { theme: "dark" }, cwd);
        const refusal = await change().catch((error: Error) => error.message);
        await expect(change()).rejects.toThrow(/settings\.json is damaged/);
        expect(await readFile(file, "utf8")).toBe(raw);
        const [copy, ...others] = (await readdir(directory)).filter(
          (name) => name !== "settings.json",
        );
        expect(others).toEqual([]);
        expect(refusal).toContain(join(directory, copy!));
        expect(await readFile(join(directory, copy!), "utf8")).toBe(raw);

        await writeFile(file, '{"model":{"name":"saved"}}', "utf8");
        await change();
        expect(await readSettings("project", cwd)).toEqual({
          model: { name: "saved" },
          theme: "dark",
        });
      });
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps every setting while settings.json cannot be opened",
    async () => {
      await withCwd(async (cwd) => {
        const file = resolveSettingsPath("project", cwd);
        await writeSettings("project", { model: { name: "saved" } }, cwd);
        await chmod(file, 0o000);
        try {
          await expect(readSettings("project", cwd)).rejects.toThrow(/EACCES/);
          await expect(writeSettings("project", { theme: "dark" }, cwd)).rejects.toThrow(/EACCES/);
        } finally {
          await chmod(file, 0o600);
        }
        await writeSettings("project", { theme: "dark" }, cwd);
        expect(await readSettings("project", cwd)).toEqual({
          model: { name: "saved" },
          theme: "dark",
        });
        expect(await readdir(join(cwd, ".code-shell"))).toEqual(["settings.json"]);
      });
    },
  );

  it("drops dangerous legacy keys and rejects them in new patches", async () => {
    await withCwd(async (cwd) => {
      const p = resolveSettingsPath("project", cwd);
      await mkdir(join(cwd, ".code-shell"), { recursive: true });
      await writeFile(
        p,
        '{"safe":true,"__proto__":{"polluted":true},"nested":{"constructor":{"prototype":{"polluted":true}},"keep":1}}',
        "utf8",
      );

      expect(await readSettings("project", cwd)).toEqual({ safe: true, nested: { keep: 1 } });
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      const dangerous = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') as Record<
        string,
        unknown
      >;
      await expect(writeSettings("project", dangerous, cwd)).rejects.toThrow(
        /invalid settings key/,
      );
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });

  it("rejects an array-shaped patch root", async () => {
    await withCwd(async (cwd) => {
      await expect(
        writeSettings("project", [] as unknown as Record<string, unknown>, cwd),
      ).rejects.toThrow(/plain object/);
      expect(await readSettings("project", cwd)).toBeNull();
    });
  });

  it("atomic MCP rename: one patch adds new + deletes old (nested null), no old+new leftover", async () => {
    await withCwd(async (cwd) => {
      // Seed an existing server "old".
      await writeSettings(
        "project",
        { mcpServers: { old: { command: "echo", transport: "stdio" } } },
        cwd,
      );
      // Rename old -> new in a SINGLE patch (what McpSection.saveEdit now sends).
      await writeSettings(
        "project",
        { mcpServers: { new: { command: "echo", transport: "stdio" }, old: null } },
        cwd,
      );
      const after = (await readSettings("project", cwd)) as {
        mcpServers?: Record<string, unknown>;
      };
      // Only "new" survives — "old" is gone, and mcpServers wasn't wiped.
      expect(Object.keys(after.mcpServers ?? {})).toEqual(["new"]);
    });
  });

  it("keeps concurrent writes to different keys (no lost updates)", async () => {
    await withCwd(async (cwd) => {
      await Promise.all([
        writeSettings("project", { a: 1 }, cwd),
        writeSettings("project", { b: 2 }, cwd),
        writeSettings("project", { c: 3 }, cwd),
      ]);
      const result = await readSettings("project", cwd);
      expect(result).toEqual({ a: 1, b: 2, c: 3 });
    });
  });

  it("settings and credential saves cannot displace their own shared user-directory lock", async () => {
    await withCwd(async (cwd) => {
      const serviceUrl = pathToFileURL(join(import.meta.dir, "settings-service.ts")).href;
      const coreUrl = pathToFileURL(join(import.meta.dir, "../../../core/dist/index.js")).href;
      const corePackage = join(import.meta.dir, "../../../core/package.json");
      const child = Bun.spawn({
        cmd: [
          process.execPath,
          "--eval",
          `
          import { createRequire } from "node:module";
          import { setImmediate as immediate } from "node:timers/promises";
          import { writeSettings, readSettings } from ${JSON.stringify(serviceUrl)};
          import { CredentialStore } from ${JSON.stringify(coreUrl)};
          const { getLocks } = createRequire(${JSON.stringify(corePackage)})("proper-lockfile/lib/lockfile");
          const errors=[];
          process.on("uncaughtException",error=>errors.push({message:error.message,code:error.code}));
          let completed=false;
          const pending=writeSettings("user",{fixtureSetting:true})
            .catch(error=>errors.push({message:error.message,code:error.code}))
            .finally(()=>{completed=true;});
          let observedAsyncHolder=false;
          const deadline=Date.now()+2000;
          while(!completed && Date.now()<deadline){
            if(Object.keys(getLocks()).some(key=>key.endsWith(${JSON.stringify(cwd.split("/").at(-1) + "/.code-shell")}))){observedAsyncHolder=true;break;}
            await immediate();
          }
          const started=Date.now();
          const credentials=new CredentialStore(undefined,undefined,${JSON.stringify(join(cwd, ".code-shell"))});
          credentials.save("user",{id:"fixture-token",type:"token",label:"Synthetic",secret:"synthetic-only"});
          await pending;
          await new Promise(resolve=>setTimeout(resolve,25));
          console.log(JSON.stringify({observedAsyncHolder,durationMs:Date.now()-started,errors,settings:await readSettings("user"),credentialPresent:credentials.list().some(c=>c.id==="fixture-token")}));
        `,
        ],
        env: {
          ...process.env,
          HOME: cwd,
          USERPROFILE: cwd,
          CODE_SHELL_HOME: join(cwd, ".code-shell"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, output, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      const result = JSON.parse(output.trim());
      expect(result.errors).toEqual([]);
      expect(result.observedAsyncHolder).toBe(false);
      expect(result.durationMs).toBeLessThan(2000);
      expect(result.settings).toEqual({ fixtureSetting: true });
      expect(result.credentialPresent).toBe(true);
    });
  }, 20_000);

  it("never leaves the file as corrupt JSON under concurrent writes", async () => {
    await withCwd(async (cwd) => {
      await Promise.all(
        Array.from({ length: 12 }, (_, i) => writeSettings("project", { [`k${i}`]: i }, cwd)),
      );
      const p = resolveSettingsPath("project", cwd);
      const raw = await readFile(p, "utf8");
      // The final file must be valid JSON (never a half-written interleave).
      expect(() => JSON.parse(raw)).not.toThrow();
    });
  });

  it("creates settings owner-only and tightens a legacy world-readable file", async () => {
    await withCwd(async (cwd) => {
      const p = resolveSettingsPath("project", cwd);
      await writeSettings("project", { credentials: [{ apiKey: "sk-secret" }] }, cwd);
      if (process.platform !== "win32") expect((await stat(p)).mode & 0o777).toBe(0o600);

      await chmod(p, 0o644);
      await writeSettings("project", { another: true }, cwd);
      if (process.platform !== "win32") expect((await stat(p)).mode & 0o777).toBe(0o600);
      expect((await readdir(join(cwd, ".code-shell"))).some((name) => name.endsWith(".tmp"))).toBe(
        false,
      );
    });
  });

  it("rejects an invalid worktree branchPrefix before writing settings", async () => {
    await withCwd(async (cwd) => {
      await expect(
        writeSettings("project", { worktree: { branchPrefix: "../bad/" } }, cwd),
      ).rejects.toThrow(/invalid worktree branch prefix/i);
      expect(await readSettings("project", cwd)).toBeNull();

      await writeSettings("project", { worktree: { branchPrefix: "agent" } }, cwd);
      expect(await readSettings("project", cwd)).toEqual({
        worktree: { branchPrefix: "agent/" },
      });
    });
  });
});

describe("null-valued patch keys never reach disk", () => {
  // Regression: `{a: {b: null}}` written onto a file with NO `a` key used to
  // land the null verbatim, because the delete branch only ran once deepMerge
  // had recursed into an existing object. The settings schema then rejected the
  // entire file, and readers that fail closed on a parse error behaved as if
  // the project had configured nothing at all.
  it("deletes a nested key even when the parent does not exist yet", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "settings-null-"));
    await writeSettings("project", { panelAppBindings: ["job-hunt-hq"] }, cwd);
    await writeSettings("project", { panelAppOverrides: { "job-hunt-hq": null } }, cwd);
    const after = (await readSettings("project", cwd)) as Record<string, any>;
    expect(after.panelAppOverrides).toEqual({});
    expect(JSON.stringify(after)).not.toContain("null");
  });

  it("keeps sibling values while dropping the null", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "settings-null-"));
    await writeSettings("project", { panelAppOverrides: { keep: "on", drop: null } }, cwd);
    const after = (await readSettings("project", cwd)) as Record<string, any>;
    expect(after.panelAppOverrides).toEqual({ keep: "on" });
  });

  it("still deletes a top-level key outright", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "settings-null-"));
    await writeSettings("project", { panelAppBindings: ["a"] }, cwd);
    await writeSettings("project", { panelAppBindings: null }, cwd);
    const after = (await readSettings("project", cwd)) as Record<string, any>;
    expect("panelAppBindings" in after).toBe(false);
  });
});

describe("settings staged writes", () => {
  it("never deletes, follows, overwrites or publishes a temporary file it did not write", async () => {
    const root = await mkdtemp(join(tmpdir(), "cs-settings-staged-"));
    try {
      const file = resolveSettingsPath("project", root);
      // The project scope writes inside the synthetic root, never above it.
      expect(file.startsWith(`${root}/`)).toBe(true);
      await writeSettings("project", { n: 0 }, root);
      let n = 0;
      const report = await probeStagedWriter({
        staged: stagedPath(file),
        target: file,
        write: () => writeSettings("project", { n: ++n }, root),
        read: () => readFileSyncText(file, "utf8"),
      });
      expect(report).toEqual(ALL_SAFE);

      if (process.platform !== "win32") {
        const outside = join(root, "outside.txt");
        writeFileSyncText(outside, "outside");
        symlinkPath(outside, stagedPath(file));
        await withFixedUuid(() => writeSettings("project", { n: ++n }, root)).catch(
          () => undefined,
        );
        expect(readFileSyncText(outside, "utf8")).toBe("outside");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
