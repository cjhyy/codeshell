import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { runBunTestShard } from "./bun-test-completion.mjs";

const TEST_FILE = /(?:\.|_)(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const ROOT = resolve(import.meta.dir, "..");

export function checkoutTestFiles(root = ROOT): string[] {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split("\0")
    .filter((file) => TEST_FILE.test(file) && !file.includes("/node_modules/"));
}

export function directoryTestBatches(args: string[], files: string[]) {
  const paths: string[] = [];
  const ignores: Bun.Glob[] = [];
  let limit = 48;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--batch-size") {
      limit = Number(args[++i]);
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid batch size");
    } else if (arg === "--path-ignore-patterns") {
      const pattern = args[++i];
      if (!pattern) throw new Error("Missing ignore pattern");
      ignores.push(new Bun.Glob(pattern));
    } else if (arg.startsWith("-")) {
      throw new Error(`Unsupported test batch argument: ${arg}`);
    } else {
      paths.push(arg.replace(/^\.\//, "").replace(/\/$/, ""));
    }
  }

  const selected = [...new Set(files)].filter(
    (file) =>
      paths.some((path) => file === path || file.startsWith(path + "/")) &&
      !ignores.some((pattern) => pattern.match(file)),
  );
  if (!selected.length) throw new Error(`No test files selected by ${paths.join(", ")}`);

  // Keep adjacent suites from the same directory together, even when a nested
  // directory sorts between two filenames. Split a large directory at the cap.
  // These fixtures deny native calls before importing the service. Bun can retain
  // the patched child_process exports in its module cache even after afterAll.
  const isolated = new Set([
    "packages/server/src/attachment-service.cold-module.test.ts",
    "packages/server/src/attachment-service.retention.test.ts",
  ]);
  const batches: string[][] = [];
  const directories = new Map<string, string[]>();
  for (const file of selected.sort()) {
    if (isolated.has(file)) {
      batches.push([file]);
      continue;
    }
    const parent = dirname(file);
    const siblings = directories.get(parent);
    if (siblings) siblings.push(file);
    else directories.set(parent, [file]);
  }
  let batch: string[] = [];
  for (const siblings of directories.values()) {
    if (batch.length && batch.length + siblings.length > limit) {
      batches.push(batch);
      batch = [];
    }
    for (const file of siblings) {
      batch.push(file);
      if (batch.length === limit) {
        batches.push(batch);
        batch = [];
      }
    }
  }
  if (batch.length) batches.push(batch);
  return batches;
}

if (import.meta.main) {
  for (const batch of directoryTestBatches(process.argv.slice(2), checkoutTestFiles())) {
    console.log(`Testing ${batch.length} files starting with ${batch[0]}`);
    await runBunTestShard(["--timeout", "30000", ...batch], { cwd: ROOT });
  }
}
