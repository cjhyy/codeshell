import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

// Pin the exact executable JS, preload and renderer bytes used by this run.
export async function desktopBenchmarkBuild(appDir) {
  const graph = [];
  async function inventory(dir) {
    for (const entry of await readdir(join(appDir, dir), { withFileTypes: true })) {
      const name = dir + "/" + entry.name;
      if (entry.isDirectory()) await inventory(name);
      else if (entry.isFile()) {
        const bytes = await readFile(join(appDir, name));
        graph.push([name, createHash("sha256").update(bytes).digest("hex")]);
      } else throw Error("Unexpected non-regular build entry: " + name);
    }
  }
  for (const dir of ["out/main", "out/preload", "out/renderer"]) await inventory(dir);
  graph.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const git = (...args) => execFileSync("git", args, { cwd: appDir, encoding: "utf8" }).trim();
  return {
    checkout: git("rev-parse", "HEAD"),
    trackedFilesDirty: Boolean(git("status", "--porcelain", "--untracked-files=no")),
    buildFiles: graph.length,
    buildSha256: createHash("sha256").update(JSON.stringify(graph)).digest("hex"),
  };
}
