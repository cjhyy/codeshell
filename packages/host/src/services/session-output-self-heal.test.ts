import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  discardUnpublishedOutputTail,
  outputCoverageIncarnation,
  SessionOutputCoverageStore,
  SessionOutputJournal,
} from "@cjhyy/code-shell-core/internal";
import { SessionOutputSelfHeal } from "./session-output-self-heal.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("a repair stopped between cutting the tail and lifting the barrier still reports missing output", () => {
  const root = mkdtempSync(join(tmpdir(), "self-heal-"));
  roots.push(root);
  const manager = new SessionManager(root);
  const { state, transcript } = manager.create(root, "fixture", "fixture", "session");
  const runId = transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(state, runId);
  const journal = new SessionOutputJournal(root, "session", runId);
  journal.append({ type: "turn_complete", reason: "completed" });
  new SessionOutputCoverageStore(() => root).record("session", { unpaired: true, inputIds: [] });
  appendFileSync(join(root, "session", "output-journal.jsonl"), '{"version":2,"cut');
  manager.updateSessionState("session", { status: "model_error", outputRecoveryIncomplete: true });
  // The process died (or the state write hit the full disk) right after the cut.
  discardUnpublishedOutputTail(root, "session");
  const incarnation = outputCoverageIncarnation(root, "session", state.startedAt);
  expect(new SessionOutputSelfHeal(root, () => {}).heal("session", incarnation)).toBe(true);
  const healed = manager.readSessionState("session")!;
  expect(healed.outputRecoveryIncomplete).not.toBe(true);
  expect(healed.status).toBe("completed");
  expect(healed.outputCoverage?.unpaired).toBe(true);
});
