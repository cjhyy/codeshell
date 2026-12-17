/** One input matrix for the step 1 stand-ins and the production projection. */
import type { FoldEvent } from "../../../packages/core/src/session/item-fold/index.js";
import {
  multiBlockCase,
  recordedCases,
  syntheticCase,
  withSupplements,
  type ReplayCase,
} from "./replay-cases.js";
import { replayScenarios } from "./scenarios.js";

/** Events the journal cannot carry yet, injected by name, plus one fragmented result. */
function supplementCase(): ReplayCase {
  const run = { runId: "r" };
  const base = syntheticCase("supplement", [
    { type: "session_started", sessionId: "replay-session", promptTokens: 0, ...run },
    {
      type: "session_user_message",
      text: "Input",
      sessionId: "replay-session",
      clientMessageId: "c1",
      ...run,
    },
    {
      type: "tool_use_start",
      toolCall: {
        id: "t1",
        toolName: "Bash",
        args: { command: "echo sample" },
        presentation: "commandExecution",
      },
      ...run,
    },
    {
      type: "tool_result",
      result: { id: "t1", toolName: "Bash", result: "x".repeat(150_000) },
      ...run,
    },
    { type: "turn_complete", reason: "completed", text: "x", ...run },
  ] as FoldEvent[]);
  const note = "plan §13.4: the Host does not publish approval events yet";
  return withSupplements(base, [
    {
      after: 3,
      note,
      event: {
        type: "approval_requested",
        requestId: "a1",
        toolName: "Bash",
        action: "echo sample",
        toolCallId: "t1",
        ...run,
      },
    },
    {
      after: 3,
      note,
      event: {
        type: "approval_resolved",
        requestId: "a1",
        decision: "approved",
        decidedBy: { kind: "user", surface: "desktop" },
        ...run,
      },
    },
  ]);
}

export function replayMatrix() {
  const recorded = recordedCases();
  // Unmodified scenes refer to the very same case (e.g. parallel and
  // changes-update). Run the original matrix exactly once for each input.
  const scenarios = replayScenarios(recorded);
  const inputs = [
    ...new Set([...recorded, ...Object.values(scenarios).map((entry) => entry.sample)]),
  ];
  const cases = [...inputs, multiBlockCase(), supplementCase()];
  return { recorded, scenarios, inputs, cases };
}
