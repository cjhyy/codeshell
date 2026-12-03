// Keep independent warning counts per source file and rule so concurrent PRs cannot spend each other's reductions.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const baselineFile = resolve(repoRoot, "scripts/lint-baseline.json");

const result = spawnSync("bunx", ["eslint", "packages/", "--format", "json"], {
  cwd: repoRoot,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});

// ESLint exits non-zero when there are ERRORS; warnings alone exit 0. Either way
// we need the JSON report, so only a missing/unparseable report is fatal.
let report;
try {
  report = JSON.parse(result.stdout);
} catch {
  console.error("could not parse ESLint JSON output:");
  console.error(result.stdout.slice(0, 2_000));
  console.error(result.stderr.slice(0, 2_000));
  process.exit(1);
}

const counts = new Map();
let errors = 0;
let warnings = 0;
for (const file of report) {
  errors += file.errorCount;
  const path = relative(repoRoot, file.filePath).split(sep).join("/");
  for (const message of file.messages) {
    if (message.severity !== 1) continue;
    const key = `${path} | ${message.ruleId ?? "eslint"} | ${message.messageId ?? "warning"}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    warnings++;
  }
}
if (errors) {
  console.error(`ESLint reported ${errors} errors.`);
  process.exit(1);
}
const { warnings: baseline } = JSON.parse(readFileSync(baselineFile, "utf8"));
const increased = [...counts].filter(([key, count]) => count > (baseline[key] ?? 0));
if (increased.length) {
  for (const [key, count] of increased) console.error(`${key}: ${baseline[key] ?? 0} → ${count}`);
  process.exit(1);
}
const entries = [...counts].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
const current = { warnings: Object.fromEntries(entries) };
if (Object.keys(baseline).some((key) => baseline[key] !== (counts.get(key) ?? 0))) {
  writeFileSync(baselineFile, `${JSON.stringify(current, null, 2)}\n`);
  console.log("Lowered the warning counts. Commit scripts/lint-baseline.json with the fixes.");
  if (process.env.CI) process.exit(1);
}
console.log(`ESLint passed with ${warnings} known warnings.`);
