// Pins the delivery-check behaviour that changed when the main chat stopped
// keeping a local transcript (cases removed from
// app/useRunController.delivery.test.tsx). Mapping:
// docs/todo/session-v2-step6-test-migration/useRunController.delivery.test.md
import { expect, test } from "bun:test";
import type { SessionSnapshot } from "../../../../preload/session-stream-types";
import { runDeliveryEvidence } from "../../../app/runDeliveryReconcile";

const snapshot = (events: unknown[], topLevelRunning: boolean): SessionSnapshot => ({
  epoch: "epoch",
  nextSeq: events.length + 1,
  topLevelRunning,
  events: events.map((event, index) => ({ seq: index + 1, event })) as SessionSnapshot["events"],
});
const started = (clientMessageId: string, runId: string) => ({
  type: "session_started",
  sessionId: "session",
  promptTokens: 0,
  runId,
  clientMessageId,
});
const completed = (clientMessageId: string, runId: string) => ({
  type: "turn_complete",
  reason: "completed",
  runId,
  clientMessageId,
});

test("DIFFERS: a run id from before this send now counts as this send's finished turn", () => {
  // Old: the local transcript listed run ids shown before the send; a terminal under
  // one of them was never credited to this send ("unknown").
  // Observed: there is no local list, so the session's own terminal for this
  // clientMessageId settles the check as finished.
  expect(
    runDeliveryEvidence(
      snapshot([started("this", "old-run"), completed("this", "old-run")], false),
      "this",
    ),
  ).toBe("finished");
});

test("only events carrying this send's identity count", () => {
  expect(
    runDeliveryEvidence(snapshot([started("other", "r"), completed("other", "r")], false), "this"),
  ).toBe("unknown");
  expect(runDeliveryEvidence(snapshot([started("this", "r")], true), "this")).toBe("running");
  expect(
    runDeliveryEvidence(snapshot([started("this", "r1"), started("later", "r2")], true), "this"),
  ).toBe("unknown");
});
