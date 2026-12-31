import { afterEach, expect, test } from "bun:test";
import { chmodSync, appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

function failedSession() {
  const root = mkdtempSync(join(tmpdir(), "self-heal-"));
  roots.push(root);
  const manager = new SessionManager(root);
  const { state, transcript } = manager.create(root, "fixture", "fixture", "session");
  const runId = transcript.appendMessage("user", "fixture").id;
  manager.startSessionRun(state, runId);
  const journal = new SessionOutputJournal(root, "session", runId);
  journal.append({ type: "turn_complete", reason: "completed" });
  new SessionOutputCoverageStore(() => root).record("session", { unpaired: true, inputIds: [] });
  manager.updateSessionState("session", { status: "model_error", outputRecoveryIncomplete: true });
  return {
    root,
    manager,
    incarnation: outputCoverageIncarnation(root, "session", state.startedAt),
  };
}

test("a repair stopped between cutting the tail and lifting the barrier still reports missing output", () => {
  const { root, manager, incarnation } = failedSession();
  appendFileSync(join(root, "session", "output-journal.jsonl"), '{"version":2,"cut');
  // The process died (or the state write hit the full disk) right after the cut.
  discardUnpublishedOutputTail(root, "session");
  expect(new SessionOutputSelfHeal(root, () => {}).heal("session", incarnation)).toBe(true);
  const healed = manager.readSessionState("session")!;
  expect(healed.outputRecoveryIncomplete).not.toBe(true);
  expect(healed.status).toBe("completed");
  expect(healed.outputCoverage?.unpaired).toBe(true);
});

test("journal access is retried after a transient read failure without a state edit", () => {
  const { root, incarnation } = failedSession();
  const heal = new SessionOutputSelfHeal(root, () => {});
  const file = join(root, "session", "output-journal.jsonl");
  chmodSync(file, 0);
  try {
    expect(heal.heal("session", incarnation)).toBe(false);
  } finally {
    chmodSync(file, 0o600);
  }
  expect(heal.heal("session", incarnation)).toBe(true);
});

test("a Session whose state is briefly locked by another process is healed on the next look", () => {
  const { root, manager, incarnation } = failedSession();
  const heal = new SessionOutputSelfHeal(root, () => {});
  const lock = join(root, "session", "state.json.lock");
  mkdirSync(lock);
  expect(heal.heal("session", incarnation)).toBe(false);
  rmSync(lock, { recursive: true });
  expect(heal.heal("session", incarnation)).toBe(true);
  expect(manager.readSessionState("session")!.status).toBe("completed");
});
