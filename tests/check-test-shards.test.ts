import { expect, test } from "bun:test";
import { checkoutTestFiles, directoryTestBatches } from "../scripts/test-directory-batches.ts";
import {
  checkShards,
  newInProcessBundlers,
  selects,
  workflowProcesses,
} from "../scripts/check-test-shards.ts";

const workflow = {
  jobs: {
    tests: {
      strategy: {
        matrix: {
          include: [
            {
              shard: "a",
              paths: "packages/a tests",
              ignore: "--path-ignore-patterns '**/a/slow/**'",
            },
            { shard: "b", paths: "packages/b" },
          ],
        },
      },
      steps: [
        {
          run: "node scripts/run-bun-test-shard.mjs --timeout 30000 ${{ matrix.ignore }} ${{ matrix.paths }}",
        },
        {
          name: "slow alone",
          run: "node scripts/run-bun-test-shard.mjs --timeout 30000 packages/a/slow\nnode other.mjs",
        },
      ],
    },
  },
};

test("matrix shards expand per entry and separate steps are their own processes", () => {
  expect(workflowProcesses(workflow)).toEqual([
    { label: "tests (a)", paths: ["packages/a", "tests"], ignores: ["**/a/slow/**"] },
    { label: "tests (b)", paths: ["packages/b"], ignores: [] },
    { label: "tests: slow alone", paths: ["packages/a/slow"], ignores: [] },
  ]);
});

test("paths select subtrees, not substrings, and an ignored file must run elsewhere", () => {
  const processes = workflowProcesses(workflow).slice(0, 2);
  const result = checkShards(
    [
      "packages/a/x.test.ts",
      "packages/a/slow/y.test.ts",
      // A prefix of a listed path is a different directory.
      "packages/ab/z.test.ts",
      "packages/b/w.test.ts",
    ],
    processes,
    { "tests (a)": 1, "tests (b)": 1 },
  );
  expect(result.uncovered).toEqual(["packages/a/slow/y.test.ts", "packages/ab/z.test.ts"]);
  expect(result.oversized).toEqual([]);
});

test("a shard past its budget is reported with both numbers", () => {
  const result = checkShards(
    ["packages/b/1.test.ts", "packages/b/2.test.ts"],
    workflowProcesses(workflow),
    { "tests (b)": 1 },
  );
  expect(result.oversized).toEqual([{ label: "tests (b)", files: 2, budget: 1 }]);
});

test("Desktop Host suites including rooms run once within the CI process budget", async () => {
  const ci = Bun.YAML.parse(
    await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text(),
  );
  const files = checkoutTestFiles();
  const host = files.filter((path) => path.startsWith("packages/desktop/src/host/"));
  const processes = workflowProcesses({ jobs: { tests: ci.jobs.tests } }, files);
  expect(host.length).toBeGreaterThan(0);
  for (const file of host) {
    expect(
      processes.filter((group) => selects(group, file)),
      file,
    ).toHaveLength(1);
  }
  expect(checkShards(host, processes).oversized).toEqual([]);
});

test("Panel partitions cover resource descendants once and report new omissions and overlaps", () => {
  const panel = "packages/server/src/panels";
  const files = [`${panel}/runtime.test.ts`, `${panel}/resources/uploads.test.ts`];
  const processes = [
    { label: "tests: runtime", paths: [files[0]!], ignores: [] },
    { label: "tests: resources", paths: [`${panel}/resources`], ignores: [] },
  ];
  expect(checkShards(files, processes)).toMatchObject({ uncovered: [], overlappingPanels: [] });
  expect(checkShards([...files, `${panel}/new.test.ts`], processes).uncovered).toEqual([
    `${panel}/new.test.ts`,
  ]);
  expect(
    checkShards(files, [
      ...processes,
      { label: "tests: stale broad selection", paths: [panel], ignores: [] },
    ]).overlappingPanels,
  ).toEqual([
    { file: files[0], processes: ["tests: runtime", "tests: stale broad selection"] },
    { file: files[1], processes: ["tests: resources", "tests: stale broad selection"] },
  ]);
});

test("directory batches grow automatically and the coverage guard checks the same files as CI", () => {
  const dir = "packages/server/src/panels";
  const files = [
    "a/a.test.ts",
    "a/b.test.ts",
    "a/c.test.ts",
    "a/d.test.ts",
    "nested dir/b.test.ts",
    "nested dir/c.test.ts",
    "ignored/x.test.ts",
  ].map((file) => `${dir}/${file}`);
  const args = ["--batch-size", "3", "--path-ignore-patterns", "**/ignored/**", dir];
  const batches = directoryTestBatches(args, files.toReversed());
  expect(batches).toEqual([files.slice(0, 3), files.slice(3, 6)]);
  const run = `bun scripts/test-directory-batches.ts --batch-size 3 --path-ignore-patterns '**/ignored/**' ${dir}`;
  const processes = workflowProcesses(
    { jobs: { tests: { steps: [{ name: "panels", run }] } } },
    files,
  );
  expect(processes.map((group) => group.paths)).toEqual(batches);
  expect(checkShards(files, processes)).toMatchObject({
    oversized: [],
    overlappingPanels: [],
    uncovered: [files[6]],
  });
  expect(() => directoryTestBatches(["missing"], files)).toThrow("No test files");
  expect(() => directoryTestBatches(["--batch-size", "0", dir], files)).toThrow(
    "Invalid batch size",
  );
});

test("renaming a Panel process cannot restore the general default budget", () => {
  const label = "tests: renamed Panel step";
  const files = Array.from(
    { length: 11 },
    (_, index) => `packages/server/src/panels/${index}.test.ts`,
  );
  expect(
    checkShards(files, [{ label, paths: ["packages/server/src/panels"], ignores: [] }]).oversized,
  ).toEqual([{ label, files: 11, budget: 10 }]);
});

test("only the known suites may bundle inside the test process", () => {
  // Split so this file is not itself an in-process bundler to the guard.
  const call = "await Bun." + "build({})";
  const sources: Record<string, string> = {
    "tests/plugins-installer-symlinks.test.ts": call,
    "tests/new.test.ts": call,
    "tests/helper-user.test.ts": "bundleInSubprocess([], dir)",
  };
  expect(newInProcessBundlers(Object.keys(sources), (file) => sources[file]!)).toEqual([
    "tests/new.test.ts",
  ]);
});

test("attachment suites that replace native process methods run alone", () => {
  const dir = "packages/server/src";
  const files = [
    "attachment-service.cold-module",
    "attachment-service.retention",
    "attachment-service",
    "worker-bridge-core",
  ].map((file) => `${dir}/${file}.test.ts`);
  const batches = directoryTestBatches([dir], files);
  expect(batches).toContainEqual([files[0]]);
  expect(batches).toContainEqual([files[1]]);
  expect(batches.flat().sort()).toEqual(files.sort());
});
