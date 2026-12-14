import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect, promisify } from "node:util";
import esbuild from "esbuild";
import { desktopMainBuildOptions } from "../../../../scripts/build-main.js";

const exec = promisify(execFile);
const tag = "Windows ACL fixture:";

async function stage<T>(name: string, action: () => T | Promise<T>): Promise<T> {
  console.info(`${tag} ${name} started`);
  try {
    const result = await action();
    console.info(`${tag} ${name} passed`);
    return result;
  } catch (error) {
    console.error(`${tag} ${name} failed\n${inspect(error, { depth: 4 })}`);
    throw new Error(`${tag} ${name} failed`, { cause: error });
  }
}

export async function runWindowsWorkspaceAclFixture() {
  const temporary = await mkdtemp(join(tmpdir(), "cs-workspace-windows-acl-"));
  const failures: unknown[] = [];
  const desktopRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const { platform, format, external, loader, banner } = desktopMainBuildOptions(desktopRoot);
  // Reserve the rest of the shard's 30s for independent restoration and verification.
  const mainDeadline = AbortSignal.timeout(17_000);
  let restore: (() => Promise<void>) | undefined;
  try {
    const workspace = join(await realpath(temporary), "workspace");
    const parentName = "search-only";
    const parent = join(workspace, parentName);
    const child = join(parent, "readable");
    const file = join(child, "notes.txt");
    const aclRecord = join(temporary, "parent.acl");
    const bundle = await stage("bundle native Desktop RPC probe", async () => {
      const build = await esbuild.build({
        entryPoints: [fileURLToPath(new URL("./workspace-native-probe.ts", import.meta.url))],
        bundle: true,
        platform,
        format,
        external,
        loader,
        banner,
        write: false,
      });
      return build.outputFiles[0]!.text;
    });

    async function nativeProbe(phase: "baseline" | "denied" | "restored") {
      return stage(`native probe ${phase}`, async () => {
        // Resolve Desktop's existing external packages from the package directory.
        const childProcess = exec(
          "node",
          ["--input-type=module", "-", phase, workspace, parent, child, file],
          {
            cwd: desktopRoot,
            windowsHide: true,
            timeout: phase === "denied" ? 6_000 : 3_000,
            signal: phase === "restored" ? undefined : mainDeadline,
            env: {
              ...process.env,
              CODE_SHELL_HOME: join(temporary, "state"),
              CODE_SHELL_TEST_HOME: join(temporary, "state"),
            },
          },
        );
        childProcess.child.stdin!.on("error", (error) => console.error(tag, error));
        childProcess.child.stdin!.end(bundle);
        const { stdout, stderr } = await childProcess;
        if (stderr.trim()) console.error(stderr.trim());
        console.info(stdout.trim());
        assert.ok(stdout.includes(`${tag} ${phase} native probe passed`), stdout);
      });
    }

    async function icacls(args: string[], signal?: AbortSignal) {
      const { stdout, stderr } = await exec("icacls.exe", [parentName, ...args, "/L"], {
        cwd: workspace,
        windowsHide: true,
        timeout: 3_000,
        signal,
      });
      if (stderr.trim()) console.error(stderr.trim());
      console.info(stdout.trim());
    }

    async function readDacl(phase: string, signal?: AbortSignal) {
      return stage(`capture ${phase} DACL`, async () => {
        await rm(aclRecord, { force: true });
        await icacls(["/save", aclRecord], signal);
        // Compare only the descriptor from this exact record. Preserve all flags,
        // ACEs and order, normalizing the file's UTF-16 BOM and line endings.
        const record = (await readFile(aclRecord, "utf16le")).replace(/^\uFEFF/, "");
        const [name, dacl, end, ...extra] = record.split(/\r?\n/);
        assert.ok(
          name === parentName && /^D:[A-Z]*\(.+\)$/.test(dacl) && !end && !extra.length,
          record,
        );
        console.info(`${tag} ${phase} ${dacl}`);
        return dacl;
      });
    }

    await stage("prepare temporary workspace", async () => {
      await mkdir(parent, { recursive: true });
      await exec("git", ["init", "-q"], {
        cwd: workspace,
        windowsHide: true,
        timeout: 3_000,
        signal: mainDeadline,
      });
    });
    // NTFS can combine stored explicit ACEs with fresh inherited ACEs on /restore.
    // Establish an inherited baseline on this new directory and recreate it with
    // the same /reset operation. The fixture never changes the source of inheritance.
    await stage("establish inherited parent DACL", () => icacls(["/reset"], mainDeadline));
    await mkdir(child);
    await writeFile(file, "known entry");
    const original = await readDacl("baseline", mainDeadline);
    await nativeProbe("baseline");

    const sid = await stage("resolve current user SID", async () => {
      const { stdout } = await exec("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
        windowsHide: true,
        timeout: 3_000,
        signal: mainDeadline,
      });
      const sid = stdout.trim().match(/,"(S-1-(?:\d+-)+\d+)"$/)?.[1];
      assert.ok(sid, "whoami did not report a user SID");
      return sid;
    });

    async function cleanup(name: string, action: () => Promise<void>) {
      await stage(name, action).catch((error) => failures.push(error));
    }
    // Arm restoration before running /deny, including failure after partial mutation.
    restore = async () => {
      await cleanup("restore inherited parent DACL", () => icacls(["/reset"]));
      await cleanup("verify restored DACL equivalence", async () => {
        assert.equal(await readDacl("restored"), original);
      });
      await nativeProbe("restored").catch((error) => failures.push(error));
    };
    // RD is ListDirectory. The ACE applies only to this directory and current user.
    await stage("apply parent enumeration deny", () =>
      icacls(["/deny", `*${sid}:(RD)`], mainDeadline),
    );
    const restricted = await readDacl("restricted", mainDeadline);
    await stage("verify restricted DACL changed", () => assert.notEqual(restricted, original));
    const bunResult = await readdir(parent).then(
      (entries) => `listed ${entries.length} entries`,
      (error: NodeJS.ErrnoException) => `${error.syscall} returned ${error.code}`,
    );
    console.info(`${tag} Bun ${process.versions.bun} readdir(parent) ${bunResult}`);
    await nativeProbe("denied");
  } catch (error) {
    failures.push(error);
  } finally {
    await restore?.();
    await stage("remove temporary workspace", () =>
      rm(temporary, { recursive: true, force: true }),
    ).catch((error) => failures.push(error));
  }
  if (failures.length) throw new AggregateError(failures, `${tag} workspace ACL acceptance failed`);
  console.info(`${tag} Desktop RPC assertions passed and parent DACL was restored`);
}
