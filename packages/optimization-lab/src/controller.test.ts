import { afterEach, expect } from "bun:test";
import { isolatedBackendTest } from "../test-utils/backend-test.js";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { OptimizationLabController } from "./controller.js";
import type { LabSettings } from "./providers/connection.js";
import { readFrozenDataset } from "./contracts/dataset.js";
import { createExperimentPlan } from "./contracts/experiment.js";
const test = isolatedBackendTest(import.meta.path);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(
  options: {
    human?: boolean;
    maxRequests?: number;
    timeoutMs?: number;
    upstream?: typeof fetch;
    regression?: boolean;
    semanticRegression?: boolean;
    devSize?: number;
    analysisOnly?: boolean;
    contextBytes?: number;
  } = {},
) {
  const cwd = mkdtempSync(join(tmpdir(), "lab-engine-"));
  roots.push(cwd);
  const skillDir = join(cwd, ".agents", "skills", "lab-test");
  mkdirSync(skillDir, { recursive: true });
  const skill =
    "---\nname: lab-test\ndescription: Standalone text test\n---\nSummarize the current source.\n";
  writeFileSync(join(skillDir, "SKILL.md"), skill);
  const dataset = {
    schemaVersion: 1,
    title: "Sourcing",
    taskFamily: "sourcing",
    cases: Array.from({ length: options.analysisOnly ? 7 : 6 }, (_, i) => ({
      id: `${i < 3 ? "dev" : "hold"}-${i}`,
      version: 1,
      sourceGroupId: `source-${i}`,
      provenance: "synthetic",
      caseRole: i === 0 ? "regression" : "target_failure",
      split: i < 3 || i === 6 ? "dev" : "holdout",
      input: `Summarize source ${i}.` + (i < 3 ? "a".repeat(options.devSize ?? 0) : ""),
      hardAssertions: options.semanticRegression
        ? []
        : [{ id: "cites", kind: "contains", value: "[S1]" }],
      rubric: options.human
        ? [{ id: "clear", text: "Answer addresses the current source", requiresHumanGrading: true }]
        : [],
      readiness: i === 6 ? "analysis_only" : "runnable",
    })),
  };
  const settings = {
    credentials: [
      {
        id: "lab-key",
        catalogId: "openai",
        apiKey: "fake-secret",
        baseUrl: "http://localhost:9100/v1",
      },
    ],
    modelConnections: [
      { id: "lab", catalogId: "openai", tag: "text", model: "lab-model", credentialId: "lab-key" },
    ],
    defaults: { text: "lab" },
  } as LabSettings;
  const payloads: any[] = [];
  let enabled = true;
  const upstream =
    options.upstream ??
    ((async (request: Request) => {
      const payload = await request.json();
      payloads.push(payload);
      const system = JSON.stringify(payload.messages?.[0]);
      const optimizer = system.includes("reflect_once_v1");
      const text = optimizer
        ? JSON.stringify({
            candidates: [
              {
                body: "Summarize the source and cite [S1].",
                explanation: "Require explicit source citations",
                sourceCaseIds: ["dev-0", "dev-1", "dev-2"],
              },
            ],
          })
        : options.regression && JSON.stringify(payload.messages.at(-1)).includes("source 0")
          ? system.includes("cite [S1]")
            ? "Summary without a citation"
            : "Summary [S1]"
          : system.includes("cite [S1]")
            ? "Summary [S1]"
            : "Summary without a citation";
      return new Response(
        JSON.stringify({
          id: "response",
          object: "chat.completion",
          created: 1,
          model: "lab-model",
          choices: [
            { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
          ],
          usage: {
            prompt_tokens: 20,
            completion_tokens: 10,
            total_tokens: 30,
            prompt_tokens_details: { cached_tokens: 0 },
            completion_tokens_details: { reasoning_tokens: 0 },
            cost: 0.001,
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch);
  const controller = new OptimizationLabController(cwd, {
    root: join(cwd, "lab-store"),
    loadSettings: () => settings,
    enabled: () => enabled,
    upstream,
  });
  const prepared = controller.prepare({
    cwd,
    dataset,
    skillName: "lab-test",
    targetConnectionId: "lab",
    optimizerConnectionId: "lab",
    objective: "quality",
    limits: {
      maxRequests: options.maxRequests ?? 30,
      maxExecutionMs: 60000,
      maxOutputTokens: 1000,
      maxContextBytes: options.contextBytes,
      timeoutMs: options.timeoutMs ?? 1000,
      maxCandidates: 1,
      repeats: 1,
    },
  });
  const grant = controller.grant(prepared.id, {
    expectedRevision: prepared.state.revision,
    planHash: prepared.plan.planHash,
    operationId: "native-confirm-1",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    limits: { maxRequests: options.maxRequests ?? 30, maxExecutionMs: 60000 },
  });
  return {
    controller,
    prepared,
    grant,
    payloads,
    settings,
    cwd,
    skillPath: join(skillDir, "SKILL.md"),
    skill,
    disable: () => {
      enabled = false;
    },
  };
}
async function wait(controller: OptimizationLabController, id: string) {
  for (let i = 0; i < 100; i++) {
    const snapshot = controller.get(id);
    if (
      !["baselining", "proposing", "screening", "final_evaluating"].includes(snapshot.state.status)
    )
      return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("experiment did not reach a checkpoint");
}
function grade(controller: OptimizationLabController, id: string) {
  const template = controller.exportGrading(id);
  template.reviewer = "local reviewer";
  for (const item of template.items)
    for (const result of item.grades) {
      result.verdict = "passed";
      result.evidence = "Read the supplied output against this criterion.";
    }
  return controller.importGrading(id, template, controller.get(id).state.revision);
}

function trialInput(s: ReturnType<typeof setup>, fresh = true) {
  const source = s.controller.get(s.prepared.id);
  const dataset = readFrozenDataset(s.controller.store.root, source.plan.datasetHash);
  return {
    cwd: s.cwd,
    sourceExperimentId: source.id,
    candidateHash: source.candidates[0]!.hash,
    objective: "quality",
    dataset: {
      schemaVersion: 1,
      title: "Fixed trial",
      taskFamily: dataset.taskFamily,
      cases: dataset.cases.map((item) =>
        fresh
          ? {
              ...item,
              id: `fresh-${item.id}`,
              sourceGroupId: `fresh-${item.sourceGroupId}`,
              input: `New independent material: ${item.input}`,
            }
          : item,
      ),
    },
    limits: {
      maxRequests: 30,
      maxExecutionMs: 60000,
      maxOutputTokens: 1000,
      timeoutMs: 1000,
      maxCandidates: 1,
      repeats: 1,
    },
  };
}

test("analysis only inputs stay out of the optimizer and execution requests", async () => {
  const s = setup({ analysisOnly: true });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  await wait(s.controller, s.prepared.id);
  expect(s.payloads.some((p) => JSON.stringify(p).includes("reflect_once_v1"))).toBe(true);
  expect(s.payloads.some((p) => JSON.stringify(p).includes("Summarize source 6."))).toBe(false);
});

test("fixed candidate trials freeze provenance and model, require fresh authorization and make zero optimizer calls", async () => {
  const s = setup();
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  await wait(s.controller, s.prepared.id);
  const sourceReport = s.controller.report(s.prepared.id);
  const before = s.payloads.length;
  const trial = s.controller.prepareTrial(trialInput(s));
  expect(trial.plan.fixedCandidate!.sourceReportHash).toBe(sourceReport.hash);
  expect(trial.plan.connections.target).toEqual(s.prepared.plan.connections.target);
  expect(trial.plan.externalData.optimizer).toBe("none");
  expect(trial.estimate.plannedRequests).toBe(12);
  expect(s.payloads).toHaveLength(before);
  expect(() => s.controller.start(trial.id, trial.state.revision, "unapproved")).toThrow(
    "authorized",
  );
  const granted = s.controller.grant(trial.id, {
    expectedRevision: trial.state.revision,
    planHash: trial.plan.planHash,
    operationId: "native-fixed",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    limits: { maxRequests: 30, maxExecutionMs: 60000 },
  });
  s.controller.start(trial.id, granted.state.revision, "native-fixed");
  const done = await wait(s.controller, trial.id);
  expect(done.state.status).toBe("report_ready");
  expect(s.payloads.slice(before)).toHaveLength(12);
  expect(JSON.stringify(s.payloads.slice(before))).not.toContain("reflect_once_v1");
  expect(done.ledger.totals.requests).toBe(12);
  expect((s.controller.report(trial.id).json as any).adoptionEligible).toBe(false);
  expect(readFileSync(s.skillPath, "utf8")).toBe(s.skill);
  expect(s.controller.report(s.prepared.id).hash).toBe(sourceReport.hash);
});

test("reusing revealed holdout remains inconclusive; wrong candidates and changed model or parent fail before requests", async () => {
  const s = setup();
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  await wait(s.controller, s.prepared.id);
  const input = trialInput(s, false);
  const before = s.payloads.length;
  const { planHash: _sourceHash, ...foreignContent } = s.prepared.plan;
  const foreign = s.controller.store.create(
    createExperimentPlan({ ...foreignContent, projectKey: "f".repeat(16) }),
  );
  expect(() =>
    s.controller.prepareTrial({ ...input, sourceExperimentId: foreign.state.id }),
  ).toThrow("another project");
  expect(() => s.controller.prepareTrial({ ...input, candidateHash: "a".repeat(64) })).toThrow(
    "candidate",
  );
  s.settings.modelConnections![0]!.model = "other-model";
  expect(() => s.controller.prepareTrial(input)).toThrow("connection changed");
  s.settings.modelConnections![0]!.model = "lab-model";
  const trial = s.controller.prepareTrial(input);
  expect(trial.plan.fixedCandidate!.revealedHoldoutCaseIds).toHaveLength(3);
  const grant = s.controller.grant(trial.id, {
    expectedRevision: trial.state.revision,
    planHash: trial.plan.planHash,
    operationId: "fixed",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    limits: { maxRequests: 30, maxExecutionMs: 60000 },
  });
  s.controller.start(trial.id, grant.state.revision, "fixed");
  await wait(s.controller, trial.id);
  expect((s.controller.report(trial.id).json as any).effect.conclusion).toBe("inconclusive");
  writeFileSync(s.skillPath, s.skill + "Changed by user.");
  expect(() => s.controller.prepareTrial(input)).toThrow("revision changed");
  expect(s.payloads.length - before).toBe(12);
});

test("fixed candidate trial preserves both human checkpoints without reflection", async () => {
  const s = setup({ human: true });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  await wait(s.controller, s.prepared.id);
  let next = grade(s.controller, s.prepared.id);
  s.controller.start(next.id, next.state.revision, "source-baseline", true);
  await wait(s.controller, next.id);
  next = grade(s.controller, next.id);
  s.controller.start(next.id, next.state.revision, "source-screen", true);
  await wait(s.controller, next.id);
  const trial = s.controller.prepareTrial(trialInput(s));
  const before = s.payloads.length;
  const grant = s.controller.grant(trial.id, {
    expectedRevision: trial.state.revision,
    planHash: trial.plan.planHash,
    operationId: "human-fixed",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    limits: { maxRequests: 30, maxExecutionMs: 60000 },
  });
  s.controller.start(trial.id, grant.state.revision, "human-fixed");
  expect((await wait(s.controller, trial.id)).state.status).toBe("awaiting_baseline_grading");
  expect(s.payloads.length - before).toBe(3);
  next = grade(s.controller, trial.id);
  s.controller.start(next.id, next.state.revision, "trial-baseline", true);
  expect((await wait(s.controller, trial.id)).state.status).toBe("awaiting_screening_grading");
  expect(s.payloads.length - before).toBe(6);
  next = grade(s.controller, trial.id);
  s.controller.start(next.id, next.state.revision, "trial-screen", true);
  await wait(s.controller, trial.id);
  expect(s.payloads.length - before).toBe(12);
});

test("six-case experiment closes without touching live Skill and never leaks holdout to optimizer", async () => {
  // The thirteen synthetic operations include real filesystem and provider setup.
  const s = setup({ timeoutMs: 4000 });
  expect(s.payloads).toHaveLength(0);
  expect(s.prepared.estimate.worstCaseTokens).toBeNull();
  const started = s.controller.start(
    s.prepared.id,
    s.grant.state.revision,
    s.grant.grant!.startOperationId,
  );
  expect(
    s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId).id,
  ).toBe(started.id);
  const done = await wait(s.controller, s.prepared.id);
  expect(done.state.status).toBe("report_ready");
  expect(s.payloads).toHaveLength(13);
  expect(done.ledger.totals.requests).toBe(13);
  const optimization = s.payloads.find((payload) =>
    JSON.stringify(payload).includes("reflect_once_v1"),
  );
  expect(JSON.stringify(optimization)).not.toContain("Summarize source 3");
  expect(JSON.stringify(optimization)).not.toContain("hold-3");
  const report = s.controller.report(s.prepared.id);
  expect((report.json as any).denominators.plannedCases).toBe(6);
  expect((report.json as any).effect.conclusion).toBe("improved");
  expect(readFileSync(s.skillPath, "utf8")).toBe(s.skill);
  const firstHash = report.hash;
  expect(s.controller.report(s.prepared.id).hash).toBe(firstHash);
});

test("human checkpoints pause all model calls and grading export roundtrips directly", async () => {
  const s = setup({ human: true });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  const baseline = await wait(s.controller, s.prepared.id);
  expect(baseline.state.status).toBe("awaiting_baseline_grading");
  expect(s.payloads).toHaveLength(3);
  expect(() =>
    s.controller.start(s.prepared.id, baseline.state.revision, "continue-before-scores", true),
  ).toThrow("grading");
  const gradedBaseline = grade(s.controller, s.prepared.id);
  expect(s.payloads).toHaveLength(3);
  s.controller.start(s.prepared.id, gradedBaseline.state.revision, "continue-baseline", true);
  const screening = await wait(s.controller, s.prepared.id);
  expect(screening.state.status).toBe("awaiting_screening_grading");
  expect(s.payloads).toHaveLength(7);
  const gradedScreening = grade(s.controller, s.prepared.id);
  s.controller.start(s.prepared.id, gradedScreening.state.revision, "continue-screening", true);
  const done = await wait(s.controller, s.prepared.id);
  expect(done.state.status).toBe("report_ready");
  expect(s.payloads).toHaveLength(13);
  const incomplete = s.controller.report(s.prepared.id);
  expect((incomplete.json as any).effect.conclusion).toBe("inconclusive");
  grade(s.controller, s.prepared.id);
  const complete = s.controller.report(s.prepared.id);
  expect(complete.hash).not.toBe(incomplete.hash);
  expect((complete.json as any).effect.conclusion).toBe("improved");
  expect(s.payloads).toHaveLength(13);
});

test("selected configuration changes and disabled feature cannot reach upstream", async () => {
  const s = setup();
  s.settings.modelConnections[0]!.baseUrl = "http://localhost:9999/v1";
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  expect((await wait(s.controller, s.prepared.id)).state.status).toBe("failed");
  expect(s.payloads).toHaveLength(0);
  const other = setup();
  other.disable();
  expect(() =>
    other.controller.start(
      other.prepared.id,
      other.grant.state.revision,
      other.grant.grant!.startOperationId,
    ),
  ).toThrow("disabled");
  expect(other.payloads).toHaveLength(0);
});

test("final allocation prevents search consuming its reserved requests", async () => {
  const s = setup({ maxRequests: 6 });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  const snapshot = await wait(s.controller, s.prepared.id);
  expect(snapshot.state.status).toBe("budget_exhausted");
  expect(s.payloads).toHaveLength(0);
  expect(snapshot.ledger.finalAllocation.requests).toBe(6);
});

test("native budget renewal retains consumption and can continue an unissued step", async () => {
  const s = setup({ maxRequests: 6 });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  const exhausted = await wait(s.controller, s.prepared.id);
  expect(exhausted.state.status).toBe("budget_exhausted");
  const renewed = s.controller.grant(s.prepared.id, {
    expectedRevision: exhausted.state.revision,
    planHash: exhausted.plan.planHash,
    operationId: "native-renewal",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    limits: { maxRequests: 30, maxExecutionMs: 60000 },
  });
  expect(renewed.ledger.sequence).toBeGreaterThan(0);
  s.controller.start(s.prepared.id, renewed.state.revision, "explicit-resume", true);
  const done = await wait(s.controller, s.prepared.id);
  expect(done.state.status).toBe("report_ready");
  expect(done.ledger.totals.requests).toBe(13);
  expect(s.payloads).toHaveLength(13);
});

for (const control of ["stop", "revoke"] as const) {
  test(`progress cannot invalidate a ${control} request for the same grant`, async () => {
    const s = setup({ timeoutMs: 3000 });
    const id = s.prepared.id;
    // A second window sees the authorized state before the owner takes a step.
    const other = new OptimizationLabController(s.cwd, s.controller.options);
    const shown = other.get(id);
    s.controller.start(id, shown.state.revision, shown.grant!.startOperationId);
    expect(s.controller.store.read(id).state.revision).toBeGreaterThan(shown.state.revision);
    other[control](id, shown.state.revision);
    const done = await wait(s.controller, id);
    expect(done.state.status).toBe("cancelled");
    expect(s.payloads).toHaveLength(0);
    expect(done.ledger.totals.requests).toBe(0);
  });
}

test("old controls cannot alter a newer authorization", () => {
  const s = setup();
  const id = s.prepared.id;
  const old = s.grant.state.revision;
  const current = s.controller.grant(id, {
    expectedRevision: old,
    planHash: s.prepared.plan.planHash,
    operationId: "second-native-confirm",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    limits: { maxRequests: 30, maxExecutionMs: 60000 },
  });
  expect(() => s.controller.revoke(id, old)).toThrow("stale");
  expect(() => s.controller.stop(id, old)).toThrow("stale");
  expect(s.controller.store.read(id).state).toEqual(current.state);
});

for (const status of ["baselining", "awaiting_baseline_grading"] as const) {
  test(`stop during a lost lease in ${status} is terminal after recovery`, () => {
    const s = setup();
    const id = s.prepared.id;
    const fence = s.controller.lease.acquire(id);
    const snapshot = s.controller.store.mutate(id, { fence }, (state) => {
      state.status = status;
      state.startedAt = new Date().toISOString();
    });
    const other = new OptimizationLabController(s.cwd, s.controller.options);
    other.stop(id, snapshot.state.revision);
    s.controller.lease.release(id, fence);
    const recovery = other.get(id);
    expect(recovery.state.status).toBe("cancelled");
    expect(() => other.start(id, recovery.state.revision, "resume-stopped", true)).toThrow();
    expect(other.report(id).json).toMatchObject({ partial: true });
  });
}

test("a late stop leaves a finished report unchanged", async () => {
  const s = setup({ timeoutMs: 5000 });
  const id = s.prepared.id;
  s.controller.start(id, s.grant.state.revision, s.grant.grant!.startOperationId);
  const done = await wait(s.controller, id);
  expect(done.state.status).toBe("report_ready");
  const before = s.controller.report(id);
  expect(s.controller.stop(id, done.state.revision).state).toEqual(done.state);
  expect(s.controller.report(id)).toEqual(before);
});

test("prepare rejects a reflection that cannot fit even without generated feedback", () => {
  expect(() => setup({ devSize: 1500, contextBytes: 4096 })).toThrow("reflection");
});

test("revoke interrupts a real in-flight fake HTTP request and preserves unknown usage", async () => {
  let entered = false;
  let receivedSignal: AbortSignal | undefined;
  const s = setup({
    upstream: (async (_request, init) => {
      entered = true;
      receivedSignal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("stopped", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch,
  });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  for (let i = 0; !entered && i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(entered).toBe(true);
  s.controller.revoke(s.prepared.id, s.controller.get(s.prepared.id).state.revision);
  const done = await wait(s.controller, s.prepared.id);
  expect(receivedSignal?.aborted).toBe(true);
  expect(done.state.status).toBe("cancelled");
  expect(done.ledger.totals.unknownTokens).toBeGreaterThan(0);
  expect(done.ledger.totals.requests).toBe(1);
});

test("inconclusive human feedback blocks optimizer until an explicit correction", async () => {
  const s = setup({ human: true });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  await wait(s.controller, s.prepared.id);
  const template = s.controller.exportGrading(s.prepared.id);
  template.reviewer = "reviewer";
  for (const item of template.items)
    for (const grade of item.grades) {
      grade.verdict = "inconclusive";
      grade.evidence = "Need source review";
    }
  const first = s.controller.importGrading(
    s.prepared.id,
    template,
    s.controller.get(s.prepared.id).state.revision,
  );
  expect(() => s.controller.start(s.prepared.id, first.state.revision, "not-yet", true)).toThrow(
    "grading",
  );
  const corrected = grade(s.controller, s.prepared.id);
  expect((corrected.state.data.gradingRefs as string[]).length).toBe(6);
  s.controller.start(s.prepared.id, corrected.state.revision, "after-correction", true);
  expect((await wait(s.controller, s.prepared.id)).state.status).toBe("awaiting_screening_grading");
});

test("new worker recovers dispatched steps as unknown and never replays them", async () => {
  const s = setup();
  const id = s.prepared.id;
  const plan = s.prepared.plan;
  const fence = s.controller.lease.acquire(id);
  const { canonicalJson, sha256Hex } = await import("./contracts/canonical-json.js");
  const identity = {
    planHash: plan.planHash,
    caseId: "dev-0",
    bodyHash: plan.skill.bodyHash,
    phase: "baseline",
    repeat: 0,
  };
  const trialId = sha256Hex(canonicalJson(identity));
  const operationId = "crash-trial";
  s.controller.store.mutate(id, { fence }, (state) => {
    state.status = "baselining";
    state.startedAt = new Date().toISOString();
    state.data.pending = { ...identity, trialId, operationId, body: plan.skill.body };
  });
  s.controller.ledger.beginOperation(id, fence, {
    operationId,
    role: "baseline",
    timeoutMs: plan.bounds.trial.timeoutMs,
    maxRequests: plan.bounds.trial.maxRequests,
    maxOutputTokens: plan.bounds.trial.maxOutputTokens,
  });
  const attempt = s.controller.ledger.reserveAttempt(id, fence, {
    operationId,
    estimatedTokens: 100,
    estimatedCostUsd: null,
  });
  s.controller.ledger.dispatch(id, fence, attempt.attemptId);
  s.controller.lease.release(id, fence);
  const recovered = new OptimizationLabController(s.cwd, s.controller.options);
  const interrupted = recovered.get(id);
  expect(interrupted.state.status).toBe("interrupted");
  expect(interrupted.ledger.totals.unknownTokens).toBe(100);
  expect(s.payloads).toHaveLength(0);
  const report = recovered.report(id);
  expect((report.json as any).trials[0].requestIds).toEqual([attempt.attemptId]);
  recovered.start(id, interrupted.state.revision, "explicit-recovery", true);
  const finished = await wait(recovered, id);
  expect(finished.state.status).toBe("failed");
  expect(s.payloads).toHaveLength(0);
  expect(JSON.stringify(s.payloads)).not.toContain("Summarize source 0");
  expect(JSON.stringify(s.payloads)).not.toContain("reflect_once_v1");
  expect(finished.ledger.totals.requests).toBe(1);
});

test("default Desktop controller reads user connections through full settings scope", () => {
  const cwd = mkdtempSync(join(tmpdir(), "lab-user-settings-"));
  roots.push(cwd);
  const userDir = join(cwd, "isolated-home", ".code-shell");
  mkdirSync(userDir, { recursive: true });
  writeFileSync(
    join(userDir, "settings.json"),
    JSON.stringify({
      credentials: [
        { id: "key", catalogId: "openai", apiKey: "fake-key", baseUrl: "http://localhost:9100/v1" },
      ],
      modelConnections: [
        {
          id: "user-only",
          catalogId: "openai",
          tag: "text",
          model: "lab-fixture",
          credentialId: "key",
        },
      ],
      defaults: { text: "user-only" },
    }),
  );
  const modulePath = fileURLToPath(new URL("./controller.ts", import.meta.url));
  const result = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { OptimizationLabController } from ${JSON.stringify(modulePath)}; const controller = new OptimizationLabController(${JSON.stringify(cwd)}); process.stdout.write(JSON.stringify(controller.discover()));`,
    ],
    {
      env: { ...process.env, HOME: join(cwd, "isolated-home"), CODE_SHELL_HOME: userDir },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(result.exitCode).toBe(0);
  const discovered = JSON.parse(result.stdout.toString());
  expect(discovered.connections).toContainEqual({
    id: "user-only",
    label: "user-only",
    model: "lab-fixture",
    provider: "openai",
    eligible: true,
  });
});

test("optimizer without any issued HTTP can resume under a new budget without reusing a closed operation", async () => {
  const s = setup({ maxRequests: 9 });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  const exhausted = await wait(s.controller, s.prepared.id);
  expect(exhausted.state.status).toBe("budget_exhausted");
  expect(exhausted.ledger.totals.requests).toBe(3);
  expect(s.payloads).toHaveLength(3);
  const renewed = s.controller.grant(s.prepared.id, {
    expectedRevision: exhausted.state.revision,
    planHash: exhausted.plan.planHash,
    operationId: "native-optimizer-renewal",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
    limits: { maxRequests: 30, maxExecutionMs: 60000 },
  });
  s.controller.start(s.prepared.id, renewed.state.revision, "resume-optimizer", true);
  const done = await wait(s.controller, s.prepared.id);
  expect(done.state.status).toBe("report_ready");
  expect(done.ledger.totals.requests).toBe(13);
  expect(
    s.payloads.filter((payload) => JSON.stringify(payload).includes("reflect_once_v1")),
  ).toHaveLength(1);
  const operations = Object.values(done.ledger.operations).filter(
    (operation) => operation.role === "optimizer",
  );
  expect(operations).toHaveLength(2);
  expect(operations.filter((operation) => operation.attemptIds.length > 0)).toHaveLength(1);
});

test("known development regressions veto candidate selection before any holdout request", async () => {
  const s = setup({ regression: true });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  const done = await wait(s.controller, s.prepared.id);
  expect(done.state.status).toBe("report_ready");
  expect(done.state.data.selectedBodyHash).toBeUndefined();
  expect(s.payloads).toHaveLength(7);
  expect(JSON.stringify(s.payloads)).not.toContain("Summarize source 3");
  expect((s.controller.report(s.prepared.id).json as any).effect.conclusion).not.toBe("improved");
});

test("fully graded semantic regression is vetoed independently of hard assertions", async () => {
  const s = setup({ human: true, semanticRegression: true });
  s.controller.start(s.prepared.id, s.grant.state.revision, s.grant.grant!.startOperationId);
  await wait(s.controller, s.prepared.id);
  const baseline = grade(s.controller, s.prepared.id);
  s.controller.start(s.prepared.id, baseline.state.revision, "semantic-propose", true);
  await wait(s.controller, s.prepared.id);
  const template = s.controller.exportGrading(s.prepared.id);
  template.reviewer = "reviewer";
  for (const item of template.items)
    for (const result of item.grades) {
      result.verdict = item.input.includes("source 0") ? "failed" : "passed";
      result.evidence = "Evaluated the current source against the same rubric.";
    }
  const screening = s.controller.importGrading(
    s.prepared.id,
    template,
    s.controller.get(s.prepared.id).state.revision,
  );
  s.controller.start(s.prepared.id, screening.state.revision, "semantic-select", true);
  const done = await wait(s.controller, s.prepared.id);
  expect(done.state.status).toBe("report_ready");
  expect(done.state.data.selectedBodyHash).toBeUndefined();
  expect(s.payloads).toHaveLength(7);
});

for (const knownCache of [true, false])
  test(`candidate cost tie-break requires comparable complete usage (${knownCache ? "known" : "unknown"} cache)`, async () => {
    const requests: any[] = [];
    const s = setup({
      upstream: (async (request) => {
        const body = await (request as Request).json();
        requests.push(body);
        const system = JSON.stringify(body.system);
        const optimizer = system.includes("reflect_once_v1");
        const text = optimizer
          ? JSON.stringify({
              candidates: ["expensive", "cheap"].map((name) => ({
                body: `Summarize and cite [S1]. ${name}`,
                explanation: "Require a citation",
                sourceCaseIds: ["dev-0", "dev-1", "dev-2"],
              })),
            })
          : system.includes("cite [S1]")
            ? "Summary [S1]"
            : "Summary without citation";
        return new Response(
          JSON.stringify({
            id: "response",
            type: "message",
            role: "assistant",
            model: "lab-model",
            content: [{ type: "text", text }],
            stop_reason: "end_turn",
            usage: {
              input_tokens: 20,
              output_tokens: 10,
              cache_read_input_tokens: 0,
              ...(knownCache ? { cache_creation_input_tokens: 0 } : {}),
              cost: system.includes("cheap") ? 0.001 : 0.002,
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    s.settings.credentials[0]!.catalogId = "anthropic";
    s.settings.modelConnections[0]!.catalogId = "anthropic";
    const { readFrozenDataset } = await import("./contracts/dataset.js");
    const frozen = readFrozenDataset(s.controller.store.root, s.prepared.plan.datasetHash);
    const prepared = s.controller.prepare({
      cwd: s.cwd,
      dataset: {
        schemaVersion: 1,
        title: frozen.title,
        taskFamily: frozen.taskFamily,
        cases: frozen.cases,
      },
      skillName: "lab-test",
      targetConnectionId: "lab",
      optimizerConnectionId: "lab",
      objective: "quality",
      limits: {
        maxRequests: 30,
        maxExecutionMs: 60000,
        maxOutputTokens: 1000,
        timeoutMs: 1000,
        maxCandidates: 2,
        repeats: 1,
      },
    });
    const grant = s.controller.grant(prepared.id, {
      expectedRevision: prepared.state.revision,
      planHash: prepared.plan.planHash,
      operationId: "two-candidate-grant",
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      limits: { maxRequests: 30, maxExecutionMs: 60000 },
    });
    s.controller.start(prepared.id, grant.state.revision, grant.grant!.startOperationId);
    const done = await wait(s.controller, prepared.id);
    expect(done.state.status).toBe("report_ready");
    if (knownCache) {
      expect(done.state.data.selectedBodyHash).toBeDefined();
      expect((s.controller.report(prepared.id).json as any).change.bodyDiff).toContain("cheap");
      expect(requests).toHaveLength(16);
    } else {
      expect(done.state.data.selectedBodyHash).toBeUndefined();
      expect(requests).toHaveLength(10);
    }
  });
