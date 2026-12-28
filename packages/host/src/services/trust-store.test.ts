import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  __setTrustFileForTest,
  getPersistedTrustSync,
  getTrust,
  getTrustCachedSync,
  readProjectTrustSnapshot,
  readTrustSync,
  setTrust,
  warmTrustCache,
} from "./trust-store.js";

describe("trust-store", () => {
  let root: string;
  let file: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "codeshell-trust-store-"));
    file = join(root, "desktop", "trust.json");
    __setTrustFileForTest(file);
  });

  afterEach(async () => {
    __setTrustFileForTest(null);
    await rm(root, { recursive: true, force: true });
  });

  const damagedCopies = async () =>
    (await readdir(join(root, "desktop"))).filter((name) => name.startsWith("trust.json.corrupt-"));

  test("serializes concurrent writes, persists privately, and tightens rewrites", async () => {
    const paths = Array.from({ length: 32 }, (_, index) => join(root, `project-${index}`));
    await Promise.all(paths.map((projectPath) => setTrust(projectPath, "trusted")));

    const parsed = JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
    expect(Object.keys(parsed)).toHaveLength(paths.length);
    expect(paths.every((projectPath) => parsed[projectPath] === "trusted")).toBe(true);
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    if (process.platform !== "win32") await chmod(file, 0o644);
    await setTrust(paths[0]!, "untrusted");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  test("serializes writes across separate desktop processes", async () => {
    const moduleUrl = pathToFileURL(join(import.meta.dir, "trust-store.ts")).href;
    const paths = Array.from({ length: 16 }, (_, index) => join(root, `child-project-${index}`));
    const children = paths.map((projectPath) =>
      Bun.spawn({
        cmd: [
          process.execPath,
          "--eval",
          `import { __setTrustFileForTest, setTrust } from ${JSON.stringify(moduleUrl)};
           __setTrustFileForTest(${JSON.stringify(file)});
           await setTrust(${JSON.stringify(projectPath)}, "trusted");`,
        ],
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const exits = await Promise.all(children.map((child) => child.exited));
    expect(exits).toEqual(Array.from({ length: children.length }, () => 0));

    const parsed = JSON.parse(await readFile(file, "utf8")) as Record<string, string>;
    expect(paths.every((projectPath) => parsed[projectPath] === "trusted")).toBe(true);
  });

  test("concurrent trust mutations sharing the desktop directory cannot steal their own lock", async () => {
    const trustUrl = pathToFileURL(join(import.meta.dir, "trust-store.ts")).href;
    const corePackage = join(import.meta.dir, "../../../core/package.json");
    // Run the actual stores in an isolated process so a regressed orphaned
    // heartbeat cannot contaminate the surrounding test runner.
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--eval",
        `
        import { createRequire } from "node:module";
        import { setImmediate as immediate } from "node:timers/promises";
        import { __setTrustFileForTest, setTrust } from ${JSON.stringify(trustUrl)};
        const { getLocks } = createRequire(${JSON.stringify(corePackage)})("proper-lockfile/lib/lockfile");
        __setTrustFileForTest(${JSON.stringify(file)});
        const errors = [];
        process.on("uncaughtException", error => errors.push({ message: error.message, code: error.code }));
        let completed = false;
        const pending = setTrust(${JSON.stringify(root)}, "untrusted")
          .catch(error => errors.push({ message: error.message, code: error.code }))
          .finally(() => { completed = true; });
        const until = Date.now() + 2000;
        let observedAsyncHolder = false;
        while (!completed && Date.now() < until) {
          if (Object.keys(getLocks()).some(key => key.endsWith(${JSON.stringify(root.split("/").at(-1) + "/desktop")}))) {
            observedAsyncHolder = true;
            break;
          }
          await immediate();
        }
        const started = Date.now();
        await setTrust(${JSON.stringify(join(root, "other"))},"trusted");
        await pending;
        await new Promise(resolve => setTimeout(resolve, 25));
        console.log(JSON.stringify({ observedAsyncHolder, durationMs: Date.now() - started, errors }));
      `,
      ],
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
    expect(JSON.parse(await readFile(file, "utf8"))[await realpath(root)]).toBe("untrusted");
    expect(Object.values(JSON.parse(await readFile(file, "utf8")))).toContain("trusted");
  }, 20_000);

  test("shares only verified revisions and sees replacements, in-place edits and removal", async () => {
    const project = join(root, "work");
    await mkdir(project);
    await setTrust(project, "trusted");
    const opens = spyOn(fs, "open");
    try {
      expect(await getTrust(project)).toBe("trusted");
      expect(await getTrust(project)).toBe("trusted");
      expect(getPersistedTrustSync(project)).toBe("trusted");
      expect(opens.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
      const replacement = file + ".new";
      const old = await stat(file);
      await writeFile(replacement, JSON.stringify({ [project]: "untrusted" }));
      await fs.utimes(replacement, old.atime, old.mtime);
      await fs.rename(replacement, file);
      expect(getPersistedTrustSync(project)).toBe("untrusted");
      expect(await getTrust(project)).toBe("untrusted");
      await writeFile(file, JSON.stringify({ [project]: "trusted" }) + "  ");
      expect(await getTrust(project)).toBe("trusted");
      await rm(file);
      expect(await getTrust(project)).toBe("unknown");
      expect(getTrustCachedSync(project)).toBe("unknown");
    } finally {
      opens.mockRestore();
    }
  });

  test("a retargeted legacy alias cannot retain a grant or bypass a denial", async () => {
    if (process.platform === "win32") return;
    const a = join(root, "a");
    const b = join(root, "b");
    const link = join(root, "alias");
    await mkdir(a);
    await mkdir(b);
    await mkdir(join(root, "desktop"));
    await symlink(a, link);
    await writeFile(file, JSON.stringify({ [link]: "trusted" }));
    expect(await getTrust(a)).toBe("trusted");
    await rm(link);
    await symlink(b, link);
    expect(await getTrust(a)).toBe("unknown");
    expect(await getTrust(b)).toBe("trusted");
    await writeFile(
      file,
      JSON.stringify({ [await realpath(a)]: "untrusted", [await realpath(b)]: "trusted" }),
    );
    expect(await getTrust(b)).toBe("trusted");
    await rm(a, { recursive: true });
    await symlink(b, a);
    expect(await getTrust(b)).toBe("untrusted");
  });

  test("a CLI revocation reaches both live desktop gates without a cache warmup", async () => {
    const project = join(root, "shared");
    await setTrust(project, "trusted");
    await writeFile(file, JSON.stringify({ [project]: "untrusted" }));
    expect(getTrustCachedSync(project)).toBe("untrusted");
    await setTrust(project, "trusted");
    await writeFile(file, JSON.stringify({ [project]: "untrusted" }));
    expect(readTrustSync(project)).toBe("untrusted");
    await setTrust(project, "trusted");
    await writeFile(file, "{");
    expect(() => readTrustSync(project)).toThrow();
    expect(getTrustCachedSync(project)).toBe("unknown");
  });

  test("clears a previously trusted sync cache when disk becomes corrupt", async () => {
    const projectPath = join(root, "project");
    await setTrust(projectPath, "trusted");
    expect(getTrustCachedSync(projectPath)).toBe("trusted");

    await writeFile(file, "{", "utf8");
    await warmTrustCache();
    expect(getTrustCachedSync(projectPath)).toBe("unknown");
    expect(await getTrust(projectPath)).toBe("unknown");
  });

  test("a mutation recovers a corrupt registry without retaining stale trusted entries", async () => {
    const stale = join(root, "stale-project");
    const current = join(root, "current-project");
    await setTrust(stale, "trusted");
    await writeFile(file, "{", "utf8");
    await setTrust(current, "untrusted");
    expect(getTrustCachedSync(stale)).toBe("unknown");
    expect(getTrustCachedSync(current)).toBe("untrusted");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ [current]: "untrusted" });
    const [copy] = await damagedCopies();
    expect(await readFile(join(root, "desktop", copy!), "utf8")).toBe("{");
  });

  test("a damaged registry is not replaced while its bytes cannot be kept", async () => {
    await setTrust(join(root, "saved"), "trusted");
    await writeFile(file, "{", "utf8");
    await utimes(file, 1, 1);
    await mkdir(`${file}.corrupt-1000`);

    await expect(setTrust(join(root, "other"), "trusted")).rejects.toThrow(
      /trust\.json is damaged: .* no copy could be made \(EISDIR\)/,
    );
    expect(await readFile(file, "utf8")).toBe("{");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses a change while the registry cannot be read, and keeps every decision",
    async () => {
      const [trusted, refused, added] = ["trusted", "refused", "added"].map((name) =>
        join(root, name),
      ) as [string, string, string];
      await setTrust(trusted, "trusted");
      await setTrust(refused, "untrusted");
      await chmod(file, 0o000);
      try {
        await expect(setTrust(added, "trusted")).rejects.toThrow(/EACCES/);
        // "Cannot tell" is not "never decided": asking again could not save the answer anyway.
        await expect(getTrust(trusted)).rejects.toThrow(/EACCES/);
        // The gates stay closed instead of trusting a decision that cannot be checked.
        await warmTrustCache();
        expect(getTrustCachedSync(trusted)).toBe("unknown");
        expect(getPersistedTrustSync(trusted)).toBe("unknown");
        expect((await readProjectTrustSnapshot())(trusted)).toBe("unknown");
      } finally {
        await chmod(file, 0o600);
      }
      // They open again on their own once the registry can be read.
      expect(getTrustCachedSync(trusted)).toBe("trusted");
      expect(getTrustCachedSync(refused)).toBe("untrusted");
      await setTrust(added, "trusted");
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
        [trusted]: "trusted",
        [refused]: "untrusted",
        [added]: "trusted",
      });
      expect(await damagedCopies()).toEqual([]);
    },
  );

  test("a failed read is not remembered as an undecided project", async () => {
    const project = join(root, "project");
    await setTrust(project, "trusted");
    const exhausted = Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" });
    const opens = spyOn(fs, "open").mockImplementationOnce(() => Promise.reject(exhausted));
    try {
      await expect(getTrust(project)).rejects.toThrow(/EMFILE/);
      // The same bytes answer as soon as they can be read, at the gates too.
      expect(getTrustCachedSync(project)).toBe("trusted");
      expect(await getTrust(project)).toBe("trusted");
    } finally {
      opens.mockRestore();
    }
  });

  test("a registry replaced while it is read answers with its new decisions", async () => {
    const project = join(root, "project");
    await setTrust(project, "trusted");
    const open = fs.open;
    const opens = spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const replaced = await open(...args);
      await writeFile(`${file}.new`, JSON.stringify({ [project]: "untrusted" }));
      await fs.rename(`${file}.new`, file);
      return replaced;
    });
    try {
      expect(await getTrust(project)).toBe("untrusted");
      expect(getTrustCachedSync(project)).toBe("untrusted");
    } finally {
      opens.mockRestore();
    }
  });

  test("refuses to replace something that is not a registry file or is too large", async () => {
    await mkdir(file, { recursive: true });
    await expect(setTrust(join(root, "a"), "trusted")).rejects.toThrow();
    expect((await stat(file)).isDirectory()).toBe(true);
    await rm(file, { recursive: true });
    const oversized = JSON.stringify({ padding: "x".repeat(4 * 1024 * 1024) });
    await writeFile(file, oversized);
    await expect(setTrust(join(root, "a"), "trusted")).rejects.toThrow(/bounded regular file/);
    expect(await readFile(file, "utf8")).toBe(oversized);
  });

  test("a decision this version cannot read asks again and survives other changes", async () => {
    const [known, later, other] = ["known", "later", "other"].map((name) => join(root, name)) as [
      string,
      string,
      string,
    ];
    await setTrust(known, "trusted");
    await writeFile(
      file,
      JSON.stringify({ [known]: "trusted", [later]: "limited", relative: "trusted" }),
    );
    expect(await getTrust(known)).toBe("trusted");
    expect(await getTrust(later)).toBe("unknown");
    await setTrust(other, "untrusted");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({
      [known]: "trusted",
      [other]: "untrusted",
      [later]: "limited",
      relative: "trusted",
    });
    // Answering the question again replaces the entry instead of sitting beside it.
    await setTrust(later, "untrusted");
    expect(await getTrust(later)).toBe("untrusted");
  });

  test("uses one canonical trust decision for real and symlink paths", async () => {
    if (process.platform === "win32") return;
    const projectPath = join(root, "project");
    const alias = join(root, "alias");
    await mkdir(projectPath);
    await symlink(projectPath, alias, "dir");

    await setTrust(alias, "trusted");
    expect(await getTrust(projectPath)).toBe("trusted");
    expect(getTrustCachedSync(alias)).toBe("trusted");
  });

  test("does not publish a trust change when durable save fails", async () => {
    const durable = join(root, "durable-project");
    const rejected = join(root, "rejected-project");
    await setTrust(durable, "trusted");
    // A directory at the atomic temporary-file prefix makes every random
    // staging path impossible only if the target itself is replaced. Instead,
    // make the parent non-writable after seeding a valid readable registry.
    if (process.platform === "win32") return;
    const parent = join(root, "desktop");
    await chmod(parent, 0o500);
    try {
      await expect(setTrust(rejected, "trusted")).rejects.toThrow();
      expect(getTrustCachedSync(durable)).toBe("trusted");
      expect(getTrustCachedSync(rejected)).toBe("unknown");
    } finally {
      await chmod(parent, 0o700);
    }
  });

  test("fails closed on oversized registries", async () => {
    const projectPath = join(root, "oversized-project");
    await mkdir(join(root, "desktop"), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ [projectPath]: "trusted", padding: "x".repeat(4 * 1024 * 1024) }),
    );

    await warmTrustCache();
    expect(getTrustCachedSync(projectPath)).toBe("unknown");
    await expect(getTrust(projectPath)).rejects.toThrow(/bounded regular file/);
  });

  test("rejects a linked registry without touching its target", async () => {
    const projectPath = join(root, "linked-project");
    const outside = join(root, "outside.json");
    await mkdir(join(root, "desktop"), { recursive: true });
    await writeFile(outside, JSON.stringify({ [projectPath]: "trusted" }));
    await symlink(outside, file);

    await warmTrustCache();
    expect(getTrustCachedSync(projectPath)).toBe("unknown");
    await expect(setTrust(projectPath, "trusted")).rejects.toThrow(/regular file/);
    expect(JSON.parse(await readFile(outside, "utf8"))).toEqual({ [projectPath]: "trusted" });
  });
});

test("native trust gates keep a downgrade closed until the serialized worker confirms it", async () => {
  const { holdProjectTrust } = await import("./trust-store.js");
  const dir = await mkdtemp(join(tmpdir(), "codeshell-trust-fence-"));
  try {
    __setTrustFileForTest(join(dir, "trust.json"));
    await setTrust(dir, "trusted");
    expect(getPersistedTrustSync(dir)).toBe("trusted");
    const releaseFirst = holdProjectTrust(dir, "untrusted");
    const releaseSecond = holdProjectTrust(dir, "untrusted");
    expect(getTrustCachedSync(dir)).toBe("untrusted");
    expect(await getTrust(dir)).toBe("untrusted");
    expect(getPersistedTrustSync(dir)).toBe("untrusted");
    releaseFirst("trusted");
    expect(getTrustCachedSync(dir)).toBe("untrusted");
    expect(getPersistedTrustSync(dir)).toBe("untrusted");
    releaseSecond("unknown");
    expect(getTrustCachedSync(dir)).toBe("unknown");
  } finally {
    __setTrustFileForTest(null);
    await rm(dir, { recursive: true, force: true });
  }
});
