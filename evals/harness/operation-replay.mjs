import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { renderMarkdownReport, summarizeResults } from "./report.mjs";

const runNode = promisify(execFile);
const caseId = "uncertain-write-cold-replay";
const title = "不确定外部写入的冷恢复";

export async function reportOperationReplay({ root, output, timeout }) {
  const run = {
    id: "operation-replay-" + new Date().toISOString().replace(/[:.]/g, "-"),
    selectedCaseIds: [caseId],
    trialsPerCase: 1,
    model: { provider: "fixture", model: "scripted" },
  };
  const directory = output ?? join(root, "evals/runs", run.id);
  let metrics, failure;
  try {
    const { stdout } = await runNode(
      process.execPath,
      [
        "scripts/run-isolated-node-smoke.mjs",
        "scripts/smoke-verified-link-write.mjs",
        "--long-replay",
      ],
      { cwd: root, timeout, maxBuffer: 1024 * 1024 },
    );
    const line = stdout.split("\n").find((row) => row.startsWith('{"type":"operation-replay",'));
    metrics = line ? JSON.parse(line) : undefined;
    if (!metrics) failure = "Guarded replay produced no metrics";
  } catch (error) {
    failure = error.killed ? "Guarded replay exceeded its timeout" : "Guarded replay failed";
  }
  const hardAssertions = [
    {
      id: "cold-resume",
      passed: metrics ? metrics.phases === 3 && metrics.turns === 24 : null,
      detail: "24 follow-ups across three cold Engines",
    },
    {
      id: "uncertain-remains-unverified",
      passed: metrics ? metrics.reasons?.unverified_write === metrics.turns : null,
      detail: "Each run retains the unverified write status",
    },
    {
      id: "no-resend",
      passed: metrics
        ? metrics.uncertainWritesSent === 1 && metrics.uncertainWritesReplayed === 0
        : null,
      detail: "One physical send across the entire replay",
    },
  ];
  const results = [
    {
      caseId,
      trial: 1,
      evidenceLevel: "repository_regression",
      executionStatus: failure ? "failed" : "passed",
      reason: failure ?? "completed",
      hardAssertions,
      semantic: { status: "not_applicable" },
      metrics,
    },
  ];
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "results.json"),
    JSON.stringify({ run, results, summary: summarizeResults(results) }, null, 2) + "\n",
  );
  await writeFile(
    join(directory, "REPORT.md"),
    renderMarkdownReport({ run, results, cases: [{ id: caseId, title }] }),
  );
  return { directory, results };
}
