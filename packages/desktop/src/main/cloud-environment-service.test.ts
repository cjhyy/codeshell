import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("native cloud uses authenticated project RPC, history, approvals and recovery without a webpage", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "cs-native-cloud-node-"));
  try {
    await symlink(resolve(import.meta.dir, "../../node_modules"), join(temporary, "node_modules"));
    // The Hub loads its history workers as siblings of its own module.
    const server = resolve(import.meta.dir, "../../../server/src");
    await writeFile(join(temporary, "package.json"), JSON.stringify({ type: "module" }));
    const build = Bun.spawn(
      [
        process.execPath,
        "build",
        join(import.meta.dir, "cloud-environment-node.fixture.ts"),
        join(server, "session-index-worker.ts"),
        join(server, "session-index-reader.ts"),
        join(server, "session-index-maintenance.ts"),
        "--target=node",
        "--entry-naming=[name].js",
        `--outdir=${temporary}`,
        "--external=ws",
        "--external=@cjhyy/code-shell-core",
        "--external=@cjhyy/code-shell-core/internal",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [buildError, buildExit] = await Promise.all([
      new Response(build.stderr).text(),
      build.exited,
    ]);
    expect(buildError).toBe("");
    expect(buildExit).toBe(0);
    // Node preload runs before bundled Core imports, with no initially allowed network origin.
    const guard = join(temporary, "network-guard.mjs");
    await writeFile(
      guard,
      `
const allowed = globalThis.__codeshellCloudFixtureOrigins = new Set();
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!allowed.has(url.origin)) throw new Error('fixture blocked unexpected origin: ' + url.origin);
  return nativeFetch(input, init);
};
`,
    );
    const run = async (index: number) => {
      const entry = join(temporary, "cloud-environment-node.fixture.js");
      const child = Bun.spawn(["node", "--import", guard, entry, String(index)], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => child.kill(), 25_000);
      try {
        const [stdout, stderr, exit] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect(stderr).toBe("");
        expect(exit).toBe(0);
        const result = JSON.parse(stdout);
        expect(result).toEqual({ passed: expect.any(String), cases: 4 });
        return result.passed;
      } finally {
        clearTimeout(timer);
      }
    };
    expect(new Set(await Promise.all([0, 1, 2, 3].map(run))).size).toBe(4);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}, 30_000);
